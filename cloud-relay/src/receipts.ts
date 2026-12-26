import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { KioskRecord, PrintJobRecord } from './types.js';

// Bind the public receipt to the kiosk token so a late refund can be
// authenticated even after the relay has forgotten the upload. Keep it
// within Razorpay's 40-character receipt limit.
export function receiptId(kiosk: KioskRecord, nonce = crypto.randomBytes(12).toString('base64url')) {
  const tag = crypto.createHmac('sha256', kiosk.authToken)
    .update(JSON.stringify([kiosk.machineId, nonce]))
    .digest('base64url').slice(0, 18);
  return `job_${nonce}${tag}`;
}

export function validReceipt(kiosk: KioskRecord, id: string, amount: number) {
  return /^job_[a-zA-Z0-9_-]{34}$/.test(id) && Number.isSafeInteger(amount) && amount > 0 &&
    receiptId(kiosk, id.slice(4, 20)) === id;
}

type RefundReceipt = Pick<PrintJobRecord, 'jobId' | 'machineId' | 'amountPaise' | 'refundId' | 'retainUntil'>;

// Save only confirmed refunds, never the payment credentials, OTP or file list.
export class RefundReceipts {
  private directory: string;
  constructor(uploadDir: string) {
    this.directory = path.join(uploadDir, '.refunds');
  }

  async save({ jobId, machineId, amountPaise, refundId, retainUntil }: RefundReceipt) {
    const file = path.join(this.directory, jobId);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temp = file + '.' + crypto.randomUUID();
    await fs.writeFile(temp, JSON.stringify({ jobId, machineId, amountPaise, refundId, retainUntil }), { mode: 0o600 });
    await fs.rename(temp, file);
  }

  async remove(id: string) {
    await fs.rm(path.join(this.directory, id), { force: true });
  }

  async load(): Promise<RefundReceipt[]> {
    const names = await fs.readdir(this.directory).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const receipts: RefundReceipt[] = [];
    for (const name of names) {
      if (!/^job_[a-zA-Z0-9_-]+$/.test(name)) continue;
      const receipt: RefundReceipt = JSON.parse(await fs.readFile(path.join(this.directory, name), 'utf8'));
      if (name !== receipt.jobId || !receipt.retainUntil || receipt.retainUntil <= Date.now()) {
        await this.remove(name);
      } else {
        receipts.push(receipt);
      }
    }
    return receipts;
  }
}
