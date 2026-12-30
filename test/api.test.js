process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { assertBinanceTestnetUrl, loadConfig } from '../src/config/env.js';
import { InMemoryRepository } from '../src/db/repository.js';
import { createOidcJwtVerifier } from '../src/middleware/auth.js';
import { createBinanceClient } from '../src/services/binance.service.js';
import { buildSortedQuery, signParams } from '../src/utils/sign.js';

const ISSUER = 'http://localhost:8080/realms/neoncoin-local';
const AUDIENCE = 'neoncoin-api';

async function setupTestHarness({ repo = new InMemoryRepository() } = {}) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const wrongKeys = await generateKeyPair('RS256');

  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'neoncoin-test-key-1';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const localJwks = createLocalJWKSet({ keys: [publicJwk] });
  const verifyAccessToken = createOidcJwtVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: localJwks,
  });

  const binanceCalls = {
    balances: 0,
    placeOrder: [],
    queryOrder: [],
  };

  let placeBehavior = async (params) => ({
    orderId: 900100 + binanceCalls.placeOrder.length,
    clientOrderId: params.newClientOrderId,
    symbol: params.symbol,
    side: params.side,
    type: params.type,
    status: params.type === 'LIMIT' ? 'NEW' : 'FILLED',
    executedQty: params.type === 'LIMIT' ? '0.00000000' : params.quantity || '0.00050000',
    cummulativeQuoteQty:
      params.type === 'LIMIT' ? '0.00000000' : params.quoteOrderQty || '25.00000000',
  });

  let queryBehavior = async ({ origClientOrderId }) => ({
    found: false,
    code: -2013,
    origClientOrderId,
  });

  const binanceClient = {
    async getAccountBalances() {
      binanceCalls.balances += 1;
      return {
        environment: 'TESTNET',
        canTrade: true,
        updatedAt: new Date().toISOString(),
        balances: [
          { asset: 'USDT', free: '10000.00000000', locked: '0.00000000' },
          { asset: 'BTC', free: '1.25000000', locked: '0.00000000' },
        ],
      };
    },
    async placeSpotOrder(params) {
      binanceCalls.placeOrder.push(params);
      return placeBehavior(params);
    },
    async querySpotOrder(params) {
      binanceCalls.queryOrder.push(params);
      return queryBehavior(params);
    },
  };

  const app = createApp({ repo, binanceClient, verifyAccessToken });
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function mintToken({
    sub = 'user-alice-sub',
    username = 'demo_alice',
    email = 'alice@neoncoin.local',
    iss = ISSUER,
    aud = AUDIENCE,
    expOffsetSeconds = 900,
    signingKey = privateKey,
  } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      preferred_username: username,
      email,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'neoncoin-test-key-1' })
      .setIssuer(iss)
      .setSubject(sub)
      .setAudience(aud)
      .setIssuedAt(now - 10)
      .setExpirationTime(now + expOffsetSeconds)
      .sign(signingKey);
  }

  return {
    baseUrl,
    repo,
    binanceCalls,
    wrongPrivateKey: wrongKeys.privateKey,
    mintToken,
    setPlaceBehavior(fn) {
      placeBehavior = fn;
    },
    setQueryBehavior(fn) {
      queryBehavior = fn;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Public /health succeeds and legacy unauthenticated POST /buy is removed (404)', async (t) => {
  const h = await setupTestHarness();
  t.after(() => h.close());

  const healthRes = await fetch(`${h.baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.deepEqual(healthBody, { ok: true, environment: 'testnet' });

  const buyRes = await fetch(`${h.baseUrl}/buy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: 'BTCUSDT', quoteOrderQty: 10 }),
  });
  assert.equal(buyRes.status, 404);
});

test('OIDC JWT verification: valid token succeeds; expired, wrong aud, wrong iss, wrong signature fail with 401', async (t) => {
  const h = await setupTestHarness();
  t.after(() => h.close());

  const validToken = await h.mintToken();
  const meRes = await fetch(`${h.baseUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${validToken}` },
  });
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.subject, 'user-alice-sub');
  assert.equal(meBody.username, 'demo_alice');
  assert.equal(meBody.ok, undefined, '/api/v1/* must not include top-level ok envelope flag');

  const expiredToken = await h.mintToken({ expOffsetSeconds: -60 });
  const expiredRes = await fetch(`${h.baseUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${expiredToken}` },
  });
  assert.equal(expiredRes.status, 401);

  const wrongAudToken = await h.mintToken({ aud: 'some-other-api' });
  const wrongAudRes = await fetch(`${h.baseUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${wrongAudToken}` },
  });
  assert.equal(wrongAudRes.status, 401);

  const wrongIssToken = await h.mintToken({ iss: 'http://evil.local/realms/fake' });
  const wrongIssRes = await fetch(`${h.baseUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${wrongIssToken}` },
  });
  assert.equal(wrongIssRes.status, 401);

  const wrongSigToken = await h.mintToken({ signingKey: h.wrongPrivateKey });
  const wrongSigRes = await fetch(`${h.baseUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${wrongSigToken}` },
  });
  assert.equal(wrongSigRes.status, 401);
});

