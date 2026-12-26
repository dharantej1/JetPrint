//! Kiosk-only payment state. Commit captures before replying to the relay, and
//! commit the refund idempotency key before making any external refund request.
use crate::{
    db::Database, machine_id, models::JobStatus, storage::SharedStorage, ws_client::RelayHandle,
};
use chrono::Utc;
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use ring::{aead, hkdf};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::{sync::MutexGuard, time::Duration};
use uuid::Uuid;

const API: &str = "https://api.razorpay.com/v1";
const KEY_ERROR: &str = "Cannot unlock Razorpay credentials on this machine. Re-enter the keys.";
const MINUTE: i64 = 60_000;

fn now() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    for (table, columns) in [
        (
            "app_config",
            &[
                "razorpay_key_id TEXT",
                "razorpay_key_secret_enc TEXT",
                "session_timeout_minutes INTEGER NOT NULL DEFAULT 60",
            ][..],
        ),
        (
            "print_jobs",
            &[
                "razorpay_order_id TEXT",
                "razorpay_payment_id TEXT",
                "amount_paise INTEGER",
                "expires_at INTEGER",
                "refund_id TEXT",
                "refund_error TEXT",
                "refund_key TEXT",
                "refund_attempts INTEGER NOT NULL DEFAULT 0",
                "next_attempt INTEGER NOT NULL DEFAULT 0",
                "refund_ack INTEGER NOT NULL DEFAULT 0",
            ][..],
        ),
    ] {
        let mut stmt = conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?;
        let names = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for column in columns {
            if !names
                .iter()
                .any(|name| column.starts_with(&format!("{name} ")))
            {
                conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {column}"), [])?;
            }
        }
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS payment_ids ON print_jobs(razorpay_payment_id);
        CREATE UNIQUE INDEX IF NOT EXISTS order_ids ON print_jobs(razorpay_order_id);
        CREATE INDEX IF NOT EXISTS payment_queue ON print_jobs(status, next_attempt);",
    )
}

// The QR's short public machine ID isn't secret. Use its full host-specific
// source with a fresh salt per envelope, and bind the ciphertext to the key ID.
fn encryption_key(salt: &[u8]) -> Result<aead::LessSafeKey, String> {
    let host = machine_id::resolve_raw_hardware_id();
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(host.as_bytes());
    let material = prk
        .expand(&[b"jetprint/razorpay/v1"], &aead::AES_256_GCM)
        .map_err(|_| KEY_ERROR)?;
    Ok(aead::LessSafeKey::new(material.into()))
}

pub fn encrypt(id: &str, secret: &str) -> Result<String, String> {
    let mut salt = [0; 32];
    let mut nonce = [0; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);
    let mut data = secret.as_bytes().to_vec();
    encryption_key(&salt)?
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(id.as_bytes()),
            &mut data,
        )
        .map_err(|_| KEY_ERROR)?;
    Ok(hex::encode([&salt[..], &nonce, &data].concat()))
}

fn decrypt(id: &str, encoded: &str) -> Result<String, String> {
    let mut bytes = hex::decode(encoded).map_err(|_| KEY_ERROR)?;
    if bytes.len() < 60 {
        return Err(KEY_ERROR.into());
    }
    let key = encryption_key(&bytes[..32])?;
    let nonce = aead::Nonce::try_assume_unique_for_key(&bytes[32..44]).map_err(|_| KEY_ERROR)?;
    let plain = key
        .open_in_place(nonce, aead::Aad::from(id.as_bytes()), &mut bytes[44..])
        .map_err(|_| KEY_ERROR)?;
    String::from_utf8(plain.to_vec()).map_err(|_| KEY_ERROR.into())
}

pub struct Razorpay {
    id: String,
    secret: String,
    http: reqwest::Client,
    base: String,
}

