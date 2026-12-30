import crypto from 'node:crypto';
import { serializeOrder } from '../db/repository.js';
import { HttpError } from '../middleware/errorHandler.js';
import { createOidcJwtVerifier}  from '../middleware/auth.js';

const RECONCILABLE_STATUSES = new Set(['UNKNOWN', 'NEW', 'PARTIALLY_FILLED']);

function parsePositiveDecimal(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new HttpError(400, `${fieldName} must be a positive number`, 'INVALID_ORDER_PARAM');
  }
  return num.toFixed(8).replace(/\.?0+$/, '');
}

export function validateAndNormalizeOrderInput(body, rawIdempotencyKey) {
  const idempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    throw new HttpError(
      400,
      'Header Idempotency-Key is required (8 to 128 characters)',
      'INVALID_IDEMPOTENCY_KEY',
    );
  }

  const symbol = typeof body?.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{5,20}$/.test(symbol)) {
    throw new HttpError(400, 'Invalid symbol (expected e.g. BTCUSDT)', 'INVALID_ORDER_PARAM');
  }

  const side = typeof body?.side === 'string' ? body.side.trim().toUpperCase() : '';
  if (side !== 'BUY' && side !== 'SELL') {
    throw new HttpError(400, 'side must be BUY or SELL', 'INVALID_ORDER_PARAM');
  }

  const type = typeof body?.type === 'string' ? body.type.trim().toUpperCase() : '';
  if (type !== 'MARKET' && type !== 'LIMIT') {
    throw new HttpError(400, 'type must be MARKET or LIMIT', 'INVALID_ORDER_PARAM');
  }

  const hasQuote = body?.quoteOrderQty !== undefined && body?.quoteOrderQty !== null && body?.quoteOrderQty !== '';
  const hasQty = body?.quantity !== undefined && body?.quantity !== null && body?.quantity !== '';
  const hasPrice = body?.price !== undefined && body?.price !== null && body?.price !== '';

  let quoteOrderQty = null;
  let quantity = null;
  let price = null;

  if (type === 'MARKET' && side === 'BUY') {
    if (!hasQuote || hasQty || hasPrice) {
      throw new HttpError(
        400,
        'MARKET BUY requires quoteOrderQty and forbids quantity/price',
        'INVALID_ORDER_PARAM',
      );
    }
    quoteOrderQty = parsePositiveDecimal(body.quoteOrderQty, 'quoteOrderQty');
  } else if (type === 'MARKET' && side === 'SELL') {
    if (!hasQty || hasQuote || hasPrice) {
      throw new HttpError(
        400,
        'MARKET SELL requires quantity and forbids quoteOrderQty/price',
        'INVALID_ORDER_PARAM',
      );
    }
    quantity = parsePositiveDecimal(body.quantity,'${body.quantity}');
    // quantity = parsePositiveDecimal(body.quantity, 'quantity');
  } else {
    // LIMIT BUY hoặc LIMIT SELL
    if (!hasQty || !hasPrice || hasQuote) {
      throw new HttpError(
        400,
        'LIMIT order requires quantity and price, and forbids quoteOrderQty',
        'INVALID_ORDER_PARAM',
      );
    }
    quantity = parsePositiveDecimal(body.quantity, 'quantity');
    price = parsePositiveDecimal(body.price, 'price');
  }

  const canonicalPayload = JSON.stringify({
    symbol,
    side,
    type,
    quoteOrderQty,
    quantity,
    price,
  });
  const requestHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

  return {
    idempotencyKey,
    requestHash,
    symbol,
    side,
    type,
    quoteOrderQty,
    quantity,
    price,
  };
}

