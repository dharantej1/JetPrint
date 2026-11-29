import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import multer from 'multer';
import type { RelayConfig } from '../config.js';
import {
  buildPrintReadyPdf,
  checkPdfNeedsNormalization,
  countSelectedPages,
  detectPageCount,
  isSupportedFile,
  needsPrintReadyProcessing,
  normalizeFileSettings,
  normalizePaperSize,
} from '../pdf.js';

export { normalizeFileSettings, normalizePaperSize };
import {
  createPaymentOrder,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from '../razorpay.js';
import type { RelayStore } from '../store.js';
import type {
  FilePrintSettings,
  JobFileRecord,
  PrintJobRecord,
} from '../types.js';
import type { KioskWsHub } from '../ws.js';

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

function getBaseUrl(req: Request, config: RelayConfig): string {
  if (config.publicUrl) return config.publicUrl;
  const host = req.get('host');
  if (!host) return '';
  return `${req.protocol}://${host}`;
}

function formatJobForKiosk(job: PrintJobRecord, baseUrl: string) {
  const base = (baseUrl || '').replace(/\/+$/, '');
  return {
    job_id: job.jobId,
    machine_id: job.machineId,
    order_id: job.orderId,
    otp: job.otp,
    status: job.status,
    amount_paise: job.amountPaise,
    print_settings: job.printSettings,
    total_pages: job.totalPages,
    pricing: job.pricingSnapshot,
    files: job.files.map((f) => ({
      file_id: f.fileId,
      filename: f.originalName,
      mime_type: f.mimeType,
      size_bytes: f.sizeBytes,
      page_count: f.pageCount,
      selected_pages: f.selectedPages,
      billable_sheets: f.billableSheets,
      amount_paise: f.amountPaise,
      settings: f.settings,
      download_url: base ? `${base}${f.downloadPath}` : f.downloadPath,
    })),
    created_at: new Date(job.createdAt).toISOString(),
    paid_at: job.paidAt ? new Date(job.paidAt).toISOString() : undefined,
  };
}

function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return undefined;
}

function completeAndDispatchPaidJob(
  req: Request,
  config: RelayConfig,
  store: RelayStore,
  wsHub: KioskWsHub,
  jobIdOrOrderId: string,
  paymentId?: string,
  customOtp?: string
): { job: PrintJobRecord; dispatched: boolean } | undefined {
  const result = store.markJobPaidAndGenerateOtp(jobIdOrOrderId, paymentId, customOtp);
  if (!result) return undefined;

  const dispatched = result.newlyPaid
    ? wsHub.dispatchJob(result.job, getBaseUrl(req, config))
    : result.job.status === 'dispatched';

  return { job: result.job, dispatched };
}

