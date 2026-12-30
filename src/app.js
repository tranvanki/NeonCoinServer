import express from 'express';
//dependencies 
import { fileURLToPath } from 'node:url';
import { getPool } from './db/pool.js';
import { PostgresRepository } from './db/repository.js';
import { createAuthMiddleware } from './middleware/auth.middleware.js';
import { createOidcJwtVerifier } from './middleware/auth.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { createBinanceClient } from './services/binance.service.js';
import { createOrderService } from './services/order.service.js';
import { createApiV1Router } from './routes/api.v1.routes.js';

export function createApp({
  repo = null,
  binanceClient = null,
  verifyAccessToken = null,
} = {}) {
  const activeRepo = repo || new PostgresRepository(getPool());
  const activeBinance = binanceClient || createBinanceClient();
  const activeVerifier = verifyAccessToken || createOidcJwtVerifier();

  const requireAuth = createAuthMiddleware({
    repo: activeRepo,
    verifyAccessToken: activeVerifier,
  });
  const orderService = createOrderService({
    repo: activeRepo,
    binanceClient: activeBinance,
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/', (req, res) => {
    res.sendFile(fileURLToPath(new URL('./index.html', import.meta.url)));
  });

  // Giữ /health công khai cho Docker / mobile health probe.
  app.get('/health', (req, res) => {
    res.json({ ok: true, environment: 'testnet' });
  });

  // Đã loại bỏ hoàn toàn POST /buy chưa xác thực; mọi nghiệp vụ đi qua /api/v1 có Bearer token.
  app.use(
    '/api/v1',
    createApiV1Router({
      requireAuth,
      repo: activeRepo,
      binanceClient: activeBinance,
      orderService,
    }),
  );

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

export default createApp;
