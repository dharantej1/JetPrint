import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RefundReceipts, validReceipt } from './receipts.js';
import type { RelayConfig } from './config.js';
import type {
  JobStatus,
  KioskRecord,
  PricingConfig,
  PrintJobRecord,
} from './types.js';

export class RelayStore {
  private kiosks = new Map<string, KioskRecord>();
  private jobs = new Map<string, PrintJobRecord>();
  private orderToJob = new Map<string, string>();
  private otpToJob = new Map<string, string>();
  private pendingDispatch = new Map<string, string[]>();
  private cleanupTimer?: NodeJS.Timeout;

  readonly receipts: RefundReceipts;
  private pendingDeletes = new Set<string>();

  constructor(private readonly config: RelayConfig) {
    this.receipts = new RefundReceipts(config.uploadDir);
  }

  private receiptJob(jobId: string, machineId: string, amountPaise: number): PrintJobRecord {
    return { jobId, machineId, amountPaise, status: 'expired', files: [], orderId: '',
      createdAt: Date.now(), totalPages: 0, pricingSnapshot: this.defaultPricing(),
      printSettings: { copies: 0, color: false } };
  }

  async loadReceipts(): Promise<void> {
    for (const receipt of await this.receipts.load()) {
      this.jobs.set(receipt.jobId, {
        ...this.receiptJob(receipt.jobId, receipt.machineId, receipt.amountPaise),
        ...receipt, status: 'refunded',
      });
    }
  }

  recoverRefund(machineId: string, jobId: string, amount: number): PrintJobRecord | undefined {
    const kiosk = this.kiosks.get(machineId);
    if (!kiosk || !validReceipt(kiosk, jobId, amount)) return undefined;
    const job = this.receiptJob(jobId, machineId, amount);
    this.jobs.set(jobId, job);
    return job;
  }