test('Trader role is required for shared balances and order endpoints', async (t) => {
  const repo = new InMemoryRepository();
  const upsertUserFromClaims = repo.upsertUserFromClaims.bind(repo);
  repo.upsertUserFromClaims = async (claims) => ({
    ...(await upsertUserFromClaims(claims)),
    role: 'viewer',
  });
  const h = await setupTestHarness({ repo });
  t.after(() => h.close());

  const token = await h.mintToken();
  const headers = { Authorization: `Bearer ${token}` };

  const balancesRes = await fetch(`${h.baseUrl}/api/v1/account/balances`, { headers });
  assert.equal(balancesRes.status, 403);

  const ordersRes = await fetch(`${h.baseUrl}/api/v1/orders`, { headers });
  assert.equal(ordersRes.status, 403);

  const submitOrderRes = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      ...headers,
      'Idempotency-Key': 'idem-viewer-order-0001',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quoteOrderQty: 25,
    }),
  });
  assert.equal(submitOrderRes.status, 403);
  assert.equal(h.binanceCalls.balances, 0);
  assert.equal(h.binanceCalls.placeOrder.length, 0);
});

test('Watchlist sync: idempotent merge without duplicates and strict isolation between users', async (t) => {
  const h = await setupTestHarness();
  t.after(() => h.close());

  const aliceToken = await h.mintToken({ sub: 'alice-sub', username: 'demo_alice' });
  const bobToken = await h.mintToken({ sub: 'bob-sub', username: 'demo_bob' });

  for (const coin of ['bitcoin', 'solana', 'bitcoin']) {
    const putRes = await fetch(`${h.baseUrl}/api/v1/watchlist/${coin}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(putRes.status, 200);
  }

  await fetch(`${h.baseUrl}/api/v1/watchlist/ethereum`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${bobToken}` },
  });

  const aliceList = await (
    await fetch(`${h.baseUrl}/api/v1/watchlist`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
  ).json();
  assert.deepEqual(aliceList.coinIds, ['bitcoin', 'solana']);

  const bobList = await (
    await fetch(`${h.baseUrl}/api/v1/watchlist`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    })
  ).json();
  assert.deepEqual(bobList.coinIds, ['ethereum']);

  // Bob deleting bitcoin must NOT affect Alice's bitcoin.
  await fetch(`${h.baseUrl}/api/v1/watchlist/bitcoin`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${bobToken}` },
  });

  const aliceAfter = await (
    await fetch(`${h.baseUrl}/api/v1/watchlist`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
  ).json();
  assert.deepEqual(aliceAfter.coinIds, ['bitcoin', 'solana']);
});

test('Orders & Idempotency-Key: Market Buy/Sell, Limit, duplicate replay, conflict 409, and userId spoofing ignored', async (t) => {
  const h = await setupTestHarness();
  t.after(() => h.close());

  const aliceToken = await h.mintToken({ sub: 'alice-sub', username: 'demo_alice' });
  const bobToken = await h.mintToken({ sub: 'bob-sub', username: 'demo_bob' });

  // Missing Idempotency-Key -> 400
  const noIdemRes = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: 25 }),
  });
  assert.equal(noIdemRes.status, 400);

  // Market Buy with Idempotency-Key (and forged userId in body which must be ignored)
  const idemKey = 'idem-market-buy-0001';
  const order1Res = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': idemKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      userId: 'forged-bob-id',
      symbol: 'btcusdt',
      side: 'buy',
      type: 'market',
      quoteOrderQty: 25,
    }),
  });
  assert.equal(order1Res.status, 201);
  const order1Body = await order1Res.json();
  assert.equal(order1Body.idempotentReplay, false);
  assert.equal(order1Body.order.symbol, 'BTCUSDT');
  assert.equal(order1Body.order.status, 'FILLED');
  assert.equal(h.binanceCalls.placeOrder.length, 1);

  // Replay exact same Idempotency-Key -> returns 200 without calling Binance a 2nd time
  const replayRes = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': idemKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quoteOrderQty: 25,
    }),
  });
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json();
  assert.equal(replayBody.idempotentReplay, true);
  assert.equal(replayBody.order.id, order1Body.order.id);
  assert.equal(h.binanceCalls.placeOrder.length, 1);

  // Reuse same Idempotency-Key with different amount -> 409 Conflict
  const conflictRes = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': idemKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quoteOrderQty: 99,
    }),
  });
  assert.equal(conflictRes.status, 409);

  // Market Sell (quantity) & Limit Sell (quantity + price)
  const sellRes = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': 'idem-market-sell-0002',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      symbol: 'BTCUSDT',
      side: 'SELL',
      type: 'MARKET',
      quantity: 0.01,
    }),
  });
  assert.equal(sellRes.status, 201);

  const limitRes = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': 'idem-limit-buy-0003',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'LIMIT',
      quantity: 0.5,
      price: 2500,
    }),
  });
  assert.equal(limitRes.status, 201);
  const limitBody = await limitRes.json();
  assert.equal(limitBody.order.status, 'NEW');

  // Bob cannot see Alice's orders
  const bobOrders = await (
    await fetch(`${h.baseUrl}/api/v1/orders`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    })
  ).json();
  assert.equal(bobOrders.orders.length, 0);

  const bobReadAliceOrder = await fetch(`${h.baseUrl}/api/v1/orders/${order1Body.order.id}`, {
    headers: { Authorization: `Bearer ${bobToken}` },
  });
  assert.equal(bobReadAliceOrder.status, 404);
});

test('Timeout sets UNKNOWN status and reconciles against Binance before allowing retry', async (t) => {
  const h = await setupTestHarness();
  t.after(() => h.close());

  const aliceToken = await h.mintToken({ sub: 'alice-sub' });

  // Simulate upstream timeout during order submission
  h.setPlaceBehavior(async () => {
    const err = new Error('Timed out waiting for Binance Spot Testnet');
    err.isTimeout = true;
    throw err;
  });

  // Case A: Timed out, and order ACTUALLY executed on Binance
  const timeoutResA = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': 'idem-timeout-landed-001',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: 20 }),
  });
  assert.equal(timeoutResA.status, 504);
  const timeoutBodyA = await timeoutResA.json();
  assert.equal(timeoutBodyA.reconcileRequired, true);
  assert.equal(timeoutBodyA.order.status, 'UNKNOWN');

  h.setQueryBehavior(async ({ origClientOrderId }) => ({
    found: true,
    data: {
      orderId: 777888,
      clientOrderId: origClientOrderId,
      status: 'FILLED',
      executedQty: '0.00040000',
      cummulativeQuoteQty: '20.00000000',
    },
  }));

  const reconciledResA = await fetch(`${h.baseUrl}/api/v1/orders/${timeoutBodyA.order.id}`, {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(reconciledResA.status, 200);
  const reconciledBodyA = await reconciledResA.json();
  assert.equal(reconciledBodyA.order.status, 'FILLED');
  assert.equal(reconciledBodyA.order.exchangeOrderId, 777888);

  // Case B: Timed out, and Binance confirms -2013 (order never reached exchange -> EXPIRED_UNSENT)
  const timeoutResB = await fetch(`${h.baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aliceToken}`,
      'Idempotency-Key': 'idem-timeout-missing-002',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: 0.01 }),
  });
  assert.equal(timeoutResB.status, 504);
  const timeoutBodyB = await timeoutResB.json();
  assert.equal(timeoutBodyB.order.status, 'UNKNOWN');

  h.setQueryBehavior(async () => ({ found: false, code: -2013 }));

  const reconciledResB = await fetch(`${h.baseUrl}/api/v1/orders/${timeoutBodyB.order.id}`, {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(reconciledResB.status, 200);
  const reconciledBodyB = await reconciledResB.json();
  assert.equal(reconciledBodyB.order.status, 'EXPIRED_UNSENT');
});

test('Mainnet URL security block and Ed25519 signature verification', () => {
  const configWithoutBinanceCredentials = loadConfig(
    { NODE_ENV: 'test' },
    { requireSecrets: false },
  );
  assert.equal(configWithoutBinanceCredentials.binance.apiKey, '');
  assert.equal(configWithoutBinanceCredentials.binance.privateKeyPem, '');

  assert.throws(
    () => assertBinanceTestnetUrl('https://api.binance.com', 'REST'),
    /SECURITY BLOCK/,
  );
  assert.throws(
    () =>
      loadConfig(
        {
          NODE_ENV: 'test',
          BINANCE_TESTNET_REST_URL: 'https://api.binance.com/api/v3',
        },
        { requireSecrets: false },
      ),
    /SECURITY BLOCK/,
  );
  assert.throws(
    () =>
      createBinanceClient({
        restBaseUrl: 'https://api.binance.com',
        apiKey: 'k',
        privateKeyPem: 'p',
      }),
    /SECURITY BLOCK/,
  );

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const params = { symbol: 'BTCUSDT', side: 'BUY', timestamp: 1700000000000 };
  const sig = signParams(params, pem);
  const verified = crypto.verify(
    null,
    Buffer.from(buildSortedQuery(params)),
    publicKey,
    Buffer.from(sig, 'base64'),
  );
  assert.equal(verified, true);
});
