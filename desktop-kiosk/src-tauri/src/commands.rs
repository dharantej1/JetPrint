use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::logger::AppLogger;
use crate::models::{
    AppConfig, CompleteFirstRunResult, ConfiguredPrinter, JobStatus, KioskState, PrintJob,
    PrintResult, PrinterInfo, UpdateSettingsInput,
};
use crate::printer::{
    detect_printer_capabilities, list_system_printers, print_job_files_pooled, print_test_page,
};
use crate::security::{
    generate_recovery_phrase, hash_secret, normalize_phrase, validate_phrase, verify_secret,
};
use crate::storage::{delete_job_files, normalize_storage_dir, SharedStorage};
use crate::ws_client::RelayHandle;

static PRINT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static LOGS_WINDOW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub struct AppState {
    pub app_data_dir: PathBuf,
    pub storage: SharedStorage,
    pub logger: AppLogger,
    pub relay: RelayHandle,
    pub existing_data_prompt: AtomicBool,
    pub exe_fingerprint: String,
    pub pending_update: Arc<Mutex<Option<Update>>>,
}

fn detect_lan_ipv4() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    // UDP connect selects the outbound interface via the OS routing table without sending packets.
    socket.connect("8.8.8.8:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if !ip.is_loopback() => Some(ip.to_string()),
        _ => None,
    }
}

fn resolve_qr_relay_url(relay_url: &str) -> String {
    let trimmed = relay_url.trim().trim_end_matches('/');
    let Ok(mut parsed) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };

    if matches!(
        parsed.host_str(),
        Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
    ) {
        if let Some(lan_ip) = detect_lan_ipv4() {
            let _ = parsed.set_host(Some(&lan_ip));
        }
    }

    parsed.to_string().trim_end_matches('/').to_string()
}

fn to_kiosk_state(cfg: AppConfig, state: &AppState) -> KioskState {
    let qr_relay_url = resolve_qr_relay_url(&cfg.relay_url);
    let (relay_connected, relay_status, relay_message, relay_auth_error) =
        state.relay.status_snapshot();
    let existing_data_prompt = state.existing_data_prompt.load(Ordering::Relaxed);
    let existing_job_count = if existing_data_prompt {
        state.storage.db().count_jobs().unwrap_or(0)
    } else {
        0
    };
    KioskState {
        razorpay_key_id: cfg.razorpay_key_id,
        has_razorpay_secret: cfg.has_razorpay_secret,
        session_timeout_minutes: cfg.session_timeout_minutes,
        machine_id: cfg.machine_id,
        relay_url: cfg.relay_url,
        qr_relay_url,
        bw_price_paise: cfg.bw_price_paise,
        color_price_paise: cfg.color_price_paise,
        default_printer: cfg.default_printer,
        supported_paper_sizes: cfg.supported_paper_sizes,
        kiosk_mode: cfg.kiosk_mode,
        setup_complete: cfg.setup_complete,
        relay_connected,
        relay_status,
        relay_message,
        relay_auth_error,
        existing_data_prompt,
        existing_job_count,
        storage_path: state.storage.data_dir().to_string_lossy().to_string(),
        rush_mode: cfg.rush_mode,
        supports_color: cfg.supports_color,
    }
}

#[tauri::command]
pub fn get_kiosk_state(state: State<'_, AppState>) -> Result<KioskState, String> {
    let cfg = state.storage.db().get_config()?;
    Ok(to_kiosk_state(cfg, &state))
}

#[tauri::command]
pub fn complete_first_run(
    state: State<'_, AppState>,
    password: String,
) -> Result<CompleteFirstRunResult, String> {
    if password.trim().len() < 4 {
        return Err("Password must be at least 4 characters".to_string());
    }
    let db = state.storage.db();
    let current = db.get_config()?;
    if current.setup_complete {
        return Err("First-run setup is already complete".to_string());
    }

    let phrase = generate_recovery_phrase()?;
    let password_hash = hash_secret(&password)?;
    let phrase_hash = hash_secret(&normalize_phrase(&phrase))?;
    let updated = db.save_first_run(&password_hash, &phrase_hash)?;
    state.logger.log("INFO", "Completed first-run setup");

    Ok(CompleteFirstRunResult {
        recovery_phrase: phrase,
        state: to_kiosk_state(updated, &state),
    })
}

