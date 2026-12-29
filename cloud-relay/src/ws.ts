import { readProfiles } from './capabilities.js';
import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { RelayConfig } from './config.js';
import type { RelayStore } from './store.js';
import type {
  KioskToRelayMessage,
  PaymentRequest,
  PaymentResult,
  PrintJobRecord,
  RelayToKioskMessage,
} from './types.js';

interface ExtendedWebSocket extends WebSocket {
  isAlive: boolean;
  paymentsReady?: boolean;
  machineId?: string;
}

export class KioskWsHub {
  private wss: WebSocketServer;
  private sockets = new Map<string, ExtendedWebSocket>();
  private requests = new Map<string, {
    ws: ExtendedWebSocket;
    jobId: string;
    finish: (result?: PaymentResult) => void;
  }>();
  private heartbeatTimer: NodeJS.Timeout;

  constructor(
    httpServer: HttpServer,
    private readonly store: RelayStore,
    private readonly config: RelayConfig
  ) {
    this.wss = new WebSocketServer({ server: httpServer, path: '/ws' });

    this.wss.on('connection', (ws: WebSocket) => {
      const extWs = ws as ExtendedWebSocket;
      extWs.isAlive = true;

      extWs.on('pong', () => {
        extWs.isAlive = true;
        if (extWs.machineId) {
          this.store.touchKiosk(extWs.machineId);
        }
      });

      extWs.on('message', (raw) => {
        void this.handleMessage(extWs, raw.toString('utf8')).catch(console.error);
      });

      extWs.on('close', () => {
        for (const pending of this.requests.values()) {
          if (pending.ws === extWs) pending.finish();
        }
        if (extWs.machineId && this.sockets.get(extWs.machineId) === extWs) {
          this.sockets.delete(extWs.machineId);
          this.store.setKioskOffline(extWs.machineId);
        }
      });
    });

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.wss.clients) {
        const ext = client as ExtendedWebSocket;
        if (!ext.isAlive) {
          ext.terminate();
          continue;
        }
        ext.isAlive = false;
        ext.ping();
      }
    }, 30_000);
    this.heartbeatTimer.unref();
  }

  paymentsReady(machineId: string): boolean {
    const ws = this.sockets.get(machineId);
    return ws?.readyState === WebSocket.OPEN && ws.paymentsReady === true;
  }

  paymentRequest(machineId: string, request: PaymentRequest): Promise<PaymentResult> {
    const ws = this.sockets.get(machineId);
    if (!ws || !this.paymentsReady(machineId)) {
      return Promise.reject(new Error('Kiosk is offline or payments are unavailable.'));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (result?: PaymentResult) => {
        clearTimeout(timer);
        this.requests.delete(id);
        if (result) resolve(result);
        else reject(new Error('Kiosk payment request timed out or disconnected.'));
      };
      const timer = setTimeout(finish, 12_000);
      this.requests.set(id, { ws, jobId: request.job_id, finish });
      this.send(ws, { ...request, request_id: id });
    });
  }

  private send(ws: WebSocket, msg: RelayToKioskMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private attachSocket(machineId: string, ws: ExtendedWebSocket): void {
    const prev = this.sockets.get(machineId);
    if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {
      prev.close(4000, 'Replaced by new connection');
    }
    ws.machineId = machineId;
    this.sockets.set(machineId, ws);
  }

  private flushPendingJobs(machineId: string): void {
    const pending = this.store.popPendingJobs(machineId);
    for (const job of pending) {
      this.dispatchJob(job);
    }
  }

  private async handleMessage(ws: ExtendedWebSocket, rawText: string): Promise<void> {
    let msg: KioskToRelayMessage;
    try {
      msg = JSON.parse(rawText) as KioskToRelayMessage;
    } catch {
      this.send(ws, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'Message must be valid JSON',
      });
      return;
    }

    if (!msg || typeof msg !== 'object' || !('type' in msg)) {
      this.send(ws, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: 'Missing message type',
      });
      return;
    }

    if ((msg.type === 'auth' && (typeof msg.machine_id !== 'string' ||
          typeof msg.auth_token !== 'string' || !msg.auth_token.trim())) ||
        (msg.type === 'register' && msg.machine_id !== undefined && typeof msg.machine_id !== 'string')) {
      this.send(ws, { type: 'error', code: 'AUTH_FAILED', message: 'Invalid kiosk identity or token' });
      return;
    }

    if (ws.machineId && (this.sockets.get(ws.machineId) !== ws ||
        msg.type === 'auth' || msg.type === 'register')) return;

    switch (msg.type) {
      case 'payment_result': {
        const pending = this.requests.get(msg.request_id);
        if (pending?.ws === ws && pending.jobId === msg.job_id) pending.finish(msg);
        break;
      }
      case 'payment_captured': {
        const job = this.store.getJob(msg.job_id);
        if (!ws.machineId || !job || job.machineId !== ws.machineId ||
            job.orderId !== msg.order_id || !msg.payment_id ||
            !Number.isSafeInteger(msg.expires_at) || this.config.devMode) return;
        const result = this.store.markJobPaidAndGenerateOtp(job.jobId, msg.payment_id, undefined, msg.expires_at);
        if (result && !job.acknowledged && ['paid', 'dispatched'].includes(job.status)) {
          this.dispatchJob(job);
        }
        break;
      }
      case 'register': {
        const requestedId = msg.machine_id?.trim();
        const activeSocket = requestedId ? this.sockets.get(requestedId) : undefined;
        if (requestedId && this.store.getKiosk(requestedId) && activeSocket?.readyState === WebSocket.OPEN) {
          this.send(ws, { type: 'error', code: 'AUTH_FAILED', message: 'Use the saved kiosk token' });
          return;
        }
        ws.paymentsReady = msg.payments_ready === true;
        const supported = (msg as any).supportedPaperSizes ?? (msg as any).supported_paper_sizes;
        const supportsColor = (msg as any).supportsColor ?? (msg as any).supports_color;
        const kiosk = this.store.registerKiosk(msg.machine_id, msg.pricing, supported, supportsColor);
        kiosk.printerProfiles = readProfiles(msg.printerProfiles);
        this.attachSocket(kiosk.machineId, ws);
        this.send(ws, {
          type: 'registered',
          machine_id: kiosk.machineId,
          auth_token: kiosk.authToken,
          pricing: kiosk.pricing,
          supportedPaperSizes: kiosk.supportedPaperSizes,
          supported_paper_sizes: kiosk.supportedPaperSizes,
          supportsColor: kiosk.supportsColor ?? true,
          supports_color: kiosk.supportsColor ?? true,
        });
        this.flushPendingJobs(kiosk.machineId);
        break;
      }

      case 'auth': {
        const supported = (msg as any).supportedPaperSizes ?? (msg as any).supported_paper_sizes;
        const supportsColor = (msg as any).supportsColor ?? (msg as any).supports_color;
        const result = this.store.authenticateKiosk(
          msg.machine_id,
          msg.auth_token,
          msg.pricing,
          supported,
          supportsColor
        );
        if (!result.ok) {
          this.send(ws, {
            type: 'error',
            code: 'AUTH_FAILED',
            message: result.reason,
          });
          return;
        }
        ws.paymentsReady = msg.payments_ready === true;
        result.kiosk.printerProfiles = readProfiles(msg.printerProfiles);
        this.attachSocket(result.kiosk.machineId, ws);
        this.send(ws, {
          type: 'auth_ok',
          machine_id: result.kiosk.machineId,
          auth_token: result.kiosk.authToken,
          pricing: result.kiosk.pricing,
          supportedPaperSizes: result.kiosk.supportedPaperSizes,
          supported_paper_sizes: result.kiosk.supportedPaperSizes,
          supportsColor: result.kiosk.supportsColor ?? true,
          supports_color: result.kiosk.supportsColor ?? true,
        });
        this.flushPendingJobs(result.kiosk.machineId);
        break;
      }

      case 'pricing_update': {
        if (!ws.machineId) {
          this.send(ws, {
            type: 'error',
            code: 'UNAUTHENTICATED',
            message: 'Authenticate or register before updating pricing',
          });
          return;
        }
        const supported = (msg as any).supportedPaperSizes ?? (msg as any).supported_paper_sizes;
        const supportsColor = (msg as any).supportsColor ?? (msg as any).supports_color;
        const updated = this.store.updatePricing(
          ws.machineId,
          {
            bwPerPagePaise: msg.bwPerPagePaise,
            colorPerPagePaise: msg.colorPerPagePaise,
            shopName: msg.shopName,
          },
          supported,
          supportsColor
        );
        if (updated) {
          this.send(ws, {
            type: 'pricing_ack',
            pricing: updated.pricing,
            supportedPaperSizes: updated.supportedPaperSizes,
            supported_paper_sizes: updated.supportedPaperSizes,
            supportsColor: updated.supportsColor ?? true,
            supports_color: updated.supportsColor ?? true,
          });
        }
        break;
      }

      case 'paper_sizes_update':
      case 'config_update': {
        if (!ws.machineId) {
          this.send(ws, {
            type: 'error',
            code: 'UNAUTHENTICATED',
            message: 'Authenticate or register before updating config',
          });
          return;
        }
        const kiosk = this.store.getKiosk(ws.machineId);
        if (this.sockets.get(ws.machineId) !== ws) return;
        if (kiosk && msg.printerProfiles !== undefined) kiosk.printerProfiles = readProfiles(msg.printerProfiles);
        const supported = (msg as any).supportedPaperSizes ?? (msg as any).supported_paper_sizes;
        if (Array.isArray(supported)) {
          this.store.updateSupportedPaperSizes(ws.machineId, supported);
        }
        const supportsColor = (msg as any).supportsColor ?? (msg as any).supports_color;
        if (typeof supportsColor === 'boolean') {
          this.store.updateSupportsColor(ws.machineId, supportsColor);
        }
        break;
      }

      case 'simplex_confirmed': {
        const job = this.store.getJob(msg.job_id);
        if (ws.machineId && this.sockets.get(ws.machineId) === ws && job?.machineId === ws.machineId &&
            ['held', 'dispatched', 'paid'].includes(job.status)) {
          for (const file of job.files) file.settings.duplex = '1-sided';
        }
        break;
      }

      case 'job_ack': {
        const job = this.store.getJob(msg.job_id);
        if (!ws.machineId || this.sockets.get(ws.machineId) !== ws || job?.machineId !== ws.machineId) {
          this.send(ws, { type: 'error', code: 'JOB_NOT_FOUND', message: 'Job not found for this connection' });
          return;
        }
        this.store.touchKiosk(ws.machineId);
        this.store.acknowledgeJob(job.jobId);
        break;
      }

      case 'job_status_update': {
        if (!ws.machineId) {
          this.send(ws, {
            type: 'error',
            code: 'UNAUTHENTICATED',
            message: 'Authenticate or register before updating job status',
          });
          return;
        }
        this.store.touchKiosk(ws.machineId);
        if (typeof msg.job_id !== 'string') return;
        const refund = msg.status === 'refunded' || msg.status === 'pending_refund';
        if (msg.status === 'refunded' && (typeof msg.refund_id !== 'string' || !msg.refund_id)) return;
        const job = this.store.getJob(msg.job_id) ?? (refund && msg.amount_paise
          ? this.store.recoverRefund(ws.machineId, msg.job_id, msg.amount_paise) : undefined);
        if (!job || job.machineId !== ws.machineId) {
          this.send(ws, {
            type: 'error',
            code: 'JOB_NOT_FOUND',
            message: 'Job not found for this machine',
          });
          return;
        }
        if (['held', 'printing', 'printed', 'failed', 'cancelled', 'expired', 'pending_refund', 'refunded'].includes(msg.status)) {
          if (refund && msg.amount_paise !== undefined && msg.amount_paise !== job.amountPaise) return;
          this.store.acknowledgeJob(msg.job_id);
          await this.store.updateJobStatus(msg.job_id, msg.status, msg.error, msg.refund_id);
          if (msg.status === 'refunded' && msg.refund_id && job.refundId === msg.refund_id) {
            const ack = { type: 'refund_ack' as const, job_id: msg.job_id, refund_id: msg.refund_id };
            await this.store.receipts.save(job);
            this.send(ws, ack);
          }
        }
        break;
      }

      case 'ping': {
        if (ws.machineId) {
          this.store.touchKiosk(ws.machineId);
        }
        this.send(ws, { type: 'pong' });
        break;
      }

      default: {
        this.send(ws, {
          type: 'error',
          code: 'UNKNOWN_TYPE',
          message: 'Unsupported message type',
        });
      }
    }
  }

  dispatchJob(job: PrintJobRecord, baseUrlOverride?: string): boolean {
    const ws = this.sockets.get(job.machineId);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.store.queuePendingJob(job.machineId, job.jobId);
      return false;
    }

    if (!job.otp || (job.expiresAt && job.expiresAt <= Date.now())) {
      return false;
    }

    const base = (baseUrlOverride || this.config.publicUrl || '').replace(/\/+$/, '');
    const payload: RelayToKioskMessage = {
      type: 'job_dispatch',
      job_id: job.jobId,
      otp: job.otp,
      amount_paise: job.amountPaise,
      print_settings: job.printSettings,
      files: job.files.map((f) => ({
        file_id: f.fileId,
        filename: f.originalName,
        mime_type: f.mimeType,
        size_bytes: f.sizeBytes,
        page_count: f.pageCount,
        settings: f.settings,
        download_url: base ? `${base}${f.downloadPath}` : f.downloadPath,
      })),
      created_at: new Date(job.createdAt).toISOString(),
    };

    this.send(ws, payload);
    this.store.markJobDispatched(job.jobId);
    return true;
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }
}