export function createApiRouter(
  config: RelayConfig,
  store: RelayStore,
  wsHub: KioskWsHub
): Router {
  const router = express.Router();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      files: 10,
      fileSize: 25 * 1024 * 1024, // 25 MB per file
    },
  });

  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      devMode: config.devMode,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  const sendKioskInfo = (machineId: string | string[] | undefined, res: Response) => {
    const rawId = Array.isArray(machineId) ? machineId[0] : machineId;
    const cleanId = String(rawId || '').trim();
    if (!cleanId) {
      res.status(400).json({ error: 'machine_id is required' });
      return;
    }
    const kiosk = store.getKiosk(cleanId);
    if (!kiosk) {
      res.status(404).json({ error: 'Machine not found' });
      return;
    }
    const supportedPaperSizes =
      kiosk.supportedPaperSizes && kiosk.supportedPaperSizes.length > 0
        ? kiosk.supportedPaperSizes
        : ['A4'];
    const supportsColor = kiosk.supportsColor ?? true;
    res.json({
      machine_id: kiosk.machineId,
      online: kiosk.online,
      pricing: kiosk.pricing,
      dev_mode: config.devMode,
      supportedPaperSizes,
      supported_paper_sizes: supportedPaperSizes,
      supportsColor,
      supports_color: supportsColor,
    });
  };

  router.get('/machines/:machineId', (req: Request, res: Response) => {
    sendKioskInfo(req.params.machineId, res);
  });

  router.get('/machines/:machineId/info', (req: Request, res: Response) => {
    sendKioskInfo(req.params.machineId, res);
  });

  router.get('/machines/:machineId/active-jobs', (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Missing kiosk auth token' });
      return;
    }

    const rawId = req.params.machineId;
    const cleanId = String(rawId || '').trim();
    if (!cleanId) {
      res.status(400).json({ error: 'machine_id is required' });
      return;
    }

    const kiosk = store.getKiosk(cleanId);
    if (!kiosk) {
      res.status(404).json({ error: 'Machine not found' });
      return;
    }

    if (kiosk.authToken !== token) {
      res.status(403).json({ error: 'Invalid auth token for this machine' });
      return;
    }

    const baseUrl = getBaseUrl(req, config);
    const activeJobs = store.getActiveJobs(cleanId);
    res.json({
      machine_id: cleanId,
      jobs: activeJobs.map((j) => formatJobForKiosk(j, baseUrl)),
    });
  });

  router.get('/kiosk/:machineId', (req: Request, res: Response) => {
    sendKioskInfo(req.params.machineId, res);
  });

  router.get('/upload', (req: Request, res: Response) => {
    const machineId = String(req.query.machine_id || '');
    sendKioskInfo(machineId, res);
  });

  router.post(
    ['/jobs', '/upload'],
    upload.array('files', 10),
    async (req: Request, res: Response) => {
      try {
        const machineId = String(req.body?.machine_id || '').trim();
        if (!machineId) {
          res.status(400).json({ error: 'machine_id is required' });
          return;
        }

        const kiosk = store.getKiosk(machineId);
        if (!kiosk) {
          res.status(404).json({ error: 'Target kiosk machine_id not found' });
          return;
        }

        const kioskSupportsColor = kiosk.supportsColor !== false;

        const uploadedFiles = (req.files as Express.Multer.File[] | undefined) ?? [];
        if (uploadedFiles.length === 0) {
          res.status(400).json({ error: 'At least one PDF or image file is required' });
          return;
        }

        for (const f of uploadedFiles) {
          if (!isSupportedFile(f.mimetype, f.originalname)) {
            res.status(400).json({
              error: `Unsupported file type: ${f.originalname} (${f.mimetype}). Allowed: PDF, PNG, JPG, WEBP`,
            });
            return;
          }
        }

        const rawCopies = Number(req.body?.copies ?? 1);
        const copies =
          Number.isFinite(rawCopies) && rawCopies >= 1
            ? Math.min(100, Math.floor(rawCopies))
            : 1;
        const rawColor =
          req.body?.color === true ||
          req.body?.color === 'true' ||
          req.body?.color === '1';
        const color = kioskSupportsColor ? rawColor : false;
        const rawPaper = req.body?.paper_size ?? req.body?.paperSize;
        const fallbackPaperSize =
          typeof rawPaper === 'string' && rawPaper.trim()
            ? normalizePaperSize(rawPaper)
            : kiosk.supportedPaperSizes?.[0] || 'A4';

        let perFileSettingsRaw: Array<Partial<FilePrintSettings>> = [];
        if (typeof req.body?.per_file_settings === 'string' && req.body.per_file_settings.trim()) {
          try {
            const parsed = JSON.parse(req.body.per_file_settings);
            if (Array.isArray(parsed)) {
              perFileSettingsRaw = parsed as Array<Partial<FilePrintSettings>>;
            }
          } catch {
            res.status(400).json({ error: 'Invalid per_file_settings JSON' });
            return;
          }
        } else if (Array.isArray(req.body?.per_file_settings)) {
          perFileSettingsRaw = req.body.per_file_settings as Array<Partial<FilePrintSettings>>;
        }

        const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
        const jobDir = path.join(config.uploadDir, jobId);
        await fs.mkdir(jobDir, { recursive: true });

        const fileRecords: JobFileRecord[] = [];
        let pagesPerCopy = 0;
        let totalPages = 0;
        let amountPaise = 0;

        for (let i = 0; i < uploadedFiles.length; i++) {
          const f = uploadedFiles[i];
          const fileId = `file_${crypto.randomBytes(4).toString('hex')}`;
          const safeName = path.basename(f.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');

          const pageCount = await detectPageCount(f.buffer, f.mimetype, f.originalname);
          const settings = normalizeFileSettings(perFileSettingsRaw[i], {
            copies,
            color,
            paperSize: fallbackPaperSize,
          });
          if (!kioskSupportsColor) {
            settings.color = false;
          }
          const selectedPages = countSelectedPages(settings.pageRange, pageCount);
          const sheetsPerCopy = Math.ceil(selectedPages / settings.pagesPerSheet);
          const billableSheets = sheetsPerCopy * settings.copies;
          const fileRate = settings.color
            ? kiosk.pricing.colorPerPagePaise
            : kiosk.pricing.bwPerPagePaise;
          const fileAmountPaise = billableSheets * fileRate;

          pagesPerCopy += sheetsPerCopy;
          totalPages += billableSheets;
          amountPaise += fileAmountPaise;

          let printReadyBuffer: Buffer = f.buffer;
          const needsProcessing =
            needsPrintReadyProcessing(settings, f.mimetype, f.originalname) ||
            (await checkPdfNeedsNormalization(f.buffer, f.mimetype, f.originalname, settings));
          if (needsProcessing) {
            try {
              printReadyBuffer = await buildPrintReadyPdf(
                f.buffer,
                f.mimetype,
                f.originalname,
                settings
              );
              settings.printReady = true;
            } catch (err) {
              console.error('Failed to generate print-ready PDF, falling back to original:', err);
              printReadyBuffer = f.buffer;
              settings.printReady = false;
            }
          }

          const storageExt = settings.printReady && !safeName.toLowerCase().endsWith('.pdf') ? '.pdf' : '';
          const storagePath = path.join(jobDir, `${fileId}_${safeName}${storageExt}`);
          await fs.writeFile(storagePath, printReadyBuffer);

          fileRecords.push({
            fileId,
            originalName: f.originalname,
            mimeType: settings.printReady ? 'application/pdf' : f.mimetype || 'application/octet-stream',
            sizeBytes: printReadyBuffer.length,
            pageCount,
            selectedPages,
            billableSheets,
            amountPaise: fileAmountPaise,
            settings,
            storagePath,
            downloadPath: `/api/jobs/${jobId}/files/${fileId}`,
          });
        }

        const order = await createPaymentOrder(config, {
          amountPaise,
          receipt: jobId,
          notes: {
            job_id: jobId,
            machine_id: machineId,
          },
        });

        const job: PrintJobRecord = {
          jobId,
          machineId,
          orderId: order.orderId,
          status: 'pending_payment',
          printSettings: { copies, color },
          totalPages,
          amountPaise,
          pricingSnapshot: { ...kiosk.pricing },
          files: fileRecords,
          createdAt: Date.now(),
        };
        store.createJob(job);

        res.status(201).json({
          job_id: job.jobId,
          machine_id: job.machineId,
          order_id: job.orderId,
          amount_paise: job.amountPaise,
          currency: 'INR',
          pages_per_copy: pagesPerCopy,
          total_pages: totalPages,
          print_settings: job.printSettings,
          pricing: job.pricingSnapshot,
          supportedPaperSizes: kiosk.supportedPaperSizes ?? ['A4'],
          supported_paper_sizes: kiosk.supportedPaperSizes ?? ['A4'],
          supportsColor: kioskSupportsColor,
          supports_color: kioskSupportsColor,
          files: job.files.map((f) => ({
            file_id: f.fileId,
            filename: f.originalName,
            mime_type: f.mimeType,
            size_bytes: f.sizeBytes,
            page_count: f.pageCount,
            selected_pages: f.selectedPages,
            billable_sheets: f.billableSheets,
            amount_paise: f.amountPaise,
            settings: f.settings,
          })),
          dev_mode: order.devMode,
          razorpay_key_id: order.keyId ?? null,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to create print job';
        res.status(500).json({ error: message });
      }
    }
  );

  router.get('/jobs/by-otp/:otp', (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Missing kiosk auth token' });
      return;
    }

    const rawOtp = String(req.params.otp || '').trim();
    if (!rawOtp) {
      res.status(400).json({ error: 'OTP is required' });
      return;
    }

    const job = store.getJobByOtp(rawOtp);
    if (!job) {
      res.status(404).json({ error: 'Job not found for provided OTP' });
      return;
    }

    const kiosk = store.getKiosk(job.machineId);
    if (!kiosk || kiosk.authToken !== token) {
      res.status(403).json({ error: 'Invalid auth token for this machine' });
      return;
    }

    const baseUrl = getBaseUrl(req, config);
    const jobPayload = formatJobForKiosk(job, baseUrl);
    res.json({
      ...jobPayload,
      job: jobPayload,
    });
  });

  router.get('/jobs/:jobId/status', (req: Request, res: Response) => {
    const job = store.getJob(String(req.params.jobId || ''));
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    const hasOtp =
      job.status === 'paid' ||
      job.status === 'dispatched' ||
      job.status === 'printing' ||
      job.status === 'printed' ||
      job.status === 'failed' ||
      job.status === 'cancelled';
    res.json({
      job_id: job.jobId,
      machine_id: job.machineId,
      status: job.status,
      error: job.statusError,
      amount_paise: job.amountPaise,
      otp: hasOtp ? job.otp : undefined,
      files: job.files.map((f) => ({
        file_id: f.fileId,
        filename: f.originalName,
        page_count: f.pageCount,
        settings: f.settings,
      })),
    });
  });

  router.get('/jobs/:jobId/files/:fileId', async (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Missing kiosk auth token' });
      return;
    }

    const job = store.getJob(String(req.params.jobId || ''));
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const kiosk = store.getKiosk(job.machineId);
    if (!kiosk || kiosk.authToken !== token) {
      res.status(403).json({ error: 'Invalid auth token for this machine' });
      return;
    }

    const file = job.files.find((f) => f.fileId === req.params.fileId);
    if (!file) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    try {
      await fs.access(file.storagePath);
    } catch {
      res.status(410).json({ error: 'File expired or no longer available' });
      return;
    }

    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(file.originalName)}"`
    );
    res.sendFile(file.storagePath);
  });

  router.post('/jobs/:jobId/verify', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '');
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const body = (req.body ?? {}) as {
      razorpay_order_id?: unknown;
      razorpay_payment_id?: unknown;
      razorpay_signature?: unknown;
    };
    const razorpayOrderId =
      typeof body.razorpay_order_id === 'string' ? body.razorpay_order_id : '';
    const razorpayPaymentId =
      typeof body.razorpay_payment_id === 'string' ? body.razorpay_payment_id : '';
    const razorpaySignature =
      typeof body.razorpay_signature === 'string' ? body.razorpay_signature : '';

    if (!razorpayOrderId || razorpayOrderId !== job.orderId) {
      res.status(400).json({ error: 'Order ID mismatch' });
      return;
    }

    if (job.status === 'paid' || job.otp) {
      res.status(200).json({
        ok: true,
        job_id: job.jobId,
        status: job.status,
        otp: job.otp,
        dispatched: job.status === 'dispatched',
      });
      return;
    }

    if (
      !verifyRazorpayPaymentSignature({
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        signature: razorpaySignature,
        keySecret: config.razorpayKeySecret,
      })
    ) {
      res.status(401).json({ error: 'Invalid Razorpay payment signature' });
      return;
    }

    const completed = completeAndDispatchPaidJob(
      req,
      config,
      store,
      wsHub,
      jobId,
      razorpayPaymentId
    );
    if (!completed) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    res.status(200).json({
      ok: true,
      job_id: completed.job.jobId,
      status: completed.job.status,
      otp: completed.job.otp,
      dispatched: completed.dispatched,
    });
  });

  router.post('/webhooks/razorpay', (req: RawBodyRequest, res: Response) => {
    const signature = req.get('x-razorpay-signature');
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));

    if (
      !verifyRazorpayWebhookSignature(
        rawBody,
        signature,
        config.razorpayWebhookSecret
      )
    ) {
      res.status(401).json({ error: 'Invalid Razorpay webhook signature' });
      return;
    }

    const event = req.body as {
      event?: string;
      payload?: {
        payment?: { entity?: { id?: string; order_id?: string } };
        order?: { entity?: { id?: string } };
      };
    };

    const eventType = event?.event;
    if (eventType !== 'payment.captured' && eventType !== 'order.paid') {
      res.status(200).json({ ok: true, ignored: true, event: eventType });
      return;
    }

    const orderId =
      event.payload?.payment?.entity?.order_id ??
      event.payload?.order?.entity?.id;
    const paymentId = event.payload?.payment?.entity?.id;

    if (!orderId) {
      res.status(400).json({ error: 'Missing order_id in webhook payload' });
      return;
    }

    const completed = completeAndDispatchPaidJob(
      req,
      config,
      store,
      wsHub,
      orderId,
      paymentId
    );
    if (!completed) {
      res.status(404).json({ error: 'No print job found for order_id' });
      return;
    }

    res.status(200).json({
      ok: true,
      job_id: completed.job.jobId,
      status: completed.job.status,
      dispatched: completed.dispatched,
    });
  });

  router.post('/dev/jobs/:jobId/pay', (req: Request, res: Response) => {
    if (!config.devMode) {
      res.status(403).json({ error: 'Dev payment simulation is disabled when Razorpay keys are configured' });
      return;
    }

    const jobId = String(req.params.jobId || '');
    const customOtp =
      typeof req.body?.otp === 'string' && req.body.otp.trim()
        ? req.body.otp.trim()
        : undefined;
    const completed = completeAndDispatchPaidJob(
      req,
      config,
      store,
      wsHub,
      jobId,
      `pay_dev_${crypto.randomBytes(6).toString('hex')}`,
      customOtp
    );
    if (!completed) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    res.status(200).json({
      ok: true,
      job_id: completed.job.jobId,
      otp: completed.job.otp,
      status: completed.job.status,
      dispatched: completed.dispatched,
    });
  });

  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found' });
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'File exceeds the 25 MB size limit'
          : err.code === 'LIMIT_FILE_COUNT'
            ? 'You can upload up to 10 files at a time'
            : err.message;
      res.status(status).json({ error: message });
      return;
    }

    const status =
      typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(status).json({ error: message });
  });

  return router;
}