#[tauri::command]
pub fn verify_owner_password(
    state: State<'_, AppState>,
    password: String,
) -> Result<bool, String> {
    let cfg = state.storage.db().get_config()?;
    let Some(hash) = cfg.password_hash else {
        return Err("Owner password is not configured".to_string());
    };
    Ok(verify_secret(&password, &hash))
}

#[tauri::command]
pub fn reset_password_with_phrase(
    state: State<'_, AppState>,
    phrase: String,
    new_password: String,
) -> Result<(), String> {
    if new_password.trim().len() < 4 {
        return Err("New password must be at least 4 characters".to_string());
    }
    let db = state.storage.db();
    let cfg = db.get_config()?;
    let Some(stored_phrase_hash) = cfg.recovery_phrase_hash else {
        return Err("Recovery phrase is not configured".to_string());
    };

    let normalized = validate_phrase(&phrase)?;
    if !verify_secret(&normalized, &stored_phrase_hash) {
        return Err("Recovery phrase does not match".to_string());
    }

    let new_hash = hash_secret(&new_password)?;
    db.update_password_hash(&new_hash)?;
    state.logger.log("INFO", "Owner password reset using recovery phrase");
    Ok(())
}

#[tauri::command]
pub fn update_settings(
    state: State<'_, AppState>,
    settings: UpdateSettingsInput,
) -> Result<KioskState, String> {
    let db = state.storage.db();
    let prev = db.get_config()?;
    let updated = db.update_settings(&settings)?;

    if updated.relay_url != prev.relay_url {
        state.relay.clear_auth_error();
        state.relay.trigger_reconnect();
    } else if updated.bw_price_paise != prev.bw_price_paise
        || updated.color_price_paise != prev.color_price_paise
        || updated.supported_paper_sizes != prev.supported_paper_sizes
        || updated.supports_color != prev.supports_color
        || updated.razorpay_key_id != prev.razorpay_key_id
        || settings.razorpay_key_secret.is_some()
    {
        state.relay.trigger_reconnect();
    }

    state.logger.log("INFO", "Updated kiosk settings");
    Ok(to_kiosk_state(updated, &state))
}