  startCleanupLoop(): void {
    if (this.cleanupTimer) return;
    const intervalMs = Math.min(this.config.fileTtlMs, 5_000);
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpiredJobs().catch(console.error);
    }, intervalMs);
    this.cleanupTimer.unref();
  }

  stopCleanupLoop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private mergePricing(
    base: PricingConfig,
    patch?: Partial<PricingConfig>
  ): PricingConfig {
    return {
      bwPerPagePaise:
        typeof patch?.bwPerPagePaise === 'number' && patch.bwPerPagePaise > 0
          ? Math.round(patch.bwPerPagePaise)
          : base.bwPerPagePaise,
      colorPerPagePaise:
        typeof patch?.colorPerPagePaise === 'number' && patch.colorPerPagePaise > 0
          ? Math.round(patch.colorPerPagePaise)
          : base.colorPerPagePaise,
      shopName: patch?.shopName !== undefined ? patch.shopName : base.shopName,
    };
  }

  private normalizePaperSizes(sizes?: string[]): string[] {
    if (!sizes || !Array.isArray(sizes) || sizes.length === 0) {
      return ['A4'];
    }
    const clean = sizes
      .map((s) => (typeof s === 'string' ? s.trim() : ''))
      .filter((s) => s.length > 0);
    return clean.length > 0 ? clean : ['A4'];
  }

  defaultPricing(): PricingConfig {
    return {
      bwPerPagePaise: this.config.defaultBwPricePaise,
      colorPerPagePaise: this.config.defaultColorPricePaise,
    };
  }

  registerKiosk(
    preferredMachineId?: string,
    pricingPatch?: Partial<PricingConfig> & { supportsColor?: boolean; supports_color?: boolean },
    supportedPaperSizes?: string[],
    supportsColor?: boolean
  ): KioskRecord {
    const cleanPreferred = preferredMachineId?.trim();
    let machineId: string;
    if (cleanPreferred) {
      machineId = cleanPreferred;
    } else {
      machineId = `jp-${crypto.randomBytes(6).toString('hex')}`;
      while (this.kiosks.has(machineId)) {
        machineId = `jp-${crypto.randomBytes(6).toString('hex')}`;
      }
    }

    const now = Date.now();
    const existing = this.kiosks.get(machineId);
    const paperSizes = supportedPaperSizes
      ? this.normalizePaperSizes(supportedPaperSizes)
      : existing?.supportedPaperSizes ?? ['A4'];

    const patchColor = (pricingPatch as any)?.supportsColor ?? (pricingPatch as any)?.supports_color;
    const resolvedSupportsColor =
      supportsColor !== undefined
        ? supportsColor
        : patchColor !== undefined
        ? patchColor
        : existing?.supportsColor !== undefined
        ? existing.supportsColor
        : true;

    const record: KioskRecord = {
      machineId,
      authToken: `tok_${crypto.randomBytes(24).toString('hex')}`,
      pricing: this.mergePricing(existing?.pricing ?? this.defaultPricing(), pricingPatch),
      online: true,
      lastSeenAt: now,
      createdAt: existing?.createdAt ?? now,
      supportedPaperSizes: paperSizes,
      supportsColor: resolvedSupportsColor,
    };
    this.kiosks.set(machineId, record);
    return record;
  }

  authenticateKiosk(
    machineId: string,
    authToken?: string,
    pricingPatch?: Partial<PricingConfig> & { supportsColor?: boolean; supports_color?: boolean },
    supportedPaperSizes?: string[],
    supportsColor?: boolean
  ):
    | { ok: true; kiosk: KioskRecord; newlyRegistered: boolean }
    | { ok: false; reason: string } {
    const cleanId = machineId.trim();
    if (!cleanId) {
      return { ok: false, reason: 'machine_id is required' };
    }

    const patchColor = (pricingPatch as any)?.supportsColor ?? (pricingPatch as any)?.supports_color;
    const resolvedSupportsColor =
      supportsColor !== undefined
        ? supportsColor
        : patchColor !== undefined
        ? patchColor
        : undefined;

    const existing = this.kiosks.get(cleanId);
    if (!existing) {
      const now = Date.now();
      const record: KioskRecord = {
        machineId: cleanId,
        authToken:
          authToken && authToken.trim().length > 0
            ? authToken.trim()
            : `tok_${crypto.randomBytes(24).toString('hex')}`,
        pricing: this.mergePricing(this.defaultPricing(), pricingPatch),
        online: true,
        lastSeenAt: now,
        createdAt: now,
        supportedPaperSizes: this.normalizePaperSizes(supportedPaperSizes),
        supportsColor: resolvedSupportsColor !== undefined ? resolvedSupportsColor : true,
      };
      this.kiosks.set(cleanId, record);
      return { ok: true, kiosk: record, newlyRegistered: true };
    }

    if (!authToken || existing.authToken !== authToken) {
      return { ok: false, reason: 'Invalid auth_token for machine_id' };
    }

    existing.online = true;
    existing.lastSeenAt = Date.now();
    if (pricingPatch) {
      existing.pricing = this.mergePricing(existing.pricing, pricingPatch);
    }
    if (supportedPaperSizes) {
      existing.supportedPaperSizes = this.normalizePaperSizes(supportedPaperSizes);
    }
    if (resolvedSupportsColor !== undefined) {
      existing.supportsColor = resolvedSupportsColor;
    }
    return { ok: true, kiosk: existing, newlyRegistered: false };
  }

  updatePricing(
    machineId: string,
    pricingPatch: Partial<PricingConfig> & { supportsColor?: boolean; supports_color?: boolean },
    supportedPaperSizes?: string[],
    supportsColor?: boolean
  ): KioskRecord | undefined {
    const kiosk = this.kiosks.get(machineId);
    if (!kiosk) return undefined;
    kiosk.pricing = this.mergePricing(kiosk.pricing, pricingPatch);
    if (supportedPaperSizes) {
      kiosk.supportedPaperSizes = this.normalizePaperSizes(supportedPaperSizes);
    }
    const patchColor = (pricingPatch as any)?.supportsColor ?? (pricingPatch as any)?.supports_color;
    if (supportsColor !== undefined) {
      kiosk.supportsColor = supportsColor;
    } else if (patchColor !== undefined) {
      kiosk.supportsColor = patchColor;
    }
    kiosk.lastSeenAt = Date.now();
    return kiosk;
  }

  updateSupportsColor(
    machineId: string,
    supportsColor: boolean
  ): KioskRecord | undefined {
    const kiosk = this.kiosks.get(machineId);
    if (!kiosk) return undefined;
    kiosk.supportsColor = supportsColor;
    kiosk.lastSeenAt = Date.now();
    return kiosk;
  }

  updateSupportedPaperSizes(
    machineId: string,
    sizes: string[]
  ): KioskRecord | undefined {
    const kiosk = this.kiosks.get(machineId);
    if (!kiosk) return undefined;
    kiosk.supportedPaperSizes = this.normalizePaperSizes(sizes);
    kiosk.lastSeenAt = Date.now();
    return kiosk;
  }

  setKioskOffline(machineId: string): void {
    const kiosk = this.kiosks.get(machineId);
    if (kiosk) {
      kiosk.online = false;
      kiosk.lastSeenAt = Date.now();
    }
  }

  touchKiosk(machineId: string): void {
    const kiosk = this.kiosks.get(machineId);
    if (kiosk) {
      kiosk.lastSeenAt = Date.now();
    }
  }

  getKiosk(machineId: string): KioskRecord | undefined {
    return this.kiosks.get(machineId);
  }

  verifyToken(token: string): KioskRecord | undefined {
    for (const kiosk of this.kiosks.values()) {
      if (kiosk.authToken === token) {
        return kiosk;
      }
    }
    return undefined;
  }

  createJob(job: PrintJobRecord): void {
    this.jobs.set(job.jobId, job);
    this.orderToJob.set(job.orderId, job.jobId);
    if (job.otp) {
      this.otpToJob.set(job.otp, job.jobId);
    }
  }

  getJob(jobId: string): PrintJobRecord | undefined {
    return this.jobs.get(jobId);
  }

  getJobByOrderId(orderId: string): PrintJobRecord | undefined {
    const jobId = this.orderToJob.get(orderId);
    return jobId ? this.jobs.get(jobId) : undefined;
  }

  getJobByOtp(otp: string): PrintJobRecord | undefined {
    const clean = otp.trim();
    if (!clean) return undefined;
    const now = Date.now();
    const canRelease = (job: PrintJobRecord) =>
      job.otp === clean && ['paid', 'dispatched', 'held', 'failed'].includes(job.status) &&
      (!job.expiresAt || job.expiresAt > now);
    const jobId = this.otpToJob.get(clean);
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (job && canRelease(job)) return job;
    }
    for (const job of this.jobs.values()) {
      if (canRelease(job)) {
        this.otpToJob.set(clean, job.jobId);
        return job;
      }
    }
    return undefined;
  }

  markJobPaidAndGenerateOtp(
    jobIdOrOrderId: string,
    paymentId?: string,
    customOtp?: string,
    expiresAt?: number
  ): { job: PrintJobRecord; newlyPaid: boolean } | undefined {
    const job =
      this.jobs.get(jobIdOrOrderId) ?? this.getJobByOrderId(jobIdOrOrderId);
    if (!job) return undefined;

    if (job.retainUntil || (expiresAt !== undefined && expiresAt <= Date.now())) return undefined;
    if (job.paidAt !== undefined || job.otp) {
      return { job, newlyPaid: false };
    }

    if (job.createdAt + this.config.fileTtlMs <= Date.now()) return undefined;
    job.otp =
      customOtp && customOtp.trim()
        ? customOtp.trim()
        : crypto.randomInt(100000, 1000000).toString();
    this.otpToJob.set(job.otp, job.jobId);
    job.status = 'paid';
    job.paidAt = Date.now();
    job.expiresAt = expiresAt ?? job.paidAt + this.config.fileTtlMs;
    if (paymentId) {
      job.paymentId = paymentId;
    }
    return { job, newlyPaid: true };
  }

  markJobDispatched(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job) {
      job.status = 'dispatched';
      job.dispatchedAt = Date.now();
    }
  }

  acknowledgeJob(jobId: string): PrintJobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    job.acknowledged = true;
    job.acknowledgedAt = Date.now();
    return job;
  }

  async updateJobStatus(
    jobId: string,
    status: JobStatus,
    error?: string,
    refundId?: string
  ): Promise<PrintJobRecord | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (job.status === 'refunded' || job.status === 'printed' ||
        (job.status === 'pending_refund' && status !== 'refunded') ||
        (job.retainUntil && !['pending_refund', 'refunded', 'printed', 'failed'].includes(status))) return job;
    job.status = status;
    job.statusError = error;
    job.refundId = refundId;
    if (['pending_refund', 'refunded', 'expired', 'cancelled'].includes(status)) {
      await this.removeUpload(job, Date.now());
    }
    return job;
  }

  queuePendingJob(machineId: string, jobId: string): void {
    const list = this.pendingDispatch.get(machineId) ?? [];
    if (!list.includes(jobId)) {
      list.push(jobId);
      this.pendingDispatch.set(machineId, list);
    }
  }

  getUnacknowledgedPaidJobs(machineId: string): PrintJobRecord[] {
    const ids = new Set(this.pendingDispatch.get(machineId) ?? []);
    this.pendingDispatch.delete(machineId);

    const result: PrintJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.machineId !== machineId) continue;
      if (!job.otp || (job.expiresAt && job.expiresAt <= Date.now())) continue;
      // Only jobs that are paid or dispatched (not printed, failed, or cancelled)
      if (job.status !== 'paid' && job.status !== 'dispatched') continue;
      // Do not re-dispatch jobs that have already been acknowledged
      if (job.acknowledged || job.acknowledgedAt) continue;

      result.push(job);
      ids.delete(job.jobId);
    }

    // Also include any jobs explicitly queued that are still valid and unacknowledged
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (
        job &&
        job.machineId === machineId &&
        job.otp &&
        job.status !== 'printed' &&
        job.status !== 'cancelled' &&
        !job.acknowledged &&
        !job.acknowledgedAt &&
        !result.some((r) => r.jobId === job.jobId)
      ) {
        result.push(job);
      }
    }

    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  popPendingJobs(machineId: string): PrintJobRecord[] {
    return this.getUnacknowledgedPaidJobs(machineId);
  }

  getActiveJobs(machineId: string): PrintJobRecord[] {
    const active: PrintJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.machineId !== machineId) continue;
      if (!job.otp || (job.expiresAt && job.expiresAt <= Date.now())) continue;
      if (
        job.status === 'printed' ||
        job.status === 'cancelled' ||
        job.status === 'pending_payment' ||
        job.status === 'expired'
      ) {
        continue;
      }
      active.push(job);
    }
    return active.sort((a, b) => a.createdAt - b.createdAt);
  }

  private async removeUpload(job: PrintJobRecord, now: number): Promise<void> {
    job.retainUntil = now + 36 * 60 * 60 * 1000;
    this.orderToJob.delete(job.orderId);
    if (job.otp && this.otpToJob.get(job.otp) === job.jobId) this.otpToJob.delete(job.otp);
    // The customer can still verify a completed job after its PDF is gone.
    if (job.status !== 'printed' && job.status !== 'printing') job.otp = undefined;
    job.files = [];
    job.paymentId = undefined;
    const pending = this.pendingDispatch.get(job.machineId);
    if (pending) this.pendingDispatch.set(job.machineId, pending.filter(id => id !== job.jobId));
    await this.deleteFiles(job.jobId);
  }

  private async deleteFiles(jobId: string): Promise<void> {
    try {
      await fs.rm(path.join(this.config.uploadDir, jobId), { recursive: true, force: true });
      this.pendingDeletes.delete(jobId);
    } catch (err) {
      this.pendingDeletes.add(jobId);
      console.error('Failed to delete upload, retrying', err);
    }
  }

  async cleanupExpiredJobs(now = Date.now()): Promise<number> {
    let cleaned = 0;
    for (const id of this.pendingDeletes) await this.deleteFiles(id);
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.retainUntil) {
        if (job.retainUntil <= now) {
          if (job.status === 'refunded') await this.receipts.remove(jobId);
          this.jobs.delete(jobId);
        }
        continue;
      }
      if (now < (job.expiresAt ?? job.createdAt + this.config.fileTtlMs)) continue;
      if (['pending_payment', 'paid', 'dispatched', 'held'].includes(job.status)) job.status = 'expired';
      await this.removeUpload(job, now);
      cleaned++;
    }
    return cleaned;
  }
}
