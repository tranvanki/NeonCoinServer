import { Router } from 'express';
import { HttpError } from '../middleware/errorHandler.js';

const COIN_ID_REGEX = /^[a-z0-9-]{1,64}$/;

function normalizeCoinId(raw) {
  const coinId = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!COIN_ID_REGEX.test(coinId)) {
    throw new HttpError(
      400,
      'Invalid CoinGecko coinId (lowercase alphanumeric and hyphens, 1-64 chars)',
      'INVALID_COIN_ID',
    );
  }
  return coinId;
}

export function createApiV1Router({ requireAuth, repo, binanceClient, orderService }) {
  const router = Router();
  const requireTrader = (req, res, next) => {
    if (!req.user || req.user.role !== 'trader') {
      return next(new HttpError(403, 'Insufficient permissions', 'FORBIDDEN'));
    }
    return next();
  };

  // Mọi route nghiệp vụ dưới /api/v1 đều bắt buộc xác thực Bearer JWT.
  router.use(requireAuth);

  router.get('/me', (req, res) => {
    const u = req.user;
    res.json({
      id: u.id,
      issuer: u.issuer,
      subject: u.subject,
      username: u.username,
      email: u.email,
      role: u.role,
      createdAt: u.createdAt,
    });
  });

  router.get('/watchlist', async (req, res, next) => {
    try {
      const items = await repo.listWatchlist(req.user.id);
      res.json({
        coinIds: items.map((i) => i.coinId),
        items,
      });
    } catch (err) {
      next(err);
    }
  });

  router.put('/watchlist/:coinId', async (req, res, next) => {
    try {
      const coinId = normalizeCoinId(req.params.coinId);
      const result = await repo.addWatchlistCoin(req.user.id, coinId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/watchlist/:coinId', async (req, res, next) => {
    try {
      const coinId = normalizeCoinId(req.params.coinId);
      const result = await repo.removeWatchlistCoin(req.user.id, coinId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/account/balances', requireTrader, async (req, res, next) => {
    try {
      const snapshot = await binanceClient.getAccountBalances();
      res.json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  router.post('/orders', requireTrader, async (req, res, next) => {
    try {
      const idempotencyKey = req.get('Idempotency-Key');
      const { httpStatus, payload } = await orderService.submitOrder(
        req.user.id,
        req.body,
        idempotencyKey,
      );
      res.status(httpStatus).json(payload);
    } catch (err) {
      next(err);
    }
  });

  router.get('/orders', requireTrader, async (req, res, next) => {
    try {
      const data = await orderService.listOrders(req.user.id, {
        limit: req.query.limit,
        offset: req.query.offset,
        symbol: req.query.symbol,
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.get('/orders/:id', requireTrader, async (req, res, next) => {
    try {
      const data = await orderService.getOrderById(req.user.id, req.params.id);
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  return router;
}