#[tauri::command]
pub fn list_printers() -> Result<Vec<PrinterInfo>, String> {
    Ok(list_system_printers())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimplexOffer {
    job_id: String,
    sheets: u64,
}

fn single_sided_sheets(job: &PrintJob) -> Option<u64> {
    let mut total = 0;
    for file in &job.files {
        let Some(s) = &file.settings else {
            total += u64::from(file.pages) * u64::from(job.copies);
            continue;
        };
        let selected = if s.page_range.trim().eq_ignore_ascii_case("all") {
            file.pages
        } else {
            let mut pages = std::collections::HashSet::new();
            for part in s.page_range.split(',') {
                let (start,end) = part.split_once('-').unwrap_or((part,part));
                let start: u32 = start.trim().parse().ok()?;
                let end: u32 = end.trim().parse().ok()?;
                pages.extend(start.max(1)..=end.min(file.pages));
            }
            if pages.is_empty() { return None; }
            pages.len() as u32
        };
        total += u64::from(selected.div_ceil(s.pages_per_sheet.max(1))) * u64::from(s.copies);
    }
    Some(total)
}

#[tauri::command]
pub fn simplex_offer(state: State<'_, AppState>, otp: String) -> Result<Option<SimplexOffer>, String> {
    let db = state.storage.db();
    let Some(mut job) = db.get_job_by_otp(&otp)? else { return Ok(None); };
    if job.status != JobStatus::Pending || !job.files.iter().any(|f| f.settings.as_ref().is_some_and(|s| s.duplex == "2-sided")) {
        return Ok(None);
    }
    let cfg = db.get_config()?;
    let available = crate::printer::available_printers(&db.get_configured_printers()?);
    for file in &mut job.files {
        if let Some(s) = &mut file.settings {
            s.duplex = "1-sided".into();
            if (s.color && !cfg.supports_color) || s.paper_size.as_ref().is_some_and(|size| !cfg.supported_paper_sizes.contains(size)) {
                return Ok(None);
            }
        }
        if crate::printer::route_file_to_printer(file, job.color, &available, None).is_none() {
            return Ok(None);
        }
    }
    Ok(single_sided_sheets(&job).map(|sheets| SimplexOffer { job_id: job.id, sheets }))
}

#[tauri::command]
pub async fn verify_otp_and_print(
    state: State<'_, AppState>,
    otp: String,
    confirmed_simplex_job: Option<String>,
) -> Result<PrintResult, String> {
    let trimmed = otp.trim().to_string();
    if trimmed.len() != 6 || !trimmed.chars().all(|c| c.is_ascii_digit()) {
        return Err("Please enter a valid 6-digit OTP".to_string());
    }

    let _print_guard = PRINT_LOCK.lock().await;

    let db = state.storage.db();
    let mut job = match db.get_job_by_otp(&trimmed)? {
        Some(j) => j,
        None => {
            // Fall back to querying Cloud Relay: GET /api/jobs/by-otp/:otp
            state.logger.log(
                "INFO",
                &format!("OTP {} not found in local DB, querying Cloud Relay fallback", trimmed),
            );
            let cfg = db.get_config()?;
            let relay_url = cfg.relay_url.trim_end_matches('/');
            let auth_token = cfg.auth_token.as_deref().ok_or_else(|| {
                "No print job found for this OTP (kiosk not registered with relay)".to_string()
            })?;

            let http = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new());

            let url = format!("{}/api/jobs/by-otp/{}", relay_url, trimmed);
            let resp = http
                .get(&url)
                .bearer_auth(auth_token)
                .send()
                .await
                .map_err(|e| format!("Failed to reach relay for OTP fallback: {e}"))?;

            if resp.status() == reqwest::StatusCode::NOT_FOUND {
                return Err("No print job found for this OTP".to_string());
            }

            if !resp.status().is_success() {
                let status = resp.status();
                let err_text = resp.text().await.unwrap_or_default();
                state.logger.log(
                    "WARN",
                    &format!("Relay OTP lookup failed with {status}: {err_text}"),
                );
                return Err("No print job found for this OTP".to_string());
            }

            let resp_text = resp
                .text()
                .await
                .map_err(|e| format!("Failed to read relay response: {e}"))?;

            let payload: crate::ws_client::DispatchedJobPayload = serde_json::from_str(&resp_text)
                .map_err(|e| format!("Invalid job data received from relay: {e}"))?;

            let job_id = payload
                .resolved_job_id()
                .ok_or_else(|| "Missing job_id in relay response".to_string())?;
            let job_otp = payload.resolved_otp().unwrap_or_else(|| trimmed.clone());
            let copies = payload.resolved_copies();
            let color = payload.resolved_color();
            let files = payload.resolved_files();
            let created_at = payload.resolved_created_at();

            let downloaded_job = crate::ws_client::download_and_save_job(
                &http,
                &state.storage.jobs_dir(),
                relay_url,
                Some(auth_token),
                &db,
                &state.logger,
                &job_id,
                &job_otp,
                copies,
                color,
                &files,
                created_at,
            )
            .await?;

            state.relay.send_job_ack(&downloaded_job.id);
            state.logger.log(
                "INFO",
                &format!(
                    "Successfully recovered and saved job {} via OTP fallback",
                    downloaded_job.id
                ),
            );
            downloaded_job
        }
    };

    if job.status == JobStatus::Printed {
        return Err("This OTP has already been printed".to_string());
    }
    if job.status == JobStatus::Printing {
        return Err("This print job is already printing".to_string());
    }
    if job.status == JobStatus::Expired {
        return Err("This print job has expired and its files were deleted".to_string());
    }
    if job.status == JobStatus::Cancelled {
        return Err("This print job was cancelled".to_string());
    }

    let cfg = db.get_config()?;
    if !cfg.supports_color && job.files.iter().any(|f| f.settings.as_ref().map_or(job.color, |s| s.color)) {
        let reason = "Job on hold: colour printing is currently unavailable at this kiosk.";
        state.relay.send_job_status(&job.id, "held", Some(reason));
        return Err(reason.into());
    }
    let configured_printers = db.get_configured_printers()?;
    if let Some(confirmed_id) = confirmed_simplex_job {
        if confirmed_id != job.id || job.status != JobStatus::Pending {
            return Err("The order changed. Enter the print code again.".into());
        }
        let current = simplex_offer(state.clone(), trimmed.clone())?;
        if current.as_ref().map(|offer| &offer.job_id) != Some(&confirmed_id) {
            return Err("Job on hold: the single-sided option is no longer available. Retry when a compatible printer is ready.".into());
        }
        for file in &mut job.files {
            if let Some(settings) = &mut file.settings { settings.duplex = "1-sided".into(); }
        }
        db.begin_confirmed_simplex_print(&job)?;
        state.relay.send_simplex_confirmation(&job.id);
        state.logger.log("INFO", &format!("Customer approved single-sided printing for {}", job.id));
    } else {
        db.update_job_status(&job.id, JobStatus::Printing)?;
    }
    state.relay.send_job_status(&job.id, "printing", None);
    state
        .logger
        .log("INFO", &format!("Printing started for job {} (OTP {})", job.id, job.otp));

    let files = job.files.clone();
    let copies = job.copies;
    let color = job.color;
    let configured_printers_clone = configured_printers.clone();
    let default_printer = cfg.default_printer.clone();
    let supported_sizes = cfg.supported_paper_sizes.clone();

    let res = tokio::task::spawn_blocking(move || {
            print_job_files_pooled(
                &files,
                copies,
                color,
                &configured_printers_clone,
                default_printer.as_deref(),
                Some(&supported_sizes),
                None,
            )
    }).await.map_err(|e| format!("Print task error: {e}")).and_then(|result| result);

    if let Err(err) = res {
        if err.starts_with("Job on hold:") {
            db.update_job_status(&job.id, JobStatus::Pending)?;
            state.relay.send_job_status(&job.id, "held", Some(&err));
            state.logger.log("WARN", &err);
            return Err(err);
        }
        let _ = db.update_job_status(&job.id, JobStatus::Failed);
        state.relay.send_job_status(&job.id, "failed", Some(&err));
        state.logger.log(
            "ERROR",
            &format!("Print failed for job {} (OTP {}): {}", job.id, job.otp, err),
        );
        return Err(err);
    }

    db.update_job_status(&job.id, JobStatus::Printed)?;
    state.relay.send_job_status(&job.id, "printed", None);
    state.logger.log(
        "INFO",
        &format!("Print succeeded for job {} (OTP {})", job.id, job.otp),
    );

    delete_job_files(&job, &state.storage.jobs_dir());
    state.logger.log(
        "INFO",
        &format!("Deleted completed print files for job {} (OTP {})", job.id, job.otp),
    );

    let updated_job = db.get_job_by_id(&job.id)?.unwrap_or(job);

    Ok(PrintResult {
        job: updated_job,
        message: "Print job sent to printer successfully".to_string(),
    })
}