export function createOrderService({ repo, binanceClient }) {
  async function reconcileOrderIfNeeded(order, { swallowUpstreamErrors = false } = {}) {
    if (!order || !RECONCILABLE_STATUSES.has(order.status)) {
      return order;
    }

    try {
      const lookup = await binanceClient.querySpotOrder({
        symbol: order.symbol,
        exchangeOrderId: order.exchangeOrderId,
        origClientOrderId: order.clientOrderId,
      });

      const now = new Date();
      if (lookup.found && lookup.data) {
        const data = lookup.data;
        const updated = await repo.updateOrderAfterExchange(order.id, {
          status: String(data.status || order.status),
          exchangeOrderId: data.orderId ?? order.exchangeOrderId,
          executedQty: String(data.executedQty ?? order.executedQty ?? '0'),
          cummulativeQuoteQty: String(
            data.cummulativeQuoteQty ?? order.cummulativeQuoteQty ?? '0',
          ),
          errorCode: null,
          errorMessage: null,
          rawExchangeResponse: data,
          lastReconciledAt: now,
        });
        await repo.recordAuditEvent({
          userId: order.userId,
          orderId: order.id,
          action: 'ORDER_RECONCILE',
          outcome: updated.status,
          metadata: { exchangeOrderId: updated.exchangeOrderId },
        });
        return updated;
      }

      if (!lookup.found && lookup.code === -2013 && order.status === 'UNKNOWN') {
        const updated = await repo.updateOrderAfterExchange(order.id, {
          status: 'EXPIRED_UNSENT',
          errorCode: 'ORDER_NOT_ON_EXCHANGE',
          errorMessage:
            'Đối chiếu Binance Testnet: lệnh chưa từng được ghi nhận trên sàn (-2013). Bạn có thể tạo lệnh mới an toàn.',
          lastReconciledAt: now,
        });
        await repo.recordAuditEvent({
          userId: order.userId,
          orderId: order.id,
          action: 'ORDER_RECONCILE',
          outcome: 'EXPIRED_UNSENT',
          metadata: { code: -2013 },
        });
        return updated;
      }

      return order;
    } catch (err) {
      if (swallowUpstreamErrors) {
        return order;
      }
      throw new HttpError(
        502,
        `Không thể đối chiếu trạng thái lệnh với Binance Testnet: ${err.message}`,
        'RECONCILE_FAILED',
      );
    }
  }

  return {
    async submitOrder(userId, body, rawIdempotencyKey) {
      const normalized = validateAndNormalizeOrderInput(body, rawIdempotencyKey);
      const clientOrderId = `nc_${crypto.randomUUID().replace(/-/g, '')}`;

      const { created, order: intent } = await repo.createOrGetOrderIntent({
        userId,
        clientOrderId,
        ...normalized,
      });

      if (!created) {
        if (intent.requestHash !== normalized.requestHash) {
          throw new HttpError(
            409,
            'Idempotency-Key đã được dùng cho một lệnh có tham số khác.',
            'IDEMPOTENCY_CONFLICT',
          );
        }
        if (intent.status === 'PENDING_SUBMIT') {
          throw new HttpError(
            409,
            'Lệnh đang trong quá trình gửi lên Binance Testnet.',
            'ORDER_IN_PROGRESS',
          );
        }

        const reconciled = await reconcileOrderIfNeeded(intent, { swallowUpstreamErrors: true });
        return {
          httpStatus: 200,
          payload: {
            order: serializeOrder(reconciled),
            idempotentReplay: true,
          },
        };
      }

      try {
        const exchangeRes = await binanceClient.placeSpotOrder({
          symbol: normalized.symbol,
          side: normalized.side,
          type: normalized.type,
          quoteOrderQty: normalized.quoteOrderQty,
          quantity: normalized.quantity,
          price: normalized.price,
          newClientOrderId: intent.clientOrderId,
        });

        const saved = await repo.updateOrderAfterExchange(intent.id, {
          status: String(exchangeRes.status || 'FILLED'),
          exchangeOrderId: exchangeRes.orderId ?? null,
          executedQty: String(exchangeRes.executedQty ?? '0'),
          cummulativeQuoteQty: String(exchangeRes.cummulativeQuoteQty ?? '0'),
          errorCode: null,
          errorMessage: null,
          rawExchangeResponse: exchangeRes,
          lastReconciledAt: new Date(),
        });

        await repo.recordAuditEvent({
          userId,
          orderId: intent.id,
          action: 'ORDER_SUBMIT',
          outcome: saved.status,
          metadata: { symbol: saved.symbol, side: saved.side, type: saved.type },
        });

        return {
          httpStatus: 201,
          payload: {
            order: serializeOrder(saved),
            idempotentReplay: false,
          },
        };
      } catch (err) {
        if (err?.isExchangeRejection) {
          const rejected = await repo.updateOrderAfterExchange(intent.id, {
            status: 'REJECTED',
            errorCode: String(err.binanceCode ?? 'EXCHANGE_REJECTED'),
            errorMessage: err.binanceMsg || err.message,
          });
          await repo.recordAuditEvent({
            userId,
            orderId: intent.id,
            action: 'ORDER_SUBMIT',
            outcome: 'REJECTED',
            metadata: { code: err.binanceCode },
          });
          throw new HttpError(
            422,
            err.binanceMsg || err.message,
            'EXCHANGE_REJECTED',
            { order: serializeOrder(rejected) },
          );
        }

        const unknownOrder = await repo.updateOrderAfterExchange(intent.id, {
          status: 'UNKNOWN',
          errorCode: 'UPSTREAM_TIMEOUT',
          errorMessage:
            'Quá thời gian chờ phản hồi từ Binance Testnet. Cần đối chiếu trạng thái trước khi đặt lại.',
        });
        await repo.recordAuditEvent({
          userId,
          orderId: intent.id,
          action: 'ORDER_SUBMIT',
          outcome: 'UNKNOWN_TIMEOUT',
        });

        throw new HttpError(
          504,
          'Không nhận được phản hồi kịp thời từ Binance Testnet. Lệnh đã lưu ở trạng thái UNKNOWN để đối chiếu an toàn.',
          'UPSTREAM_TIMEOUT',
          {
            reconcileRequired: true,
            order: serializeOrder(unknownOrder),
          },
        );
      }
    },

    async listOrders(userId, { limit = 30, offset = 0, symbol = null } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const normalizedSymbol =
        typeof symbol === 'string' && symbol.trim() ? symbol.trim().toUpperCase() : null;

      const orders = await repo.listOrdersForUser(userId, {
        limit: safeLimit,
        offset: safeOffset,
        symbol: normalizedSymbol,
      });

      let reconciledCount = 0;
      const result = [];
      for (const ord of orders) {
        if (RECONCILABLE_STATUSES.has(ord.status) && reconciledCount < 5) {
          reconciledCount += 1;
          result.push(await reconcileOrderIfNeeded(ord, { swallowUpstreamErrors: true }));
        } else {
          result.push(ord);
        }
      }

      return { orders: result.map(serializeOrder) };
    },

    async getOrderById(userId, orderId) {
      const order = await repo.findOrderByIdForUser(orderId, userId);
      if (!order) {
        throw new HttpError(404, 'Không tìm thấy lệnh giao dịch.', 'NOT_FOUND');
      }
      const reconciled = await reconcileOrderIfNeeded(order, { swallowUpstreamErrors: false });
      return { order: serializeOrder(reconciled) };
    },
  };
}
