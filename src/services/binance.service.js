import { assertBinanceTestnetUrl, config } from '../config/env.js';
import { buildSortedQuery, signPayloadEd25519 } from '../utils/sign.js';

const CORE_DEMO_ASSETS = ['USDT', 'BTC', 'ETH', 'BNB', 'SOL'];

export function createBinanceClient({
  restBaseUrl = config.binance.restUrl,
  apiKey = config.binance.apiKey,
  privateKeyPem = config.binance.privateKeyPem,
  timeoutMs = config.binance.timeoutMs,
  fetchImpl = globalThis.fetch,
} = {}) {
  const safeBaseUrl = assertBinanceTestnetUrl(restBaseUrl, 'REST');
  let serverTimeOffsetMs = null;

  async function syncServerTime() {
    const res = await fetchImpl(`${safeBaseUrl}/api/v3/time`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return 0;
    const body = await res.json();
    if (typeof body?.serverTime === 'number') {
      serverTimeOffsetMs = body.serverTime - Date.now();
    }
    return serverTimeOffsetMs || 0;
  }

  async function signedRequest(method, path, params = {}, retriedTimeSync = false) {
    if (!apiKey || !privateKeyPem) {
      const err = new Error('Server Binance Testnet credentials are not configured');
      err.status = 503;
      err.code = 'BINANCE_CREDENTIALS_MISSING';
      throw err;
    }

    if (serverTimeOffsetMs === null) {
      try {
        await syncServerTime();
      } catch {
        serverTimeOffsetMs = 0;
      }
    }

    const signedParams = {
      ...params,
      recvWindow: 5000,
      timestamp: Date.now() + (serverTimeOffsetMs || 0),
    };

    const queryString = buildSortedQuery(signedParams);
    const signature = signPayloadEd25519(queryString, privateKeyPem);
    const url = `${safeBaseUrl}${path}?${queryString}&signature=${encodeURIComponent(signature)}`;

    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          'X-MBX-APIKEY': apiKey,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timeoutOrAbort =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        /timed?\s*out|abort/i.test(err?.message || '');
      const wrapped = new Error(
        timeoutOrAbort
          ? 'Timed out waiting for Binance Spot Testnet'
          : `Network failure communicating with Binance Spot Testnet: ${err?.message || err}`,
      );
      wrapped.isTimeout = true;
      wrapped.cause = err;
      throw wrapped;
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      const parseErr = new Error(`Invalid JSON from Binance Testnet (HTTP ${response.status})`);
      if (response.status >= 500) parseErr.isTimeout = true;
      throw parseErr;
    }

    if (!response.ok) {
      // Lệch đồng hồ (-1021): đồng bộ lại serverTime và thử lại đúng 1 lần cho lệnh đọc an toàn.
      if (body?.code === -1021 && !retriedTimeSync && method === 'GET') {
        await syncServerTime();
        return signedRequest(method, path, params, true);
      }

      if (response.status >= 500 || response.status === 408) {
        const upstreamErr = new Error(body?.msg || `Binance Testnet HTTP ${response.status}`);
        upstreamErr.isTimeout = true;
        throw upstreamErr;
      }

      const rejection = new Error(body?.msg || `Binance rejected request (${response.status})`);
      rejection.isExchangeRejection = true;
      rejection.httpStatus = response.status;
      rejection.binanceCode = body?.code ?? null;
      rejection.binanceMsg = body?.msg ?? rejection.message;
      throw rejection;
    }

    return body;
  }

  return {
    async getAccountBalances() {
      const account = await signedRequest('GET', '/api/v3/account');
      const rawBalances = Array.isArray(account?.balances) ? account.balances : [];
      const byAsset = new Map();

      for (const item of rawBalances) {
        const asset = String(item?.asset || '').toUpperCase();
        if (!asset) continue;
        const free = String(item?.free ?? '0');
        const locked = String(item?.locked ?? '0');
        const hasPositive = Number(free) > 0 || Number(locked) > 0;
        if (hasPositive || CORE_DEMO_ASSETS.includes(asset)) {
          byAsset.set(asset, { asset, free, locked });
        }
      }

      for (const core of CORE_DEMO_ASSETS) {
        if (!byAsset.has(core)) {
          byAsset.set(core, { asset: core, free: '0.00000000', locked: '0.00000000' });
        }
      }

      const ordered = Array.from(byAsset.values()).sort((a, b) => {
        const ia = CORE_DEMO_ASSETS.indexOf(a.asset);
        const ib = CORE_DEMO_ASSETS.indexOf(b.asset);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.asset.localeCompare(b.asset);
      });

      return {
        environment: 'TESTNET',
        canTrade: Boolean(account?.canTrade ?? true),
        updatedAt: new Date().toISOString(),
        balances: ordered,
      };
    },

    async placeSpotOrder({
      symbol,
      side,
      type,
      quoteOrderQty,
      quantity,
      price,
      newClientOrderId,
    }) {
      const params = {
        symbol,
        side,
        type,
        newClientOrderId,
      };
      if (quoteOrderQty !== null && quoteOrderQty !== undefined) {
        params.quoteOrderQty = quoteOrderQty;
      }
      if (quantity !== null && quantity !== undefined) {
        params.quantity = quantity;
      }
      if (type === 'LIMIT') {
        params.price = price;
        params.timeInForce = 'GTC';
      }
      return signedRequest('POST', '/api/v3/order', params);
    },

    async querySpotOrder({ symbol, exchangeOrderId = null, origClientOrderId = null }) {
      const params = { symbol };
      if (exchangeOrderId) {
        params.orderId = exchangeOrderId;
      } else if (origClientOrderId) {
        params.origClientOrderId = origClientOrderId;
      } else {
        throw new Error('querySpotOrder requires exchangeOrderId or origClientOrderId');
      }

      try {
        const data = await signedRequest('GET', '/api/v3/order', params);
        return { found: true, data };
      } catch (err) {
        if (err?.isExchangeRejection && err.binanceCode === -2013) {
          return { found: false, code: -2013 };
        }
        throw err;
      }
    },
  };
}