#[tauri::command]
pub async fn print_job_direct(
    state: State<'_, AppState>,
    job_id: String,
    printer_name: Option<String>,
    printer_overrides: Option<std::collections::HashMap<String, String>>,
) -> Result<PrintResult, String> {
    let trimmed = job_id.trim();
    if trimmed.is_empty() {
        return Err("Invalid job ID".to_string());
    }

    let _print_guard = PRINT_LOCK.lock().await;

    let db = state.storage.db();
    let job = db
        .get_job_by_id(trimmed)?
        .ok_or_else(|| format!("Print job '{trimmed}' not found"))?;

    if job.status == JobStatus::Printed {
        return Err("This print job has already been printed".to_string());
    }
    if job.status == JobStatus::Printing {
        return Err("This print job is already printing".to_string());
    }
    if job.status == JobStatus::Expired {
        return Err("This print job has expired and its files were deleted".to_string());
    }
    if job.status == JobStatus::Cancelled {
        return Err("This print job was cancelled".to_string());
    }

    let mut overrides = printer_overrides.unwrap_or_default();
    if let Some(ref p_name) = printer_name {
        let trimmed_p = p_name.trim();
        if !trimmed_p.is_empty() {
            for f in &job.files {
                overrides
                    .entry(f.file_id.clone())
                    .or_insert_with(|| trimmed_p.to_string());
            }
        }
    }

    let cfg = db.get_config()?;
    if !cfg.supports_color && job.files.iter().any(|f| f.settings.as_ref().map_or(job.color, |s| s.color)) {
        let reason = "Job on hold: colour printing is currently unavailable at this kiosk.";
        state.relay.send_job_status(&job.id, "held", Some(reason));
        return Err(reason.into());
    }
    let configured_printers = db.get_configured_printers()?;
    db.update_job_status(&job.id, JobStatus::Printing)?;
    state.relay.send_job_status(&job.id, "printing", None);
    state.logger.log(
        "INFO",
        &format!("Direct printing started for job {} (OTP {})", job.id, job.otp),
    );

    let files = job.files.clone();
    let copies = job.copies;
    let color = job.color;
    let configured_printers_clone = configured_printers.clone();
    let default_printer = cfg.default_printer.clone();
    let supported_sizes = cfg.supported_paper_sizes.clone();
    let overrides_clone = overrides.clone();

    let res = tokio::task::spawn_blocking(move || {
            let overrides_ref = if overrides_clone.is_empty() {
                None
            } else {
                Some(&overrides_clone)
            };
            print_job_files_pooled(
                &files,
                copies,
                color,
                &configured_printers_clone,
                default_printer.as_deref(),
                Some(&supported_sizes),
                overrides_ref,
            )
    }).await.map_err(|e| format!("Print task error: {e}")).and_then(|result| result);

    if let Err(err) = res {
        if err.starts_with("Job on hold:") {
            db.update_job_status(&job.id, JobStatus::Pending)?;
            state.relay.send_job_status(&job.id, "held", Some(&err));
            state.logger.log("WARN", &err);
            return Err(err);
        }
        let _ = db.update_job_status(&job.id, JobStatus::Failed);
        state.relay.send_job_status(&job.id, "failed", Some(&err));
        state.logger.log(
            "ERROR",
            &format!("Direct print failed for job {} (OTP {}): {}", job.id, job.otp, err),
        );
        return Err(err);
    }

    db.update_job_status(&job.id, JobStatus::Printed)?;
    state.relay.send_job_status(&job.id, "printed", None);
    state.logger.log(
        "INFO",
        &format!("Direct print succeeded for job {} (OTP {})", job.id, job.otp),
    );

    delete_job_files(&job, &state.storage.jobs_dir());
    state.logger.log(
        "INFO",
        &format!("Deleted completed print files for job {} (OTP {})", job.id, job.otp),
    );

    let updated_job = db.get_job_by_id(&job.id)?.unwrap_or(job);

    Ok(PrintResult {
        job: updated_job,
        message: "Print job sent to printer directly".to_string(),
    })
}

