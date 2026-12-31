import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { HttpError } from '../middleware/errorHandler.js';

const DEFAULT_TOLERANCE_SECONDS = 300;

function parseStripeSignatureHeader(header) {
  if (typeof header !== 'string' || !header.trim()) {
    return null;
  }
  const parts = header.split(',');
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const [k, v] = part.split('=');
    const key = k?.trim();
    const val = v?.trim();
    if (key === 't' && val) timestamp = val;
    if (key === 'v1' && val) signatures.push(val);
  }
  if (!timestamp || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export function createStripeSignature(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const signedPayload = `${timestamp}.${payload}`;
  const digest = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

export function createStripeService({
  secretKey = config.stripe?.secretKey || '',
  webhookSecret = config.stripe?.webhookSecret || '',
  successUrl = config.stripe?.successUrl || 'http://localhost:3000/wallet?topup=success',
  cancelUrl = config.stripe?.cancelUrl || 'http://localhost:3000/wallet?topup=cancel',
  fetchImpl = globalThis.fetch,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
} = {}) {
  return {
    verifyWebhook(rawBody, signatureHeader, nowSeconds = Math.floor(Date.now() / 1000)) {
      if (!webhookSecret) {
        throw new HttpError(
          503,
          'Stripe webhook secret is not configured',
          'STRIPE_WEBHOOK_SECRET_MISSING',
        );
      }

      const parsed = parseStripeSignatureHeader(signatureHeader);
      if (!parsed) {
        throw new HttpError(400, 'Missing or malformed Stripe-Signature header', 'INVALID_SIGNATURE');
      }

      const ts = Number(parsed.timestamp);
      if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) {
        throw new HttpError(400, 'Stripe webhook timestamp outside tolerance', 'INVALID_SIGNATURE');
      }

      const bodyString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
      const expectedHex = crypto
        .createHmac('sha256', webhookSecret)
        .update(`${parsed.timestamp}.${bodyString}`, 'utf8')
        .digest('hex');
      const expectedBuf = Buffer.from(expectedHex, 'hex');

      const matched = parsed.signatures.some((sigHex) => {
        if (sigHex.length !== expectedHex.length || !/^[0-9a-f]+$/i.test(sigHex)) {
          return false;
        }
        return crypto.timingSafeEqual(expectedBuf, Buffer.from(sigHex, 'hex'));
      });

      if (!matched) {
        throw new HttpError(400, 'Invalid Stripe webhook signature', 'INVALID_SIGNATURE');
      }

      try {
        return JSON.parse(bodyString);
      } catch {
        throw new HttpError(400, 'Invalid JSON webhook payload', 'INVALID_WEBHOOK_PAYLOAD');
      }
    },

    async createTopUpCheckoutSession({ userId, amountUsd, asset = 'USD', idempotencyKey = null }) {
      if (!secretKey) {
        throw new HttpError(503, 'Stripe secret key is not configured', 'STRIPE_NOT_CONFIGURED');
      }

      const numericAmount = Number(amountUsd);
      if (!Number.isFinite(numericAmount) || numericAmount < 1 || numericAmount > 10000) {
        throw new HttpError(
          400,
          'amountUsd must be between 1 and 10000',
          'INVALID_TOPUP_AMOUNT',
        );
      }

      const unitAmountCents = Math.round(numericAmount * 100);
      const body = new URLSearchParams({
        mode: 'payment',
        success_url: successUrl,
        cancel_url: cancelUrl,
        client_reference_id: userId,
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': 'usd',
        'line_items[0][price_data][unit_amount]': String(unitAmountCents),
        'line_items[0][price_data][product_data][name]': `NeonCoin Wallet Top-Up (${asset})`,
        'metadata[userId]': userId,
        'metadata[asset]': asset,
        'metadata[amount]': (unitAmountCents / 100).toFixed(2),
      });

      const headers = {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      };
      if (idempotencyKey) {
        headers['Idempotency-Key'] = idempotencyKey;
      }

      const res = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers,
        body: body.toString(),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new HttpError(
          502,
          json?.error?.message || 'Failed to create Stripe Checkout Session',
          'STRIPE_UPSTREAM_ERROR',
        );
      }

      return {
        sessionId: json.id,
        url: json.url,
        amount: (unitAmountCents / 100).toFixed(2),
        currency: 'USD',
      };
    },
  };
}