impl Razorpay {
    fn new(id: String, secret: String) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(9))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            id,
            secret,
            http,
            base: API.into(),
        })
    }

    pub fn load(db: &Database) -> Result<Self, String> {
        let (id, enc): (String, String) = db
            .payment_conn()?
            .query_row(
                "SELECT razorpay_key_id, razorpay_key_secret_enc FROM app_config WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| "Configure Razorpay keys first")?;
        let secret = decrypt(&id, &enc)?;
        Self::new(id, secret)
    }

    async fn request(
        &self,
        path: &str,
        body: Option<Value>,
        key: Option<&str>,
    ) -> Result<Value, String> {
        let url = format!("{}/{}", self.base, path);
        let mut request = match body {
            Some(body) => self.http.post(url).json(&body),
            None => self.http.get(url),
        };
        if let Some(k) = key {
            request = request.header("X-Refund-Idempotency", k);
        }
        let response = request
            .basic_auth(&self.id, Some(&self.secret))
            .send()
            .await
            .map_err(|_| "Could not reach Razorpay")?;
        if !response.status().is_success() {
            return Err(format!("Razorpay request failed ({})", response.status()));
        }
        response
            .json()
            .await
            .map_err(|_| "Invalid Razorpay response".into())
    }

    fn verify(&self, order: &str, payment: &str, signature: &str) -> Result<(), String> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).map_err(|_| KEY_ERROR)?;
        mac.update(format!("{order}|{payment}").as_bytes());
        let tag = hex::decode(signature).map_err(|_| "invalid_signature")?;
        mac.verify_slice(&tag)
            .map_err(|_| "invalid_signature".into())
    }

    async fn captured(
        &self,
        order: &Order,
        payment: Option<&str>,
    ) -> Result<Option<String>, String> {
        let data = self
            .request(&format!("orders/{}/payments", order.order_id), None, None)
            .await?;
        let items = data["items"].as_array().ok_or("Missing payments")?;
        Ok(items
            .iter()
            .find(|p| {
                p["status"] == "captured"
                    && p["amount"] == order.amount
                    && p["currency"] == "INR"
                    && p["order_id"] == order.order_id
                    && payment.is_none_or(|id| p["id"] == id)
            })
            .and_then(|p| p["id"].as_str())
            .map(str::to_owned))
    }

    async fn refund(&self, job: &Refund) -> Result<Value, String> {
        let response = if let Some(id) = &job.refund_id {
            self.request(&format!("refunds/{id}"), None, None).await?
        } else {
            self.request(
                &format!("payments/{}/refund", job.payment_id),
                Some(json!({"amount":job.amount, "speed":"normal"})),
                Some(&job.key),
            )
            .await?
        };
        if response["payment_id"] != job.payment_id
            || response["amount"] != job.amount
            || response["id"].as_str().is_none_or(str::is_empty)
            || job
                .refund_id
                .as_ref()
                .is_some_and(|id| response["id"] != *id)
        {
            return Err("Unexpected refund response".into());
        }
        Ok(response)
    }
}

#[tauri::command]
pub async fn test_razorpay_keys(
    state: tauri::State<'_, crate::commands::AppState>,
    key_id: String,
    key_secret: String,
) -> Result<(), String> {
    let id = key_id.trim();
    let api = if key_secret.trim().is_empty() {
        let api = Razorpay::load(&state.storage.db())?;
        if api.id != id {
            return Err("Enter the matching key secret".into());
        }
        api
    } else {
        Razorpay::new(id.into(), key_secret.trim().into())?
    };
    api.request("orders?count=1", None, None).await.map(|_| ())
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Rpc {
    CreateOrder {
        amount_paise: i64,
        receipt: String,
        notes: Value,
        checkout_expires_at: i64,
    },
    VerifyPayment {
        razorpay_order_id: String,
        razorpay_payment_id: String,
        razorpay_signature: String,
    },
}

#[derive(Deserialize)]
pub struct Request {
    pub request_id: String,
    pub job_id: String,
    #[serde(flatten)]
    pub rpc: Rpc,
}

struct Order {
    job_id: String,
    order_id: String,
    amount: i64,
    deadline: i64,
}

struct Refund {
    job_id: String,
    payment_id: String,
    amount: i64,
    key: String,
    refund_id: Option<String>,
    attempts: u32,
}

pub async fn handle_request(db: &Database, request: Request) -> Value {
    let mut result =
        json!({"type":"payment_result","request_id":request.request_id,"job_id":request.job_id});
    let response = match Razorpay::load(db) {
        Ok(api) => run_request(db, &api, &request.job_id, request.rpc).await,
        Err(e) => Err(e),
    };
    match response {
        Ok(fields) => result
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone()),
        Err(e) => {
            result["error"] = json!(if e == "invalid_signature" {
                "invalid_signature"
            } else {
                "payment_unavailable"
            })
        }
    }
    result
}

