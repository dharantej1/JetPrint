export interface PricingConfig {
  /** Price per B&W page in paise (1 INR = 100 paise) */
  bwPerPagePaise: number;
  /** Price per Color page in paise (1 INR = 100 paise) */
  colorPerPagePaise: number;
  /** Optional shop display name */
  shopName?: string;
}

export interface PrinterProfile { sizes: string[]; bw: boolean; color: boolean; duplex: boolean }

export interface KioskRecord {
  printerProfiles?: PrinterProfile[];
  machineId: string;
  authToken: string;
  pricing: PricingConfig;
  online: boolean;
  lastSeenAt: number;
  createdAt: number;
  supportedPaperSizes?: string[];
  supportsColor?: boolean;
}

export type KioskStateRecord = KioskRecord;
export type Kiosk = KioskRecord;
export type RegisteredKiosk = KioskRecord;

export interface KioskInfo {
  machine_id: string;
  online: boolean;
  pricing: PricingConfig;
  dev_mode: boolean;
  supportedPaperSizes?: string[];
  supported_paper_sizes?: string[];
  supportsColor?: boolean;
  supports_color?: boolean;
}

export interface PrintSettings {
  copies: number;
  color: boolean;
}

export type DuplexMode = '1-sided' | '2-sided';
export type OrientationMode = 'portrait' | 'landscape';
export type PagesPerSheet = 1 | 2 | 3 | 4 | 6 | 8 | 9 | 12;

export interface FilePrintSettings {
  copies: number;
  color: boolean;
  duplex: DuplexMode;
  orientation: OrientationMode;
  pagesPerSheet: PagesPerSheet;
  pageRange: string;
  paperSize?: string;
  printReady?: boolean;
  photoLayout?: boolean;
  imageGridFill?: 'blank' | 'repeat';
}

export interface JobFileRecord {
  fileId: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number;
  selectedPages: number;
  billableSheets: number;
  amountPaise: number;
  settings: FilePrintSettings;
  storagePath: string;
  downloadPath: string;
}

export type JobStatus =
  | 'pending_payment'
  | 'paid'
  | 'dispatched'
  | 'held'
  | 'printing'
  | 'printed'
  | 'failed'
  | 'cancelled'
  | 'expired'
  | 'pending_refund'
  | 'refunded';

export interface PrintJobRecord {
  jobId: string;
  machineId: string;
  orderId: string;
  paymentId?: string;
  status: JobStatus;
  statusError?: string;
  otp?: string;
  printSettings: PrintSettings;
  totalPages: number;
  amountPaise: number;
  pricingSnapshot: PricingConfig;
  files: JobFileRecord[];
  createdAt: number;
  paidAt?: number;
  expiresAt?: number;
  retainUntil?: number;
  refundId?: string;
  dispatchedAt?: number;
  acknowledged?: boolean;
  acknowledgedAt?: number;
}

// ============================================================================
// WebSocket Protocol Messages (Kiosk <-> Cloud Relay)
// ============================================================================

export type PaymentRequest =
  | { type: 'create_order'; job_id: string; amount_paise: number; receipt: string;
      notes: { job_id: string; machine_id: string }; checkout_expires_at: number }
  | { type: 'verify_payment'; job_id: string; razorpay_order_id: string;
      razorpay_payment_id: string; razorpay_signature: string };

export interface PaymentResult {
  type: 'payment_result';
  request_id: string;
  job_id: string;
  error?: string;
  order_id?: string;
  key_id?: string;
  expires_at?: number;
}

/** Kiosk -> Relay: Register a new kiosk (or authenticate an existing one) */
export type KioskToRelayMessage =
  | PaymentResult
  | { type: 'simplex_confirmed'; job_id: string }
  | { type: 'payment_captured'; job_id: string; order_id: string; payment_id: string; expires_at: number }
  | {
      type: 'register';
      printerProfiles?: PrinterProfile[];
      payments_ready?: boolean;
      machine_id?: string;
      pricing?: Partial<PricingConfig>;
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'auth';
      printerProfiles?: PrinterProfile[];
      payments_ready?: boolean;
      machine_id: string;
      auth_token?: string;
      pricing?: Partial<PricingConfig>;
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'pricing_update';
      bwPerPagePaise: number;
      colorPerPagePaise: number;
      shopName?: string;
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'paper_sizes_update' | 'config_update';
      printerProfiles?: PrinterProfile[];
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'job_ack';
      job_id: string;
    }
  | {
      type: 'job_status_update';
      job_id: string;
      status: Exclude<JobStatus, 'pending_payment' | 'paid' | 'dispatched'>;
      refund_id?: string;
      amount_paise?: number;
      error?: string;
    }
  | {
      type: 'ping';
    };

/** Relay -> Kiosk: Responses and dispatched print jobs */
export type RelayToKioskMessage =
  | (PaymentRequest & { request_id: string })
  | { type: 'refund_ack'; job_id: string; refund_id: string }
  | {
      type: 'registered';
      machine_id: string;
      auth_token: string;
      pricing: PricingConfig;
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'auth_ok';
      machine_id: string;
      auth_token: string;
      pricing: PricingConfig;
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'pricing_ack';
      pricing: PricingConfig;
      supportedPaperSizes?: string[];
      supported_paper_sizes?: string[];
      supportsColor?: boolean;
      supports_color?: boolean;
    }
  | {
      type: 'job_dispatch';
      job_id: string;
      otp: string;
      amount_paise: number;
      print_settings: PrintSettings;
      files: Array<{
        file_id: string;
        filename: string;
        mime_type: string;
        size_bytes: number;
        page_count: number;
        settings: FilePrintSettings;
        download_url: string;
      }>;
      created_at: string;
    }
  | {
      type: 'pong';
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };
