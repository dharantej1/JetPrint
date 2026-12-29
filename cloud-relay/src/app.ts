import { readFileSync } from 'node:fs';
import { footer, header, withMachine } from './site-layout.js';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express } from 'express';
import { loadConfig, type RelayConfig } from './config.js';
import { createApiRouter } from './routes/api.js';
import { getPublishedAssets } from './release-assets.js';
import { servicePages } from './service-pages.js';
import { RelayStore } from './store.js';
import { KioskWsHub } from './ws.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export interface RelayServerInstance {
  app: Express;
  httpServer: http.Server;
  store: RelayStore;
  wsHub: KioskWsHub;
  config: RelayConfig;
  start: () => Promise<number>;
  close: () => Promise<void>;
}

export function createRelayServer(
  configOverrides: Partial<RelayConfig> = {}
): RelayServerInstance {
  const config = loadConfig(configOverrides);
  const store = new RelayStore(config);
  const app = express();
  const httpServer = http.createServer(app);
  const wsHub = new KioskWsHub(httpServer, store, config);

  app.set('trust proxy', 1);
  app.use(cors());
  app.use(
    express.json({
      limit: '2mb',
    })
  );

  app.get('/api/release-assets', async (_req, res) => {
    try {
      res.json(await getPublishedAssets());
    } catch {
      res.status(503).json({ error: 'Release assets are temporarily unavailable' });
    }
  });

  app.use('/api', createApiRouter(config, store, wsHub));

  app.get('/', (req, res, next) => {
    const url = new URL(req.originalUrl, 'http://localhost');
    if (url.searchParams.has('machine_id')) {
      res.redirect('/upload' + req.originalUrl.slice(req.originalUrl.indexOf('?')));
      return;
    }
    next();
  });
  app.use(servicePages());
  const uploadHtml = readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
    .replace('<!--SITE_HEADER-->', header)
    .replace('<!--SITE_FOOTER-->', footer);

  app.get(['/upload', '/index.html'], (req, res) => {
    if (req.accepts('html', 'json') === 'json') {
      const machineId = String(req.query.machine_id || '').trim();
      const kiosk = machineId ? store.getKiosk(machineId) : undefined;
      const supportedPaperSizes =
        kiosk?.supportedPaperSizes && kiosk.supportedPaperSizes.length > 0
          ? kiosk.supportedPaperSizes
          : ['A4'];
      const supportsColor = kiosk?.supportsColor ?? true;
      res.json({
        machine_id: kiosk?.machineId ?? machineId,
        online: kiosk?.online ?? false,
        payments_ready: wsHub.paymentsReady(machineId),
        pricing: kiosk?.pricing ?? store.defaultPricing(),
        dev_mode: config.devMode,
        supportedPaperSizes,
        supported_paper_sizes: supportedPaperSizes,
        supportsColor,
        supports_color: supportsColor,
      });
      return;
    }
    res.type('html').send(withMachine(uploadHtml, req.query.machine_id));
  });

  app.get('/vendor/pdf-lib.min.js', (_req, res) => {
    res.sendFile(path.resolve(__dirname, '../node_modules/pdf-lib/dist/pdf-lib.min.js'));
  });

  app.use(express.static(PUBLIC_DIR, { index: false }));

  const start = async (): Promise<number> => {
    await store.loadReceipts();
    store.startCleanupLoop();
    return new Promise((resolve) => {
      httpServer.listen(config.port, () => {
        const addr = httpServer.address();
        const boundPort =
          typeof addr === 'object' && addr ? addr.port : config.port;
        resolve(boundPort);
      });
    });
  };

  const close = (): Promise<void> => {
    store.stopCleanupLoop();
    wsHub.close();
    return new Promise((resolve, reject) => {
      httpServer.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  return { app, httpServer, store, wsHub, config, start, close };
}