#[tauri::command]
pub fn get_configured_printers(
    state: State<'_, AppState>,
) -> Result<Vec<ConfiguredPrinter>, String> {
    let db = state.storage.db();
    let saved = db.get_configured_printers()?;
    let system_printers = list_system_printers();

    let mut result = Vec::new();
    let mut saved_map: std::collections::HashMap<String, ConfiguredPrinter> = saved
        .into_iter()
        .map(|p| (p.name.clone(), p))
        .collect();

    for sp in &system_printers {
        if let Some(mut existing) = saved_map.remove(&sp.name) {
            if sp.is_default && !existing.is_default {
                existing.is_default = true;
            }
            result.push(existing);
        } else {
            let (caps, pool) = detect_printer_capabilities(&sp.name);
            result.push(ConfiguredPrinter {
                id: sp.name.clone(),
                name: sp.name.clone(),
                nickname: None,
                enabled: true,
                pool,
                capabilities: caps,
                is_default: sp.is_default,
            });
        }
    }

    for (_, remaining) in saved_map {
        result.push(remaining);
    }

    Ok(result)
}

#[tauri::command]
pub fn save_configured_printers(
    state: State<'_, AppState>,
    printers: Vec<ConfiguredPrinter>,
) -> Result<Vec<ConfiguredPrinter>, String> {
    let db = state.storage.db();
    let saved = db.save_configured_printers(&printers)?;
    state.relay.trigger_reconnect();
    state.logger.log(
        "INFO",
        &format!("Saved {} configured printer(s)", saved.len()),
    );
    Ok(saved)
}

#[tauri::command]
pub async fn test_print(printer_name: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || print_test_page(&printer_name))
        .await
        .map_err(|e| format!("Print worker error: {e}"))?
}