async fn run_request(db: &Database, api: &Razorpay, id: &str, rpc: Rpc) -> Result<Value, String> {
    match rpc {
        Rpc::CreateOrder {
            amount_paise,
            receipt,
            notes,
            checkout_expires_at,
        } => {
            if amount_paise <= 0 || receipt != id || !valid_job_id(id) {
                return Err("Invalid order".into());
            }
            let response = api
                .request(
                    "orders",
                    Some(json!({"amount":amount_paise,"currency":"INR",
                "receipt":receipt,"notes":notes})),
                    None,
                )
                .await?;
            let order = response["id"].as_str().ok_or("Missing order ID")?;
            db.save_order(id, order, amount_paise, checkout_expires_at)?;
            Ok(json!({"order_id":order,"key_id":api.id}))
        }
        Rpc::VerifyPayment {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
        } => {
            let order = db.order(id)?;
            if order.order_id != razorpay_order_id {
                return Err("invalid_signature".into());
            }
            api.verify(&order.order_id, &razorpay_payment_id, &razorpay_signature)?;
            let payment = api
                .captured(&order, Some(&razorpay_payment_id))
                .await?
                .ok_or("Waiting for capture")?;
            Ok(json!({"expires_at":db.capture(&order,&payment)?}))
        }
    }
}

