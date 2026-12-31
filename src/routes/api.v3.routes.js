import { Router } from 'express';
import { HttpError } from '../middleware/errorHandler.js';

export function createApiV3Router({ requireAuth, repo, stripeService }) {
  const router = Router();

  router.use(requireAuth);

  router.get('/wallet', async (req, res, next) => {
    try {
      const accounts = await repo.listWalletAccounts(req.user.id);
      res.json({ accounts });
    } catch (err) {
      next(err);
    }
  });

  router.get('/wallet/transactions', async (req, res, next) => {
    try {
      const transactions = await repo.listWalletTransactions(req.user.id, {
        limit: req.query.limit,
        offset: req.query.offset,
        asset: req.query.asset || null,
      });
      res.json({ transactions });
    } catch (err) {
      next(err);
    }
  });

  router.post('/wallet/topup-session', async (req, res, next) => {
    try {
      if (!stripeService) {
        throw new HttpError(503, 'Stripe service is not configured', 'STRIPE_NOT_CONFIGURED');
      }
      const asset = typeof req.body?.asset === 'string'
        ? req.body.asset.trim().toUpperCase()
        : 'USD';
      if (!/^[A-Z0-9]{2,12}$/.test(asset)) {
        throw new HttpError(400, 'Invalid asset code', 'INVALID_ASSET');
      }
      const session = await stripeService.createTopUpCheckoutSession({
        userId: req.user.id,
        amountUsd: req.body?.amountUsd,
        asset,
        idempotencyKey: req.get('Idempotency-Key') || null,
      });
      res.status(201).json({ session });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