#[tauri::command]
pub async fn sync_active_jobs(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    crate::ws_client::sync_active_jobs(&app, &state.storage, &state.relay, &state.logger).await
}

#[tauri::command]
pub fn list_jobs(
    state: State<'_, AppState>,
    limit: Option<usize>,
    date: Option<String>,
) -> Result<Vec<PrintJob>, String> {
    state.storage.db().list_jobs(limit.unwrap_or(50), date.as_deref())
}

#[tauri::command]
pub fn cancel_job(state: State<'_, AppState>, job_id: String) -> Result<PrintJob, String> {
    let db = state.storage.db();
    let job = db
        .get_job_by_id(job_id.trim())?
        .ok_or_else(|| "Print job not found".to_string())?;

    let status = db.cancel_or_refund(&job.id, false)?;
    delete_job_files(&job, &state.storage.jobs_dir());
    state.relay.send_job_status(&job.id, status.as_str(), None);
    state.relay.payment_wakeup.notify_one();
    state.logger.log(
        "INFO",
        &format!("Cancelled job {} (OTP {}) and deleted its files", job.id, job.otp),
    );

    db.get_job_by_id(&job.id)?
        .ok_or_else(|| "Failed to reload cancelled job".to_string())
}

#[tauri::command]
pub fn connect_relay(
    state: State<'_, AppState>,
    relay_url: Option<String>,
) -> Result<KioskState, String> {
    let db = state.storage.db();
    let cfg = if let Some(url) = relay_url {
        db.update_settings(&UpdateSettingsInput {
            relay_url: Some(url),
            bw_price_paise: None,
            color_price_paise: None,
            default_printer: None,
            supported_paper_sizes: None,
            kiosk_mode: None,
            rush_mode: None,
            supports_color: None,
            ..Default::default()
        })?
    } else {
        db.get_config()?
    };

    state.relay.trigger_reconnect();
    Ok(to_kiosk_state(cfg, &state))
}

#[tauri::command]
pub fn reset_machine_identity(state: State<'_, AppState>) -> Result<KioskState, String> {
    let updated = state.storage.db().reset_machine_identity()?;
    state.logger.log(
        "INFO",
        &format!("Reset kiosk machine ID to {} for relay re-registration", updated.machine_id),
    );
    state.relay.clear_auth_error();
    state.relay.trigger_reconnect();
    Ok(to_kiosk_state(updated, &state))
}

#[tauri::command]
pub fn keep_existing_data(state: State<'_, AppState>) -> Result<KioskState, String> {
    let cfg = state
        .storage
        .db()
        .update_exe_fingerprint(&state.exe_fingerprint)?;
    state.existing_data_prompt.store(false, Ordering::Relaxed);
    state
        .logger
        .log("INFO", "Owner chose to keep existing installation data");
    Ok(to_kiosk_state(cfg, &state))
}

#[tauri::command]
pub fn reset_installation_data(state: State<'_, AppState>) -> Result<KioskState, String> {
    let cfg = state
        .storage
        .db()
        .reset_installation_data(&state.exe_fingerprint)?;
    for dir in [
        state.storage.jobs_dir(),
        std::env::temp_dir().join("jetprint-jobs"),
    ] {
        if let Err(err) = std::fs::remove_dir_all(&dir) {
            if err.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[JetPrint] Failed to clear jobs dir: {err}");
            }
        }
    }
    let _ = std::fs::create_dir_all(state.storage.jobs_dir());
    state.existing_data_prompt.store(false, Ordering::Relaxed);
    state.relay.trigger_reconnect();
    state
        .logger
        .log("INFO", "Reset installation data and cleared previous print files");
    Ok(to_kiosk_state(cfg, &state))
}

