process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { InMemoryRepository } from '../src/db/repository.js';
import { createOidcJwtVerifier } from '../src/middleware/auth.js';
import { createOrderService } from '../src/services/order.service.js';
import { createStripeService, createStripeSignature } from '../src/services/stripe.service.js';
import { runReconcileCycle } from '../src/worker.js';

const ISSUER = 'http://localhost:8080/realms/neoncoin-local';
const AUDIENCE = 'neoncoin-api';
const WEBHOOK_SECRET = 'whsec_test_neoncoin_secret_12345';

async function setupWalletTestHarness() {
  const repo = new InMemoryRepository();
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'wallet-test-key-1';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const verifyAccessToken = createOidcJwtVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: createLocalJWKSet({ keys: [publicJwk] }),
  });

  const binanceClient = {
    async getAccountBalances() {
      return { environment: 'TESTNET', canTrade: true, balances: [] };
    },
    async placeSpotOrder() {
      throw new Error('Unexpected placeSpotOrder');
    },
    async querySpotOrder({ origClientOrderId }) {
      return { found: false, code: -2013, origClientOrderId };
    },
  };

  const stripeService = createStripeService({
    secretKey: 'sk_test_fake',
    webhookSecret: WEBHOOK_SECRET,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' };
      },
    }),
  });

  const app = createApp({ repo, binanceClient, verifyAccessToken, stripeService });
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function mintToken({ sub = 'alice-sub', username = 'alice', email = 'alice@test.local' } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ preferred_username: username, email })
      .setProtectedHeader({ alg: 'RS256', kid: 'wallet-test-key-1' })
      .setIssuer(ISSUER)
      .setSubject(sub)
      .setAudience(AUDIENCE)
      .setIssuedAt(now - 10)
      .setExpirationTime(now + 900)
      .sign(privateKey);
  }

  return {
    baseUrl,
    repo,
    binanceClient,
    stripeService,
    mintToken,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Wallet ledger: credit idempotency, reserve/no double-spend, release, and settle', async () => {
  const repo = new InMemoryRepository();
  const user = await repo.upsertUserFromClaims({ issuer: ISSUER, subject: 'ledger-user' });

  const c1 = await repo.creditWallet({
    userId: user.id,
    asset: 'USD',
    amount: '100.00',
    idempotencyKey: 'dep-1',
  });
  const c2 = await repo.creditWallet({
    userId: user.id,
    asset: 'USD',
    amount: '100.00',
    idempotencyKey: 'dep-1',
  });
  assert.equal(c1.idempotentReplay, false);
  assert.equal(c2.idempotentReplay, true);
  assert.equal(c2.balance, '100.00000000');

  // Two concurrent 60 USD reserves on a 100 USD balance -> exactly one succeeds
  const [r1, r2] = await Promise.allSettled([
    repo.reserveWalletFunds({
      userId: user.id,
      asset: 'USD',
      amount: '60.00',
      idempotencyKey: 'ord-1-reserve',
      orderId: 'ord-1',
    }),
    repo.reserveWalletFunds({
      userId: user.id,
      asset: 'USD',
      amount: '60.00',
      idempotencyKey: 'ord-2-reserve',
      orderId: 'ord-2',
    }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'INSUFFICIENT_FUNDS');

  // Settle the 60 USD reserve into 0.001 BTC
  await repo.settleOrderFill({
    userId: user.id,
    orderId: 'ord-1',
    debitAsset: 'USD',
    debitAmount: '60.00',
    creditAsset: 'BTC',
    creditAmount: '0.001',
    idempotencyKey: 'ord-1-settle',
  });

  // Duplicate settle is a no-op
  const dupSettle = await repo.settleOrderFill({
    userId: user.id,
    orderId: 'ord-1',
    debitAsset: 'USD',
    debitAmount: '60.00',
    creditAsset: 'BTC',
    creditAmount: '0.001',
    idempotencyKey: 'ord-1-settle',
  });
  assert.equal(dupSettle.idempotentReplay, true);

  const accounts = await repo.listWalletAccounts(user.id);
  const usd = accounts.find((a) => a.asset === 'USD');
  const btc = accounts.find((a) => a.asset === 'BTC');
  assert.equal(usd.balance, '40.00000000');
  assert.equal(usd.lockedBalance, '0.00000000');
  assert.equal(btc.balance, '0.00100000');
});

test('Stripe webhook verifies signature, deduplicates replays, and credits wallet via /api/v3/wallet', async () => {
  const h = await setupWalletTestHarness();
  try {
    const token = await h.mintToken({ sub: 'stripe-alice' });

    // Create user via /api/v1/me
    const meRes = await fetch(`${h.baseUrl}/api/v1/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();

    const eventPayload = JSON.stringify({
      id: 'evt_test_topup_001',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_001',
          payment_status: 'paid',
          amount_total: 25000,
          currency: 'usd',
          metadata: {
            userId: me.id,
            asset: 'USD',
          },
        },
      },
    });

    // Invalid signature -> 400
    const badRes = await fetch(`${h.baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': 't=12345,v1=deadbeef',
      },
      body: eventPayload,
    });
    assert.equal(badRes.status, 400);

    // Valid signature -> credits 250.00 USD
    const sig = createStripeSignature(eventPayload, WEBHOOK_SECRET);
    const okRes = await fetch(`${h.baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': sig,
      },
      body: eventPayload,
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.duplicate, false);

    // Replay same event -> duplicate: true, balance still 250.00
    const dupRes = await fetch(`${h.baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': sig,
      },
      body: eventPayload,
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.duplicate, true);

    // /api/v3/wallet requires auth
    const unauth = await fetch(`${h.baseUrl}/api/v3/wallet`);
    assert.equal(unauth.status, 401);

    // Authenticated wallet read shows exactly 250.00 USD
    const walletRes = await fetch(`${h.baseUrl}/api/v3/wallet`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(walletRes.status, 200);
    const walletJson = await walletRes.json();
    assert.equal(walletJson.accounts.length, 1);
    assert.equal(walletJson.accounts[0].asset, 'USD');
    assert.equal(walletJson.accounts[0].balance, '250.00000000');

    // Transactions endpoint returns the single CREDIT entry
    const txRes = await fetch(`${h.baseUrl}/api/v3/wallet/transactions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(txRes.status, 200);
    const txJson = await txRes.json();
    assert.equal(txJson.transactions.length, 1);
    assert.equal(txJson.transactions[0].kind, 'CREDIT');
    assert.equal(txJson.transactions[0].referenceId, 'cs_test_001');

    // Top-up checkout session creation works
    const sessionRes = await fetch(`${h.baseUrl}/api/v3/wallet/topup-session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ amountUsd: 50, asset: 'USD' }),
    });
    assert.equal(sessionRes.status, 201);
    const sessionJson = await sessionRes.json();
    assert.equal(sessionJson.session.sessionId, 'cs_test_123');
    assert.equal(sessionJson.session.amount, '50.00');
  } finally {
    await h.close();
  }
});

test('Reconciliation worker processes UNKNOWN orders via runReconcileCycle', async () => {
  const repo = new InMemoryRepository();
  const user = await repo.upsertUserFromClaims({ issuer: ISSUER, subject: 'worker-user' });
  const { order } = await repo.createOrGetOrderIntent({
    userId: user.id,
    idempotencyKey: 'idem-worker-001',
    requestHash: 'hash-001',
    clientOrderId: 'nc_worker_001',
    symbol: 'BTCUSDT',
    side: 'BUY',
    type: 'MARKET',
    quoteOrderQty: '50',
    quantity: null,
    price: null,
  });
  await repo.updateOrderAfterExchange(order.id, { status: 'UNKNOWN' });

  const orderService = createOrderService({
    repo,
    binanceClient: {
      async querySpotOrder() {
        return { found: false, code: -2013 };
      },
    },
  });

  const count = await runReconcileCycle({ repo, orderService });
  assert.equal(count, 1);

  const updated = await repo.findOrderByIdForUser(order.id, user.id);
  assert.equal(updated.status, 'EXPIRED_UNSENT');
});
