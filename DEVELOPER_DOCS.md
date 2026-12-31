# JetPrint Developer Documentation

Technical reference for the JetPrint system: Cloud Relay HTTP/WebSocket APIs, Tauri v2 Rust backend, React/TypeScript frontend, production deployment, and GitHub Actions release pipeline.

> See [`README.md`](README.md) for quick-start, [`OWNER_SETUP_GUIDE.md`](OWNER_SETUP_GUIDE.md) for shop-owner setup, and [`desktop-kiosk/src-tauri/UPDATER_SETUP.md`](desktop-kiosk/src-tauri/UPDATER_SETUP.md) for signing key setup.

## Table of Contents

- [1. System Architecture & Data Flow](#1-system-architecture--data-flow)
- [2. Cloud Relay (`cloud-relay/`)](#2-cloud-relay-cloud-relay)
  - [Environment Variables](#environment-variables-cloud-relayenvexample)
  - [Orientation Fidelity & Document Pre-Flight](#orientation-fidelity--document-pre-flight-srcpdfts--publicappjs)
  - [HTTP Endpoints](#http-endpoints-cloud-relaysrcroutesapits--appts)
  - [WebSocket Protocol](#websocket-protocol-ws-cloud-relaysrcwsts)
- [3. Tauri v2 Rust Backend (`desktop-kiosk/src-tauri/`)](#3-tauri-v2-rust-backend-desktop-kiosksrc-tauri)
  - [Modules](#modules)
  - [Tauri Commands & Events](#tauri-commands-srccommandsrs--events)
- [4. React / TypeScript Frontend (`desktop-kiosk/src/`)](#4-react--typescript-frontend-desktop-kiosksrc)
- [5. GitHub Actions Release Pipeline & Auto-Updater](#5-github-actions-release-pipeline--auto-updater)
- [6. Production Deployment & Shop Onboarding](#6-production-deployment--shop-onboarding)
- [7. Local Development & Testing Commands](#7-local-development--testing-commands)

---

## 1. System Architecture & Data Flow

```text
Customer Mobile Browser
  │  1. Scans QR -> GET /upload?machine_id=<id>
  │  2. Fetches pricing -> GET /api/machines/:machineId
  │  3. Uploads PDF/Images -> POST /api/jobs (EXIF auto-rotation, PDF normalization, creates Razorpay order)
  │  4. Completes UPI payment -> browser sends POST /api/jobs/:jobId/verify
  ▼
Cloud Relay (cloud-relay/)
  │  5. Asks kiosk to verify signature and confirm capture, then generates 6-digit OTP
  │  6. Dispatches job over WebSocket (/ws); if kiosk is offline, job stays queued as unacknowledged
  ▼
Tauri v2 Desktop Kiosk (desktop-kiosk/src-tauri/)
  │  7. ws_client.rs receives job_dispatch (or flushes unacknowledged jobs on connect/reconnect)
  │  8. Downloads files via GET /api/jobs/:jobId/files/:fileId with 3-attempt progressive backoff
  │  9. Inserts job + OTP into local SQLite (jetprint.db -> print_jobs), emits "job-received", and sends job_ack
  │  10. Background sync: polls GET /api/machines/:machineId/active-jobs on connect and queue refresh
  ▼
Kiosk UI & Print Engines (desktop-kiosk/src/ + printer.rs + macos_print.m)
     11. Self-Service OTP keypad (with on-demand GET /api/jobs/by-otp/:otp fallback) OR Owner Mode Queue
     12. Submits to the compatible macOS, CUPS, or Windows print queue
```

---

## 2. Cloud Relay (`cloud-relay/`)

### Payment routing and refunds

Deploy both components together. No Razorpay webhooks are used: when upgrading from a relay-hosted Razorpay setup, remove all old `cloud-relay` Razorpay environment variables (`RAZORPAY_*`) and delete any legacy `/api/webhooks/razorpay` webhook subscription in the Razorpay Dashboard.

On each kiosk, configure a Razorpay account with automatic capture enabled:
1. In the Razorpay Dashboard, verify **Account & Settings → Payments and refunds → Capture and refund settings → Auto-capture all payments**.
2. Ensure the Dashboard **Test Mode / Live Mode** toggle matches the API keys you generate.
3. In the kiosk **Owner Settings → Razorpay Configuration**, enter the **Key ID** and **Key Secret** and click **Test Keys** (`test_razorpay_keys` validates credentials via `GET /v1/orders?count=1`). Leave `DEV_MODE=false` on the relay for real checkout and Razorpay Test Keys.

The kiosk advertises `payments_ready` during registration and authentication. Live checkout requires a ready socket:
- **Order & Verification (`create_order`, `verify_payment`)**: The relay sends `create_order` and `verify_payment` requests over `/ws` and waits up to 12 seconds for a matching `payment_result`. Only the public `key_id` is sent to Checkout. On `verify_payment`, the kiosk verifies the HMAC-SHA256 signature (`order_id|payment_id`) and queries `GET /v1/orders/{id}/payments` to confirm `status == "captured"`, `amount`, `currency == "INR"`, and `order_id`.
- **Background Polling Fallback (`payment_captured`)**: If the browser Checkout callback is missed or the kiosk was offline, the kiosk background worker polls `GET /v1/orders/{id}/payments` on pending orders (every 30 seconds before checkout expiry, every 30 minutes after, dropping uncaptured orders 48 hours past deadline) and sends `payment_captured` over `/ws` until job dispatch succeeds.
- **Auto-Refunds**: The kiosk stores the AES-256-GCM encrypted secret and payment state in SQLite. Unstarted paid sessions expire after 60 minutes by default (`session_timeout_minutes`), and cancelling a pending or failed paid job (`cancel_job`) also queues a full refund. A print failure alone requires owner review. Refund retries use `POST /v1/payments/{id}/refund` with a persistent `X-Refund-Idempotency` key and exponential backoff, then poll `GET /v1/refunds/{id}` until Razorpay reports `processed`.

The relay removes expired and refunded uploads and clears their OTPs. It stores confirmed receipts under `UPLOAD_DIR/.refunds` for 36 hours. Use persistent storage for that directory across deployments. Active jobs and the kiosk registry remain in memory. The status endpoint returns `pending_refund` or `refunded`, `amount_paise` and the confirmed `refund_id`. The kiosk replays confirmations until it receives `refund_ack`.

### Environment Variables (`cloud-relay/.env.example`)

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP & WebSocket server port | `3000` |
| `PUBLIC_URL` | Base URL for `download_url` (auto-detected from `Host` if empty) | `""` |
| `DEV_MODE` | Enable simulated payments for development only | `false` |
| `DEFAULT_BW_PRICE_PAISE` | Fallback B&W price per page in paise | `200` |
| `DEFAULT_COLOR_PRICE_PAISE` | Fallback Color price per page in paise | `1000` |
| `UPLOAD_DIR` | Temporary upload directory | `./uploads` |
| `FILE_TTL_MS` | Unpaid checkout lifetime in milliseconds | `3600000` |

### Orientation Fidelity & Document Pre-Flight (`src/pdf.ts` & `public/app.js`)

- **`getJpegExifOrientation(buffer)`**: Binary parser for JPEG APP1 markers extracting EXIF Tag `0x0112` (Orientation).
- **`exifOrientationToDegrees(orientation)`**: Converts EXIF tags (3 -> 180°, 6 -> 270° in PDF coordinates, 8 -> 90°) to compensate for camera rotation.
- **`checkPdfNeedsNormalization(buffer, mime, name, settings)`**: Detects whether a document contains non-standard page rotations, landscape viewports, or custom sheet sizes.
- **`buildPrintReadyPdf(buffer, mime, name, settings)`**: Pre-rotates pages and embeds raster images into a normalized PDF document with standardized media boxes, marked with `printReady: true` in the wire payload.

Photo Collage and ID Card Copy use browser composition in `public/photo-layout.js` for the preview and PDF. They upload with `photoLayout: true`. The relay checks media boxes and orientation against the requested paper before marking the file `printReady`. For standalone image grids, `imageGridFill` determines whether the relay repeats the source image or leaves unused cells blank. Billing counts printed faces per copy.

### Printer capability sync and release

- The kiosk sends `printerProfiles` on `register`, `auth`, and `config_update`. Each owner-enabled queue contributes `sizes`, `bw`, `color`, and `duplex`. These describe the owner configuration independently of device connectivity.
- `POST /api/jobs` checks each file against the kiosk profiles before creating a payment order. The kiosk revalidates current settings and queue eligibility for all files before submitting the first one.
- If release cannot proceed, the kiosk retains the order and reports `held` to the relay. The OTP screen can offer a compatible single-sided layout with a revised sheet count. On confirmation, the kiosk persists the changed sides before submission and sends `simplex_confirmed` to update the relay. Previously paid amounts are retained.
- The wire status `printed` records successful OS queue submission. The interface displays **Sent to printer** because physical completion is outside this signal.

### HTTP Endpoints (`cloud-relay/src/routes/api.ts` & `app.ts`)

| Method & Path | Purpose |
|---|---|
| `GET /upload?machine_id=<id>` | Serves the mobile upload & UPI checkout web app (`cloud-relay/public/`). |
| `GET /api/health` | Health check and current payment mode (`devMode`). |
| `GET /api/machines/:machineId` | Returns kiosk online status and synced pricing (`bwPerPagePaise`, `colorPerPagePaise`, `shopName`, `supportedPaperSizes`, `printerProfiles`). |
| `GET /api/machines/:machineId/active-jobs` | Returns active unprinted jobs for kiosk synchronization. Requires `Authorization: Bearer <auth_token>` (or `?token=<auth_token>`). |
| `GET /api/jobs/by-otp/:otp` | On-demand OTP lookup fallback returning full job payload and file download URLs. Requires kiosk `Authorization: Bearer <auth_token>` matching the target machine. |
| `POST /api/jobs` | Accepts multipart `files`, `machine_id`, `copies`, `color` (plus `per_file_settings`); detects PDF page counts; calculates amount in paise; creates Razorpay order (or dev order). |
| `GET /api/jobs/:jobId/status` | Polls job payment/print status; returns 6-digit `otp` once paid. |
| `GET /api/jobs/:jobId/files/:fileId` | Downloads an uploaded file. Requires `Authorization: Bearer <auth_token>` (or `?token=<auth_token>`). |
| `POST /api/jobs/:jobId/verify` | Forwards Checkout details to the kiosk for signature and capture verification. |
| `POST /api/dev/jobs/:jobId/pay` | Simulates payment when `devMode` is active (requires explicit `DEV_MODE=true`). |

### WebSocket Protocol (`/ws`, `cloud-relay/src/ws.ts`)

#### Machine Identity & Re-Registration Protocol

When a kiosk connects to `/ws`, it establishes its identity using either a registration or authentication handshake:

- **Registration (`type: 'register'`)**:
  Sent when the kiosk lacks an active authentication token (e.g., initial startup, factory reset, or after `reset_machine_identity`).
  - **Deterministic `preferredMachineId` Preservation**: If the kiosk transmits a `machine_id` (its persisted SQLite identity, including during offline re-registration after an in-memory relay restart or `reset_machine_identity`), the relay honors and preserves it rather than assigning a random machine ID, keeping QR codes stable.
  - The relay generates a new `authToken`, stores `payments_ready`, pricing, and paper size capabilities, marks the machine online, responds with `registered`, and immediately initiates an unacknowledged job flush.
- **Authentication (`type: 'auth'`)**:
  Sent during standard reconnects when the kiosk has a persisted `auth_token`.
  - The relay verifies the token against its registry. If valid, it responds with `auth_ok` and flushes any pending unacknowledged jobs.
  - Existing machine IDs require the saved token. A duplicate registration is rejected.
- **Clearing Stale Auth Errors**:
  During reconnection attempts (in `RelayHandle::request_reconnect` and `set_status`), any previously recorded auth errors (`guard.2`) are explicitly cleared (`None`), ensuring UI badges immediately reflect the active retry state rather than remaining stuck on stale error notices.

#### Offline Job Delivery & Acknowledgement Lifecycle

If the kiosk disconnects during checkout, it resumes polling pending orders on startup.

1. **Unacknowledged Job Flush on Connect/Reconnect**:
   The relay holds paid jobs in memory. When the kiosk connects (via either `register` or `auth`), the relay immediately invokes `flushPendingJobs(machineId)`. This queries `getUnacknowledgedPaidJobs(machineId)` to retrieve all paid/dispatched jobs that have not yet been acknowledged (`job.acknowledged !== true`), dispatching them in chronological order.
2. **Kiosk Delivery Acknowledgement (`job_ack`)**:
   Once the desktop kiosk successfully downloads all job files to local disk and commits the job record to SQLite, it transmits a `job_ack` message over the WebSocket: `{ "type": "job_ack", "job_id": "..." }`.
3. **Relay Acknowledgement State**:
   Upon receiving `job_ack` (or a terminal `job_status_update` of `printing`, `printed`, `failed`, or `cancelled`), the relay marks the job as acknowledged (`job.acknowledged = true`, `job.acknowledgedAt = Date.now()`), removing it from subsequent reconnection flushes.

**Kiosk → Relay Messages:**
- `register`: `{ "type": "register", "machine_id"?: string, "payments_ready"?: boolean, "pricing": { "bwPerPagePaise", "colorPerPagePaise", "shopName"? }, "supportedPaperSizes"?: string[] }`
- `auth`: `{ "type": "auth", "machine_id": string, "auth_token"?: string, "payments_ready"?: boolean, "pricing": { "bwPerPagePaise", "colorPerPagePaise" }, "supportedPaperSizes"?: string[] }`
- `pricing_update`: `{ "type": "pricing_update", "bwPerPagePaise": number, "colorPerPagePaise": number, "shopName"?: string }`
- `payment_result`: `{ "type": "payment_result", "request_id": string, "job_id": string, "order_id"?: string, "key_id"?: string, "expires_at"?: number, "error"?: string }`
- `payment_captured`: `{ "type": "payment_captured", "job_id": string, "order_id": string, "payment_id": string, "expires_at": number }`
- `job_ack`: `{ "type": "job_ack", "job_id": string }`
- `job_status_update`: `{ "type": "job_status_update", "job_id": string, "status": "printing" | "printed" | "failed" | "cancelled" | "expired" | "pending_refund" | "refunded", "amount_paise"?: number, "refund_id"?: string, "error"?: string }`
- `ping`: `{ "type": "ping" }`

**Relay → Kiosk Messages:**
- `registered` / `auth_ok`: `{ "type": "registered" | "auth_ok", "machine_id": string, "auth_token": string, "pricing": { ... }, "supportedPaperSizes": [...] }`
- `pricing_ack`: `{ "type": "pricing_ack", "pricing": { ... } }`
- `create_order` / `verify_payment`: `{ "type": "create_order" | "verify_payment", "request_id": string, "job_id": string, ... }`
- `refund_ack`: `{ "type": "refund_ack", "job_id": string, "refund_id": string }`
- `job_dispatch`:
  ```json
  {
    "type": "job_dispatch",
    "job_id": "job_...",
    "otp": "482910",
    "amount_paise": 1200,
    "print_settings": { "copies": 2, "color": false },
    "files": [
      {
        "file_id": "file_...",
        "filename": "doc.pdf",
        "mime_type": "application/pdf",
        "size_bytes": 12345,
        "page_count": 3,
        "download_url": "https://relay.example.com/api/jobs/job_.../files/file_..."
      }
    ],
    "created_at": "2026-11-12T07:00:00.000Z"
  }
  ```
- `pong`: `{ "type": "pong" }`
- `error`: `{ "type": "error", "code"?: string, "message": string }`

---

## 3. Tauri v2 Rust Backend (`desktop-kiosk/src-tauri/`)

### Modules

- **`src/lib.rs`**: Initializes `tauri_plugin_updater`, `tauri_plugin_process`, and `tauri_plugin_dialog`. Sets up `SharedStorage` defaulting to `~/Documents/JetPrint KIOSK` (with auto-migration from legacy app data), background expired job cleanup task, manages `AppState`, spawns `ws_client::spawn_relay_loop`, and registers the Tauri commands.
- **`src/storage.rs`**: Dedicated kiosk storage and file lifecycle management:
  - Default directory `~/Documents/JetPrint KIOSK` (or OS Documents directory) housing `jetprint.db`, downloaded print files in `jobs/`, and rolling diagnostics in `logs/jetprint.log`.
  - Automatic migration from legacy system app data directories on upgrade.
  - Every five seconds, expire unstarted paid jobs at their individual deadlines. Legacy jobs retain the 48-hour cutoff.
  - Custom storage folder selection with live disk usage calculation.
- **`src/logger.rs`**: Rotating application file logger writing to `logs/jetprint.log` with support for frontend retrieval and clearing.
- **`src/db.rs`**: SQLite persistence (`rusqlite`, WAL mode).
  - **`app_config`** (singleton row `id = 1`): `machine_id`, `relay_url`, `auth_token`, `password_hash`, `recovery_phrase_hash`, `bw_price_paise` (default `200`), `color_price_paise` (default `1000`), `default_printer`, `kiosk_mode` (`'self_service'` | `'owner'`), `rush_mode` (`0` | `1`), `setup_complete` (`0` | `1`), `razorpay_key_id`, `razorpay_key_secret_enc`, `session_timeout_minutes` (default 60).
  - **`configured_printers`**: `name` (PK), `nickname`, `pool` (`bw` | `color` | `large_format` | `default`), `capabilities` (JSON), `is_enabled` (0/1), `priority` (integer).
  - **`print_jobs`**: `id` (PK), `otp` (indexed), `files_json`, `copies`, `color`, `status`, `created_at`, `printed_at`, payment and order IDs, amount in paise, session deadline, refund ID, error, idempotency key, retry schedule and acknowledgement state.
- **`src/payments.rs`** encrypts secrets using AES-256-GCM with a random salt and host-derived key. It verifies captured payments and runs the SQLite-backed refund queue. The public QR code is independent of the encryption key. Protect the kiosk OS account because it can unlock the secret for unattended operation.
- **`src/security.rs`**:
  - `generate_recovery_phrase()`: 12-word BIP39 mnemonic (`bip39` crate).
  - `normalize_phrase()` / `validate_phrase()`: Lowercases, trims whitespace, validates 12-word BIP39.
  - `hash_secret()` / `verify_secret()`: Argon2id PHC hashing/verification (`argon2` crate).
- **`src/macos_print.m`**: Native macOS PDFKit printing integration (`macos_print_pdf`):
  - Bridges Objective-C Cocoa APIs to Rust `extern "C"`.
  - Instantiates `PDFDocument` from file path and generates `NSPrintOperation`.
  - Applies duplex with PrintCore. Uses actual-size printing when the PDF and selected paper dimensions match. Offline eligible queues use CUPS submission.
- **`src/windows_pdf.ps1`**: Embedded in Windows builds and invoked with Windows PowerShell. Renders PDF pages with Windows Runtime and submits them through the selected driver with paper size, orientation, colour, copies, and sides.
- **`src/printer.rs`**:
  - `is_pdf_file()`: Inspects file extension, MIME type, `print_ready` setting, and `%PDF` magic bytes to route converted images and documents to native PDFKit or CUPS.
  - `build_file_print_properties()`: Assembles sanitized CUPS options (`fit-to-page`, `orientation-requested: 3`, `media-source: auto`) while preventing duplicate `landscape` tags for pre-composed print-ready documents.
  - `list_system_printers()`: Enumerates system printers via the `printers` crate, performs canonical name matching, resolves Bonjour ghost loopback aliases (`<PrinterName> @ <Host>`), and deduplicates network loopback entries.
  - `resolve_printer_with_alias_handling()`: Intelligent alias resolution matching requested printer names against canonical hardware queues or network aliases, for system queue lookup.
  - `route_file_to_printer()`: Capability-based routing matching paper, colour and sides with round-robin selection among compatible queues.
  - `print_job_files_pooled()`: Resolves all destinations before spooling. macOS and Linux check offline queues with `lpstat -p -a`; Windows uses spooler state flags. A missing or ineligible destination holds the job.
  - `print_test_page()`: Sends an aligned diagnostic test page to any selected printer.
- **`src/ws_client.rs`**:
  - `build_ws_url()`: Converts `http(s)://` to `ws(s)://.../ws`.
  - `spawn_relay_loop()`: Connects via `tokio-tungstenite`. Inspects `auth_token`: sends `Auth` if token exists, or `Register` with client-persisted `machine_id` (`preferredMachineId`) if token is absent.
  - **Clearing Stale Auth Errors**: Clears previously captured connection error states on every reconnect attempt (`guard.2 = None`).
  - **Download Retry Backoff (`download_and_save_job`)**: Downloads each file via `reqwest` with Bearer auth, using up to 3 attempts with progressive linear backoff (500ms * attempt delay).
  - **Job Acknowledgement**: Sends `job_ack` over WebSocket upon successful local persistence, emits `job-received` to the UI, and updates `relay-status`.
  - **Active Jobs Background Sync (`sync_active_jobs`)**: Spawns automatically upon authentication to reconcile and download unprinted orders from `GET /api/machines/:machineId/active-jobs`.
- **`src/commands.rs`**: Implements all Tauri IPC invocations:
  - `verify_otp_and_print`: Validates OTP against local SQLite; if not found locally, falls back to querying Cloud Relay (`GET /api/jobs/by-otp/:otp`), downloads files with retry backoff, saves the job, returns `job_ack`, and proceeds with printing.
  - `sync_active_jobs`: Reconciles active unprinted jobs from Cloud Relay into local SQLite.

### Tauri Commands (`src/commands.rs`) & Events

| Command | Category | Arguments | Return Type | Description |
|---|---|---|---|---|
| `get_kiosk_state` | State | — | `KioskState` | Returns active kiosk settings, connection status, and storage path. |
| `complete_first_run` | Setup | `password: string` | `CompleteFirstRunResult` | Hashes owner password, creates BIP39 phrase, and finalizes setup. |
| `verify_owner_password` | Auth | `password: string` | `boolean` | Verifies Argon2id password hash for Owner Settings. |
| `reset_password_with_phrase` | Auth | `phrase: string, newPassword: string` | `void` | Validates BIP39 recovery phrase and updates owner password. |
| `update_settings` | Settings | `settings: UpdateSettingsInput` | `KioskState` | Updates printer, pricing, kiosk mode, and reconnects relay. |
| `reset_machine_identity` | Settings | — | `KioskState` | Clears auth token while preserving machine identity for relay re-registration. |
| `keep_existing_data` | Storage | — | `KioskState` | Dismisses existing data prompt and continues with saved DB. |
| `reset_installation_data` | Storage | — | `KioskState` | Deletes local database, clears credentials, and re-triggers setup. |
| `pick_storage_folder` | Storage | — | `string \| null` | Native OS folder picker to choose custom storage directory. |
| `set_storage_path` | Storage | `path: string` | `KioskState` | Moves database, jobs, and logs to selected storage folder. |
| `get_logs` | Logs | `lines?: number` | `string[]` | Reads recent entries from `logs/jetprint.log`. |
| `clear_logs` | Logs | — | `void` | Clears diagnostic log file contents. |
| `open_logs_window` | Logs | — | `void` | Opens or focuses the live Logs window. Runs asynchronously to avoid a WebView2 deadlock on Windows. |
| `list_printers` | Printer | — | `PrinterInfo[]` | Enumerates available OS printers (CUPS / spooler). |
| `get_configured_printers` | Printer | — | `ConfiguredPrinter[]` | Loads configured printers, pool assignments, and capability tags. |
| `save_configured_printers` | Printer | `printers: ConfiguredPrinter[]` | `void` | Persists printer pool configurations, nicknames, and active flags. |
| `test_print` | Printer | `printerName: string` | `void` | Async command (`spawn_blocking`, 30s timeout) to print an alignment test page on target printer. |
| `verify_otp_and_print` | Print | `otp: string` | `PrintResult` | Async command validating OTP (local DB + on-demand Cloud Relay fallback with download retry backoff) and dispatching job files. |
| `print_job_direct` | Print | `jobId: string, printerOverrides?: Record<string, string>` | `PrintResult` | Async direct print (`spawn_blocking`, 30s timeout) without OTP (used in Owner Queue & Rush Hour). |
| `sync_active_jobs` | Sync | — | `number` | Synchronizes active unprinted jobs from Cloud Relay (`GET /api/machines/:machineId/active-jobs`) into local SQLite. |
| `list_jobs` | Print | `limit?: number, date?: string` | `PrintJob[]` | Queries job history from local SQLite database. |
| `cancel_job` | Print | `jobId: string` | `PrintJob` | Cancels a pending or failed job and queues a refund if paid. |
| `test_razorpay_keys` | Settings | `keyId`, `keySecret` | `void` | Validates keys with a read-only request. |
| `connect_relay` | Relay | `relayUrl?: string` | `KioskState` | Updates relay address and forces WebSocket reconnection. |
| `is_fullscreen` | Window | — | `boolean` | Queries current window fullscreen state. |
| `toggle_fullscreen` | Window | — | `boolean` | Toggles between windowed and fullscreen display. |
| `set_fullscreen` | Window | `fullscreen: boolean` | `void` | Sets fullscreen mode explicitly. |
| `check_for_updates` | Updater | — | `UpdateCheckResult` | Resilient dual-path update check (GitHub API + Fastly CDN fallback). |
| `install_update` | Updater | — | `void` | Downloads, Minisign-verifies, installs update, and restarts kiosk. |

**Emitted Events:**
- `job-received` (`PrintJob` payload) — fired when a paid job is downloaded and saved to SQLite.
- `relay-status` (`RelayStatusEvent`: `{ connected, machineId, message }`) — fired on WebSocket connect/disconnect/error.

---

## 4. React / TypeScript Frontend (`desktop-kiosk/src/`)

- **`src/api/tauri.ts`**: Typed wrappers around all Tauri commands (including printer pooling, direct print, and `syncActiveJobs`), event listeners (`listenKioskEvents`), window controls (`toggleFullscreen`, `setFullscreen`), and update helpers (`checkForAppUpdate`, `installUpdateAndRelaunch`).
- **`src/types.ts`**: TypeScript interfaces matching `src-tauri/src/models.rs` (`camelCase`), including `ConfiguredPrinter`, `PrinterPoolType`, and `PrinterPoolConfig`.
- **`src/App.tsx`**: Loads `KioskState`, runs silent background update check on mount, listens for `job-received` and `relay-status`, handles `Ctrl+Shift+S` / `Cmd+Shift+S` and 5-tap corner trigger, handles `F11` (toggle fullscreen) and `Escape` (exit fullscreen), triggers `syncActiveJobs()` on reconnect or state refresh when in Owner Mode, and coordinates the **Rush Hour Auto-Print Engine**:
  - `printQueueRef`: Sequential First-In, First-Out (FIFO) queue for auto-print jobs.
  - `isProcessingQueueRef`: Concurrency lock ensuring single-threaded spooler dispatch to prevent driver collisions.
  - `enqueueJobForPrint()`: Enqueues incoming paid jobs and triggers sequential execution.
  - **Pending Job Recovery Sweep**: Sweeps SQLite on Rush Hour toggle and initial state load for `pending` jobs, recovering unprinted jobs after offline or idle periods.
  - Renders:
  - `QrPanel.tsx`: QR code for `<relayUrl>/upload?machine_id=<machineId>` and pricing.
  - `OtpKeypad.tsx`: 6-digit touch/keyboard keypad (Self-Service mode) with on-demand cloud relay lookup fallback.
  - `OwnerModeQueue.tsx`: High-throughput queue with 4 workflow tabs (`Action Needed`, `Completed`, `Printed`, `All Jobs`), real-time search filtering (`Quick search OTP or file...`), 10px touch-friendly scrollbar, fluid responsive grid, 10s auto-dismissing banner notice, per-file printer overrides (`printerOverrides`), Refresh button with spin indicator that triggers `syncActiveJobs()`, and removed reprint button for purged documents.
  - `FirstRunWizard.tsx`: First-run password creation & BIP39 phrase confirmation.
  - `OwnerUnlockModal.tsx`: Keypad PIN/Password authentication dialog before entering settings.
  - `DedicatedSettingsPage.tsx`: Full-page settings workspace with Master-Detail printer & pool assignments, interactive pool filter tabs, per-page pricing, mode selection, relay status, and system controls.
  - `LogsWindow.tsx`: Dedicated live logs inspector.

---

## 5. GitHub Actions Release Pipeline & Auto-Updater

- **Config ([`desktop-kiosk/src-tauri/tauri.conf.json`](desktop-kiosk/src-tauri/tauri.conf.json))**:
  - `app.windows`: Windowed by default (`fullscreen: false`, `center: true`, `resizable: true`).
  - `bundle.createUpdaterArtifacts: true`
  - `plugins.updater.endpoints`: `https://github.com/dharantej1/JetPrint/releases/latest/download/latest.json`
  - `plugins.updater.pubkey`: Cryptographic Minisign public key (see [`UPDATER_SETUP.md`](desktop-kiosk/src-tauri/UPDATER_SETUP.md)).
- **Workflow ([`.github/workflows/release.yml`](.github/workflows/release.yml))**:
  - Triggers only on `v*` tags.
  - Matrix builds across 5 runner targets:
    - `macos-latest` (`aarch64-apple-darwin` — Apple Silicon M1–M4)
    - `macos-latest` (`x86_64-apple-darwin` — Intel Mac)
    - `ubuntu-22.04` (x86_64 Linux `.deb` and `.AppImage`)
    - `ubuntu-22.04-arm` (native ARM64 Linux `.deb` and `.AppImage` for Raspberry Pi 4/5 & ARM64 SBCs)
    - `windows-latest` (x86_64 NSIS `.exe` and `.msi`)
  - Linux dependency installation: Installs `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `libcups2-dev` on all Linux runners (`runner.os == 'Linux'`).
  - Multi-Platform Matrix Updater Consolidation (`consolidate-updater` job):
    - Solves the GitHub Actions matrix upload race condition where parallel builder jobs overwrite each other's updater manifest.
    - Runs `.github/scripts/consolidate-latest-json.js` after all builder jobs complete.
    - Inspects release assets and generates a single unified `latest.json` manifest mapping **15 platform targets**:
      - `darwin-aarch64`, `darwin-aarch64-app`
      - `darwin-x86_64`, `darwin-x86_64-app`
      - `windows-x86_64`, `windows-x86_64-nsis`
      - `windows-x86_64-msi`
      - `linux-x86_64`, `linux-x86_64-appimage`
      - `linux-x86_64-deb`
      - `linux-x86_64-rpm`
      - `linux-aarch64`, `linux-aarch64-appimage` (Raspberry Pi ARM64)
      - `linux-aarch64-deb` (Raspberry Pi ARM64)
      - `linux-aarch64-rpm` (Raspberry Pi ARM64)
  - Resilient In-App Update Engine:
    - `check_for_updates`: Uses dual-path resolution: attempts manifest check with a 2.5-second connect timeout and no-proxy configuration, falling back immediately to the direct GitHub Releases API (`api.github.com/repos/.../releases/latest`) to bypass CDN cold-start latencies.
    - `install_update`: Downloads target binary, verifies Minisign signature, installs package, and cleanly relaunches JetPrint via `app.restart()`.

### Automated Version Bump & Release

**Tag-Only Release Flow** — create and push a semver tag:
```bash
git tag vX.Y.Z
git push origin main && git push origin vX.Y.Z
```
The `Sync version from git tag` step strips the leading `v`, validates `X.Y.Z`, and stamps it into `tauri.conf.json`, `package.json`, and `Cargo.toml`. `tauri-action` builds the platform installers, and `consolidate-updater` publishes the unified `latest.json`.

---

## 6. Production Deployment & Shop Onboarding

### Hosting `cloud-relay/`

`cloud-relay/` **must** be deployed on a **persistent Node.js host with WebSocket support** — such as **Render**, **Railway**, **Fly.io**, or a **VPS** (DigitalOcean, AWS EC2, Hetzner).

> **Why not Vercel / serverless?** Stateless platforms cannot maintain persistent WebSocket connections (`/ws`) or store temporary files (`UPLOAD_DIR`) across requests.

#### Recommended Deployment Settings

| Setting | Value |
|---|---|
| **Root Directory** | `cloud-relay` |
| **Build Command** | `npm install && npm run build` |
| **Start Command** | `npm start` |
| **Required Env Vars** | `PUBLIC_URL=https://<your-relay-domain>`, `DEV_MODE=false` |

### Delivering & Onboarding a Shop Owner

1. **Generate Updater Signing Keypair**: `npx tauri signer generate -w ~/.tauri/jetprint.key` and place the public key in `tauri.conf.json` (`plugins.updater.pubkey`).
2. **Configure GitHub Secrets**: Add `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` in **Settings → Secrets and variables → Actions**.
3. **Build Release Installers**: Push a version tag (`git tag v0.1.0 && git push origin v0.1.0`) to trigger the workflow and publish installers + `updater.json`.
4. **Onboard the Shop**: Share the OS-specific installer and [`OWNER_SETUP_GUIDE.md`](OWNER_SETUP_GUIDE.md) with the shop's public `https://` Cloud Relay URL.

---

## 7. Local Development & Testing Commands

```bash
# Cloud Relay: typecheck, test, run
cd cloud-relay
npx tsc --noEmit
npm test
npm run dev

# Desktop Kiosk Frontend: typecheck & build
cd desktop-kiosk
npx tsc --noEmit
npm run build

# Desktop Kiosk Rust Backend: check & test
cd desktop-kiosk/src-tauri
cargo check
cargo test

# Full Desktop App (dev mode)
cd desktop-kiosk
npx tauri dev
```

### Verification scope

Automated tests cover PDF grids and pricing, image fill options, composed PDF dimensions, capability validation, and offline queue eligibility. The browser checkout was exercised at phone and desktop widths with one order containing a standalone image grid, a duplex collage, and an ID card copy. Dev payment verified dispatch and OTP display. Physical print output and live Windows and Linux spooler behaviour still need hardware verification.