#[tauri::command]
pub async fn pick_storage_folder() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        #[cfg(target_os = "macos")]
        {
            let output = std::process::Command::new("osascript")
                .args([
                    "-e",
                    r#"POSIX path of (choose folder with prompt "Select JetPrint Storage Folder")"#,
                ])
                .output();
            if let Ok(out) = output {
                if out.status.success() {
                    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !path.is_empty() {
                        return Some(path.trim_end_matches('/').to_string());
                    }
                }
            }
            None
        }
        #[cfg(target_os = "windows")]
        {
            let script = r#"Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select JetPrint Storage Folder'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }"#;
            let output = std::process::Command::new("powershell")
                .args(["-NoProfile", "-Command", script])
                .output();
            if let Ok(out) = output {
                if out.status.success() {
                    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !path.is_empty() {
                        return Some(path);
                    }
                }
            }
            None
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            if let Ok(out) = std::process::Command::new("zenity")
                .args([
                    "--file-selection",
                    "--directory",
                    "--title=Select JetPrint Storage Folder",
                ])
                .output()
            {
                if out.status.success() {
                    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !path.is_empty() {
                        return Some(path);
                    }
                }
            }
            if let Ok(out) = std::process::Command::new("kdialog")
                .args(["--getexistingdirectory", "."])
                .output()
            {
                if out.status.success() {
                    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !path.is_empty() {
                        return Some(path);
                    }
                }
            }
            None
        }
    })
    .await
    .map_err(|e| format!("Folder picker task failed: {e}"))
}

#[tauri::command]
pub fn set_storage_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<KioskState, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Storage folder path cannot be empty".to_string());
    }
    let new_dir = normalize_storage_dir(std::path::Path::new(trimmed));
    state
        .storage
        .switch_storage_dir(&state.app_data_dir, new_dir.clone())?;
    state.logger.set_data_dir(&new_dir);
    state.logger.log(
        "INFO",
        &format!("Storage folder updated to {}", new_dir.display()),
    );
    let cfg = state.storage.db().get_config()?;
    Ok(to_kiosk_state(cfg, &state))
}

#[tauri::command]
pub fn get_logs(state: State<'_, AppState>, limit: Option<usize>) -> Result<Vec<String>, String> {
    state.logger.read_logs(limit.unwrap_or(500))
}

#[tauri::command]
pub fn clear_logs(state: State<'_, AppState>) -> Result<(), String> {
    state.logger.clear_logs()
}

