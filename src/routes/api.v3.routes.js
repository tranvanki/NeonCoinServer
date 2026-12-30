import { Router } from 'express';
import { HttpError } from '../middleware/errorHandler.js';

const COIN_ID_REGEX = /^[a-z0-9-]{1,64}$/;
// chuan hoa ten coin
function normalizeCoinId(raw){
   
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
export function createApiV3Router({ requireAuth,repo, binanceClient, orderService}){
    const router = Router();
router.get('/wallet', async (req, res, next) => {
  try {
    const accounts = await repo.listWalletAccounts(req.user.id);
    res.json({ accounts });
  } catch (err) {
    next(err);
  }
});
}