pub fn valid_job_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl Database {
    fn payment_conn(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.conn.lock().map_err(|e| e.to_string())
    }

    fn save_order(&self, id: &str, order: &str, amount: i64, deadline: i64) -> Result<(), String> {
        self.payment_conn()?.execute("INSERT INTO print_jobs
            (id,otp,files_json,status,created_at,razorpay_order_id,amount_paise,expires_at,next_attempt)
            VALUES (?1,'','[]','pending_payment',?2,?3,?4,?5,?6)",
            params![id,Utc::now().to_rfc3339(),order,amount,deadline,now()+15_000]).map_err(|e| e.to_string())?;
        Ok(())
    }

    fn order(&self, id: &str) -> Result<Order, String> {
        self.payment_conn()?.query_row("SELECT razorpay_order_id,amount_paise,expires_at
            FROM print_jobs WHERE id=?1 AND status IN ('pending_payment','awaiting_dispatch','pending')",
            [id],|r| Ok(Order { job_id:id.into(),order_id:r.get(0)?,amount:r.get(1)?,deadline:r.get(2)? }))
            .map_err(|e|e.to_string())
    }

    fn capture(&self, order: &Order, payment: &str) -> Result<i64, String> {
        let conn = self.payment_conn()?;
        // If checkout already expired the PDFs may be gone. Refund immediately.
        conn.execute(
            "UPDATE print_jobs SET razorpay_payment_id=?1, status='awaiting_dispatch',
            expires_at=CASE WHEN expires_at<=?2 THEN ?2 ELSE ?2+
            (SELECT session_timeout_minutes FROM app_config WHERE id=1)*60000 END, next_attempt=0
            WHERE id=?3 AND razorpay_order_id=?4 AND status='pending_payment'",
            params![payment, now(), order.job_id, order.order_id],
        )
        .map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT expires_at FROM print_jobs WHERE id=?1 AND razorpay_payment_id=?2
            AND status IN ('awaiting_dispatch','pending')",
            params![order.job_id, payment],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())
    }

    pub fn cancel_or_refund(&self, id: &str, expiry: bool) -> Result<JobStatus, String> {
        let status: String = self
            .payment_conn()?
            .query_row(
                "UPDATE print_jobs SET
            status=CASE WHEN razorpay_payment_id IS NULL THEN 'cancelled' ELSE 'pending_refund' END,
            refund_key=?1, next_attempt=0 WHERE id=?2 AND
            ((?3 AND ((status IN ('pending','awaiting_dispatch') AND expires_at<=?4)
              OR (razorpay_payment_id IS NULL AND status IN ('pending','failed'))))
              OR (NOT ?3 AND status IN ('pending','failed'))) RETURNING status",
                params![Uuid::new_v4().to_string(), id, expiry, now()],
                |r| r.get(0),
            )
            .map_err(|_| "Job can no longer be cancelled")?;
        Ok(JobStatus::from_str(&status))
    }

    fn due_refunds(&self) -> Result<Vec<Refund>, String> {
        let conn = self.payment_conn()?;
        let mut stmt = conn.prepare("SELECT id,razorpay_payment_id,amount_paise,refund_key,refund_id,refund_attempts
            FROM print_jobs WHERE status='pending_refund' AND next_attempt<=?1 ORDER BY next_attempt LIMIT 32").map_err(|e|e.to_string())?;
        let rows = stmt
            .query_map([now()], |r| {
                Ok(Refund {
                    job_id: r.get(0)?,
                    payment_id: r.get(1)?,
                    amount: r.get(2)?,
                    key: r.get(3)?,
                    refund_id: r.get(4)?,
                    attempts: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }

    fn record_refund(&self, job: &Refund, result: Result<Value, String>) -> Result<(), String> {
        let mut key = job.key.clone();
        let mut refund_id = job.refund_id.clone();
        let mut status = "pending_refund";
        let error = match result {
            Err(e) => Some(e),
            Ok(data) => {
                refund_id = data["id"].as_str().map(str::to_owned);
                match data["status"].as_str() {
                    Some("processed") => {
                        status = "refunded";
                        None
                    }
                    Some("failed") => {
                        // Only a definitive failure permits a fresh attempt.
                        key = Uuid::new_v4().to_string();
                        refund_id = None;
                        Some("Razorpay refund failed".to_string())
                    }
                    _ => None,
                }
            }
        };
        let delay = (15_000_i64 << job.attempts.min(8)).min(60 * MINUTE);
        self.payment_conn()?
            .execute(
                "UPDATE print_jobs SET status=?1,refund_id=?2,refund_error=?3,
            refund_key=?4,refund_attempts=refund_attempts+1,next_attempt=?5
            WHERE id=?6 AND status='pending_refund' AND refund_key=?7",
                params![
                    status,
                    refund_id,
                    error,
                    key,
                    now() + delay,
                    job.job_id,
                    job.key
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn ack_refund(&self, id: &str, refund: &str) -> Result<(), String> {
        self.payment_conn()?.execute("UPDATE print_jobs SET refund_ack=1 WHERE id=? AND refund_id=? AND status='refunded'",
            [id,refund]).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn replay_payments(&self, relay: &RelayHandle, reconnect: bool) -> Result<(), String> {
        if !relay.is_connected() {
            return Ok(());
        }
        let conn = self.payment_conn()?;
        let mut stmt = conn.prepare("SELECT id,status,razorpay_order_id,razorpay_payment_id,amount_paise,refund_id,expires_at
            FROM print_jobs WHERE status='awaiting_dispatch' OR (status='refunded' AND refund_ack=0)
            OR (?1 AND status='pending_refund')").map_err(|e|e.to_string())?;
        let rows = stmt
            .query_map([reconnect], |r| {
                let id: String = r.get(0)?;
                let status: String = r.get(1)?;
                Ok(if status == "awaiting_dispatch" {
                    json!({"type":"payment_captured","job_id":id,"order_id":r.get::<_,String>(2)?,
                    "payment_id":r.get::<_,String>(3)?,"expires_at":r.get::<_,i64>(6)?})
                } else {
                    json!({"type":"job_status_update","job_id":id,"status":status,
                    "amount_paise":r.get::<_,i64>(4)?,"refund_id":r.get::<_,Option<String>>(5)?})
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            relay.send_payment(row.map_err(|e| e.to_string())?);
        }
        Ok(())
    }

    fn due_orders(&self) -> Result<Vec<String>, String> {
        let conn = self.payment_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id FROM print_jobs WHERE status='pending_payment'
            AND next_attempt<=?1 ORDER BY next_attempt LIMIT 32",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([now()], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }

    async fn poll_order(&self, api: &Razorpay, id: &str) -> Result<(), String> {
        let order = self.order(id)?;
        let delay = if order.deadline < now() {
            30 * MINUTE
        } else {
            30_000
        };
        self.payment_conn()?
            .execute(
                "UPDATE print_jobs SET next_attempt=? WHERE id=? AND status='pending_payment'",
                params![now() + delay, id],
            )
            .map_err(|e| e.to_string())?;
        if let Some(payment) = api.captured(&order, None).await? {
            self.capture(&order, &payment)?;
        } else if now() > order.deadline + 48 * 60 * MINUTE {
            self.payment_conn()?
                .execute(
                    "DELETE FROM print_jobs WHERE id=? AND status='pending_payment'",
                    [id],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

async fn process_queue(storage: &SharedStorage, relay: &RelayHandle) -> Result<(), String> {
    use futures_util::{stream, StreamExt};
    let db = storage.db();
    let refunds = db.due_refunds()?;
    let orders = db.due_orders()?;
    if refunds.is_empty() && orders.is_empty() {
        return db.replay_payments(relay, false);
    }
    let api = Razorpay::load(&db)?;
    let db = &*db;
    let api = &api;
    stream::iter(refunds)
        .for_each_concurrent(4, |job| async move {
            if let Ok(Some(print_job)) = db.get_job_by_id(&job.job_id) {
                crate::storage::delete_job_files(&print_job, &storage.jobs_dir());
            }
            if let Err(e) = db.record_refund(&job, api.refund(&job).await) {
                eprintln!("Refund update failed: {e}");
            }
        })
        .await;
    stream::iter(orders)
        .for_each_concurrent(4, |id| async move {
            if let Err(e) = db.poll_order(api, &id).await {
                eprintln!("Payment poll failed: {e}");
            }
        })
        .await;
    db.replay_payments(relay, false)
}

pub fn spawn_worker(storage: SharedStorage, relay: RelayHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(e) = process_queue(&storage, &relay).await {
                eprintln!("Payment queue: {e}");
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(10)) => {},
                _ = relay.payment_wakeup.notified() => {},
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        models::{PrintJob, UpdateSettingsInput},
        storage::cleanup_expired_job_files,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn configure(db: &Database) {
        let settings = UpdateSettingsInput {
            razorpay_key_id: Some("rzp_test_1".into()),
            razorpay_key_secret: Some("private-example".into()),
            session_timeout_minutes: Some(5),
            ..Default::default()
        };
        db.update_settings(&settings).unwrap();
    }

    #[test]
    fn credentials_survive_reopen_and_detect_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jetprint.db");
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(db.get_config().unwrap().session_timeout_minutes, 60);
            assert!(Razorpay::load(&db).is_err());
            configure(&db);
            let cfg = db.update_settings(&UpdateSettingsInput::default()).unwrap();
            assert!(cfg.has_razorpay_secret);
            assert_eq!(cfg.session_timeout_minutes, 5);
            let enc: String = db
                .payment_conn()
                .unwrap()
                .query_row("SELECT razorpay_key_secret_enc FROM app_config", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert!(!enc.contains("private-example"));
            assert!(decrypt("different-key", &enc).is_err());
            assert!(decrypt("rzp_test_1", &format!("{enc}00")).is_err());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let db = Database::open(&path).unwrap();
        let api = Razorpay::load(&db).unwrap();
        assert_eq!(api.secret, "private-example");
        let mut signer = Hmac::<Sha256>::new_from_slice(b"private-example").unwrap();
        signer.update(b"order_1|pay_1");
        let signature = hex::encode(signer.finalize().into_bytes());
        assert!(api.verify("order_1", "pay_1", &signature).is_ok());
        assert!(api.verify("order_2", "pay_1", &signature).is_err());
        assert!(api.verify("order_1", "pay_1", "not hex").is_err());
    }

    fn paid_job(db: &Database) -> PrintJob {
        db.save_order("job_1", "order_1", 500, now() + MINUTE)
            .unwrap();
        let order = db.order("job_1").unwrap();
        let expires = db.capture(&order, "pay_1").unwrap();
        assert!((expires - now() - 5 * MINUTE).abs() < 1000);
        assert_eq!(db.capture(&order, "pay_1").unwrap(), expires);
        let mut job = db.get_job_by_id("job_1").unwrap().unwrap();
        job.otp = "123456".into();
        job.status = JobStatus::Pending;
        db.insert_job(&job).unwrap();
        job
    }

    fn expire(db: &Database) {
        db.payment_conn()
            .unwrap()
            .execute("UPDATE print_jobs SET expires_at=1", [])
            .unwrap();
    }

    #[test]
    fn expired_job_cannot_print_or_be_redispatched_and_refund_retries_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jetprint.db");
        let db = Database::open(&path).unwrap();
        configure(&db);
        let job = paid_job(&db);
        let files = dir.path().join("job_1");
        std::fs::create_dir(&files).unwrap();
        std::fs::write(files.join("doc.pdf"), b"data").unwrap();
        assert_eq!(
            cleanup_expired_job_files(&db, dir.path(), None, None).unwrap(),
            0
        );
        expire(&db);
        assert!(db.update_job_status(&job.id, JobStatus::Printing).is_err());
        assert_eq!(
            cleanup_expired_job_files(&db, dir.path(), None, None).unwrap(),
            1
        );
        assert!(!files.exists());
        assert!(db.insert_job(&job).is_err());
        let refund = db.due_refunds().unwrap().pop().unwrap();
        assert_eq!(refund.amount, 500);
        assert_eq!(refund.payment_id, "pay_1");
        db.record_refund(&refund, Err("response lost".into()))
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert!(db.due_refunds().unwrap().is_empty());
        db.payment_conn()
            .unwrap()
            .execute("UPDATE print_jobs SET next_attempt=0", [])
            .unwrap();
        let retry = db.due_refunds().unwrap().pop().unwrap();
        assert_eq!(retry.key, refund.key);
        assert_eq!(retry.attempts, 1);
        assert_eq!(
            db.get_job_by_id("job_1").unwrap().unwrap().status,
            JobStatus::PendingRefund
        );
    }

    #[test]
    fn interrupted_paid_print_requires_explicit_owner_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jetprint.db");
        let db = Database::open(&path).unwrap();
        configure(&db);
        let job = paid_job(&db);
        db.update_job_status(&job.id, JobStatus::Printing).unwrap();
        expire(&db);
        assert!(db.cancel_or_refund(&job.id, false).is_err());
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.get_job_by_id(&job.id).unwrap().unwrap().status,
            JobStatus::Failed
        );
        assert_eq!(
            cleanup_expired_job_files(&db, dir.path(), None, None).unwrap(),
            0
        );
        assert_eq!(
            db.cancel_or_refund(&job.id, false).unwrap(),
            JobStatus::PendingRefund
        );
        assert!(db.cancel_or_refund(&job.id, false).is_err());
    }

    #[tokio::test]
    async fn simulated_razorpay_poll_and_refund_confirmation() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let db = Database::open_in_memory().unwrap();
        configure(&db);
        let mut api = Razorpay::load(&db).unwrap();
        api.base = format!("http://{}", listener.local_addr().unwrap());
        let mock = tokio::spawn(async move {
            let mut refund_key = None;
            for (path, body) in [
                ("POST /orders", json!({"id":"order_1"})),
                (
                    "GET /orders/order_1/payments",
                    json!({"items":[
                        {"id":"pay_0","order_id":"order_1","amount":500,"currency":"INR","status":"authorized"},
                        {"id":"pay_1","order_id":"order_1","amount":500,"currency":"INR","status":"captured"}
                    ]}),
                ),
                ("POST /payments/pay_1/refund", Value::Null),
                (
                    "POST /payments/pay_1/refund",
                    json!({"id":"rfnd_1","payment_id":"pay_1","amount":500,"status":"pending"}),
                ),
                (
                    "GET /refunds/rfnd_1",
                    json!({"id":"rfnd_1","payment_id":"pay_1","amount":500,"status":"processed"}),
                ),
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = vec![];
                while !bytes.ends_with(b"\r\n\r\n") {
                    bytes.push(socket.read_u8().await.unwrap());
                }
                let request = String::from_utf8(bytes).unwrap();
                assert!(request.starts_with(path));
                assert!(request.contains("authorization: Basic "));
                if path.starts_with("POST") {
                    let len: usize = request
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .unwrap()
                        .parse()
                        .unwrap();
                    let mut buf = vec![0; len];
                    socket.read_exact(&mut buf).await.unwrap();
                    assert_eq!(
                        serde_json::from_slice::<Value>(&buf).unwrap()["amount"],
                        500
                    );
                }
                if path.ends_with("/refund") {
                    let key = request
                        .lines()
                        .find_map(|l| l.strip_prefix("x-refund-idempotency: "))
                        .unwrap();
                    assert_eq!(refund_key.get_or_insert_with(|| key.to_string()), key);
                }
                if body.is_null() {
                    continue;
                }
                let body = body.to_string();
                socket.write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let request: Request = serde_json::from_value(
            json!({"type":"create_order","job_id":"job_1","request_id":"r",
            "amount_paise":500,"notes":{},"receipt":"job_1","checkout_expires_at":now()+MINUTE}),
        )
        .unwrap();
        let result = run_request(&db, &api, &request.job_id, request.rpc)
            .await
            .unwrap();
        assert_eq!(result, json!({"order_id":"order_1","key_id":"rzp_test_1"}));
        db.poll_order(&api, "job_1").await.unwrap();
        assert_eq!(
            db.get_job_by_id("job_1").unwrap().unwrap().status,
            JobStatus::AwaitingDispatch
        );
        expire(&db);
        db.cancel_or_refund("job_1", true).unwrap();
        for expected in [
            JobStatus::PendingRefund,
            JobStatus::PendingRefund,
            JobStatus::Refunded,
        ] {
            db.payment_conn()
                .unwrap()
                .execute("UPDATE print_jobs SET next_attempt=0", [])
                .unwrap();
            let refund = db.due_refunds().unwrap().pop().unwrap();
            db.record_refund(&refund, api.refund(&refund).await)
                .unwrap();
            assert_eq!(db.get_job_by_id("job_1").unwrap().unwrap().status, expected);
        }
        mock.await.unwrap();
        assert!(db.due_refunds().unwrap().is_empty());
    }
}