// Creating a WebView from a synchronous Tauri command can deadlock WebView2 on Windows.
#[tauri::command]
pub async fn open_logs_window(app: AppHandle) -> Result<(), String> {
    let _guard = LOGS_WINDOW_LOCK.lock().await;
    if let Some(win) = app.get_webview_window("logs") {
        let _ = win.unminimize();
        win.set_focus()
            .map_err(|e| format!("Failed to focus logs window: {e}"))?;
        return Ok(());
    }

    WebviewWindowBuilder::new(&app, "logs", WebviewUrl::App("index.html?view=logs".into()))
        .title("JetPrint — Application Logs")
        .inner_size(900.0, 620.0)
        .build()
        .map_err(|e| format!("Failed to open logs window: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn is_fullscreen(window: tauri::Window) -> Result<bool, String> {
    window.is_fullscreen().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_fullscreen(window: tauri::Window) -> Result<bool, String> {
    let current = window.is_fullscreen().map_err(|e| e.to_string())?;
    let target = !current;
    window.set_fullscreen(target).map_err(|e| e.to_string())?;
    Ok(target)
}

#[tauri::command]
pub fn set_fullscreen(window: tauri::Window, fullscreen: bool) -> Result<(), String> {
    window.set_fullscreen(fullscreen).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub available: bool,
    pub latest_version: String,
    pub download_url: Option<String>,
    pub body: Option<String>,
    pub date: Option<String>,
}

fn build_resilient_updater(
    app: &AppHandle,
    current_version: &str,
) -> Result<tauri_plugin_updater::Updater, String> {
    let mut builder = app.updater_builder();
    builder = builder
        .header("User-Agent", format!("JetPrint/{current_version}"))
        .map_err(|e| e.to_string())?;
    builder = builder.timeout(Duration::from_secs(15));
    builder = builder.configure_client(|cb| {
        cb.connect_timeout(Duration::from_millis(2500)).no_proxy()
    });
    builder
        .build()
        .map_err(|e| format!("Failed to build updater: {e}"))
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    state.logger.log(
        "INFO",
        &format!("Checking for updates (current version: v{current_version})..."),
    );

    // 1. Try resilient updater instance configured with connect_timeout and no_proxy
    if let Ok(updater) = build_resilient_updater(&app, &current_version) {
        match updater.check().await {
            Ok(Some(update)) => {
                let latest_version = update.version.clone();
                let body = update.body.clone();
                let date = update.date.map(|d| d.to_string());
                let download_url = Some(update.download_url.to_string());
                state.logger.log(
                    "INFO",
                    &format!("Update available: v{latest_version} (current: v{current_version})"),
                );
                if let Ok(mut pending) = state.pending_update.lock() {
                    *pending = Some(update);
                }
                return Ok(UpdateCheckResult {
                    current_version,
                    available: true,
                    latest_version,
                    download_url,
                    body,
                    date,
                });
            }
            Ok(None) => {
                state.logger.log(
                    "INFO",
                    &format!("Application is up to date (v{current_version})"),
                );
                if let Ok(mut pending) = state.pending_update.lock() {
                    *pending = None;
                }
                return Ok(UpdateCheckResult {
                    current_version: current_version.clone(),
                    available: false,
                    latest_version: current_version,
                    download_url: None,
                    body: None,
                    date: None,
                });
            }
            Err(e) => {
                state
                    .logger
                    .log("WARN", &format!("Updater check via manifest failed: {e}; falling back to GitHub API"));
            }
        }
    }

    // 2. Fallback: Query GitHub Releases API directly (instant 300ms, avoids Fastly CDN stalls)
    let client = reqwest::Client::builder()
        .user_agent(format!("JetPrint/{current_version}"))
        .connect_timeout(Duration::from_millis(2500))
        .timeout(Duration::from_secs(8))
        .no_proxy()
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    let api_result = client
        .get("https://api.github.com/repos/dharantej1/JetPrint/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            state.logger.log("WARN", &format!("GitHub Releases API query failed: {e}"));
            "Unable to reach update server. Please check your internet connection.".to_string()
        })?;

    if !api_result.status().is_success() {
        return Err("Unable to reach update server. Please check your internet connection.".to_string());
    }

    let json: serde_json::Value = api_result
        .json()
        .await
        .map_err(|e| format!("Failed to parse release metadata: {e}"))?;

    let latest_version = json
        .get("tag_name")
        .and_then(|t| t.as_str())
        .map(|t| t.trim_start_matches('v').to_string())
        .unwrap_or_else(|| current_version.clone());

    let is_newer = match (
        semver::Version::parse(latest_version.trim_start_matches('v')),
        semver::Version::parse(current_version.trim_start_matches('v')),
    ) {
        (Ok(remote), Ok(local)) => remote > local,
        _ => latest_version != current_version,
    };

    let body = json.get("body").and_then(|b| b.as_str()).map(str::to_string);
    let date = json.get("published_at").and_then(|d| d.as_str()).map(str::to_string);

    if !is_newer {
        state.logger.log(
            "INFO",
            &format!("Application is up to date (current: v{current_version}, remote: v{latest_version})"),
        );
        if let Ok(mut pending) = state.pending_update.lock() {
            *pending = None;
        }
        return Ok(UpdateCheckResult {
            current_version: current_version.clone(),
            available: false,
            latest_version,
            download_url: None,
            body,
            date,
        });
    }

    state.logger.log(
        "INFO",
        &format!("Update available: v{latest_version} (current: v{current_version})"),
    );

    Ok(UpdateCheckResult {
        current_version,
        available: true,
        latest_version,
        download_url: None,
        body,
        date,
    })
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let update = {
        let mut guard = state
            .pending_update
            .lock()
            .map_err(|_| "Failed to lock update state".to_string())?;
        guard.take()
    };

    let update = match update {
        Some(u) => u,
        None => {
            let current_version = app.package_info().version.to_string();
            let updater = build_resilient_updater(&app, &current_version)?;
            updater
                .check()
                .await
                .map_err(|e| format!("Failed to check for update: {e}"))?
                .ok_or_else(|| "No update available to install".to_string())?
        }
    };

    state.logger.log(
        "INFO",
        &format!("Downloading and installing JetPrint v{}...", update.version),
    );

    update
        .download_and_install(|_downloaded, _total| {}, || {})
        .await
        .map_err(|e| format!("Failed to download and install update: {e}"))?;

    state.logger.log(
        "INFO",
        "Update installed successfully. Restarting application...",
    );

    app.restart();
}


