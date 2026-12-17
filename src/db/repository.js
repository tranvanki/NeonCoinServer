import crypto from 'node:crypto';

function mapUserRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    issuer: row.oidc_issuer,
    subject: row.oidc_subject,
    username: row.username ?? null,
    email: row.email ?? null,
    role: row.role,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function formatNullableDecimal(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

export function mapOrderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    clientOrderId: row.client_order_id,
    exchangeOrderId:
      row.exchange_order_id === null || row.exchange_order_id === undefined
        ? null
        : Number(row.exchange_order_id),
    symbol: row.symbol,
    side: row.side,
    type: row.type,
    status: row.status,
    quoteOrderQty: formatNullableDecimal(row.quote_order_qty),
    quantity: formatNullableDecimal(row.quantity),
    price: formatNullableDecimal(row.price),
    executedQty: String(row.executed_qty ?? '0'),
    cummulativeQuoteQty: String(row.cummulative_quote_qty ?? '0'),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    lastReconciledAt: row.last_reconciled_at
      ? new Date(row.last_reconciled_at).toISOString()
      : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function serializeOrder(order) {
  return {
    id: order.id,
    clientOrderId: order.clientOrderId,
    exchangeOrderId: order.exchangeOrderId,
    symbol: order.symbol,
    side: order.side,
    type: order.type,
    status: order.status,
    quoteOrderQty: order.quoteOrderQty,
    quantity: order.quantity,
    price: order.price,
    executedQty: order.executedQty,
    cummulativeQuoteQty: order.cummulativeQuoteQty,
    errorCode: order.errorCode,
    errorMessage: order.errorMessage,
    lastReconciledAt: order.lastReconciledAt,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export class PostgresRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async upsertUserFromClaims({ issuer, subject, username = null, email = null }) {
    const { rows } = await this.pool.query(
      `INSERT INTO users (oidc_issuer, oidc_subject, username, email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (oidc_issuer, oidc_subject)
       DO UPDATE SET
         username = COALESCE(EXCLUDED.username, users.username),
         email = COALESCE(EXCLUDED.email, users.email),
         updated_at = NOW()
       RETURNING *`,
      [issuer, subject, username, email],
    );
    return mapUserRow(rows[0]);
  }

  async listWatchlist(userId) {
    const { rows } = await this.pool.query(
      `SELECT coin_id, created_at
       FROM watchlist_items
       WHERE user_id = $1
       ORDER BY created_at ASC, coin_id ASC`,
      [userId],
    );
    return rows.map((r) => ({
      coinId: r.coin_id,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async addWatchlistCoin(userId, coinId) {
    await this.pool.query(
      `INSERT INTO watchlist_items (user_id, coin_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, coin_id) DO NOTHING`,
      [userId, coinId],
    );
    return { coinId, watching: true };
  }

  async removeWatchlistCoin(userId, coinId) {
    await this.pool.query(
      `DELETE FROM watchlist_items WHERE user_id = $1 AND coin_id = $2`,
      [userId, coinId],
    );
    return { coinId, watching: false };
  }

  async createOrGetOrderIntent({
    userId,
    idempotencyKey,
    requestHash,
    clientOrderId,
    symbol,
    side,
    type,
    quoteOrderQty,
    quantity,
    price,
  }) {
    const insertRes = await this.pool.query(
      `INSERT INTO orders (
         user_id, idempotency_key, request_hash, client_order_id,
         symbol, side, type, quote_order_qty, quantity, price, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING_SUBMIT')
       ON CONFLICT (user_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        userId,
        idempotencyKey,
        requestHash,
        clientOrderId,
        symbol,
        side,
        type,
        quoteOrderQty,
        quantity,
        price,
      ],
    );

    if (insertRes.rows.length > 0) {
      return { created: true, order: mapOrderRow(insertRes.rows[0]) };
    }

    const existingRes = await this.pool.query(
      `SELECT * FROM orders WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, idempotencyKey],
    );
    return { created: false, order: mapOrderRow(existingRes.rows[0]) };
  }

  async updateOrderAfterExchange(orderId, fields) {
    const {
      status,
      exchangeOrderId = null,
      executedQty = '0',
      cummulativeQuoteQty = '0',
      errorCode = null,
      errorMessage = null,
      rawExchangeResponse = null,
      lastReconciledAt = null,
    } = fields;

    const { rows } = await this.pool.query(
      `UPDATE orders
       SET status = $2,
           exchange_order_id = COALESCE($3, exchange_order_id),
           executed_qty = COALESCE($4, executed_qty),
           cummulative_quote_qty = COALESCE($5, cummulative_quote_qty),
           error_code = $6,
           error_message = $7,
           raw_exchange_response = COALESCE($8::jsonb, raw_exchange_response),
           last_reconciled_at = COALESCE($9, last_reconciled_at),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        orderId,
        status,
        exchangeOrderId,
        executedQty,
        cummulativeQuoteQty,
        errorCode,
        errorMessage,
        rawExchangeResponse ? JSON.stringify(rawExchangeResponse) : null,
        lastReconciledAt,
      ],
    );
    return mapOrderRow(rows[0]);
  }

  async findOrderByIdForUser(orderId, userId) {
    const { rows } = await this.pool.query(
      `SELECT * FROM orders WHERE id = $1 AND user_id = $2`,
      [orderId, userId],
    );
    return mapOrderRow(rows[0]);
  }

  async listOrdersForUser(userId, { limit = 30, offset = 0, symbol = null } = {}) {
    const params = [userId];
    let where = 'WHERE user_id = $1';
    if (symbol) {
      params.push(symbol);
      where += ` AND symbol = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await this.pool.query(
      `SELECT * FROM orders
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return rows.map(mapOrderRow);
  }

  async recordAuditEvent({ userId = null, orderId = null, action, outcome, metadata = null }) {
    await this.pool.query(
      `INSERT INTO audit_events (user_id, order_id, action, outcome, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [userId, orderId, action, outcome, metadata ? JSON.stringify(metadata) : null],
    );
  }
}

export class InMemoryRepository {
  constructor() {
    this.usersByIdentity = new Map();
    this.watchlistByUser = new Map();
    this.ordersById = new Map();
    this.orderIdByUserIdem = new Map();
    this.auditEvents = [];
  }

  async upsertUserFromClaims({ issuer, subject, username = null, email = null }) {
    const key = `${issuer}::${subject}`;
    const now = new Date().toISOString();
    const existing = this.usersByIdentity.get(key);
    if (existing) {
      existing.username = username ?? existing.username;
      existing.email = email ?? existing.email;
      existing.updatedAt = now;
      return { ...existing };
    }
    const created = {
      id: crypto.randomUUID(),
      issuer,
      subject,
      username,
      email,
      role: 'trader',
      createdAt: now,
      updatedAt: now,
    };
    this.usersByIdentity.set(key, created);
    return { ...created };
  }

  async listWatchlist(userId) {
    const map = this.watchlistByUser.get(userId);
    if (!map) return [];
    return Array.from(map.values()).map((item) => ({ ...item }));
  }

  async addWatchlistCoin(userId, coinId) {
    let map = this.watchlistByUser.get(userId);
    if (!map) {
      map = new Map();
      this.watchlistByUser.set(userId, map);
    }
    if (!map.has(coinId)) {
      map.set(coinId, { coinId, createdAt: new Date().toISOString() });
    }
    return { coinId, watching: true };
  }

  async removeWatchlistCoin(userId, coinId) {
    const map = this.watchlistByUser.get(userId);
    if (map) map.delete(coinId);
    return { coinId, watching: false };
  }

  async createOrGetOrderIntent({
    userId,
    idempotencyKey,
    requestHash,
    clientOrderId,
    symbol,
    side,
    type,
    quoteOrderQty,
    quantity,
    price,
  }) {
    const idemLookup = `${userId}::${idempotencyKey}`;
    const existingId = this.orderIdByUserIdem.get(idemLookup);
    if (existingId) {
      return { created: false, order: { ...this.ordersById.get(existingId) } };
    }

    const now = new Date().toISOString();
    const order = {
      id: crypto.randomUUID(),
      userId,
      idempotencyKey,
      requestHash,
      clientOrderId,
      exchangeOrderId: null,
      symbol,
      side,
      type,
      status: 'PENDING_SUBMIT',
      quoteOrderQty: formatNullableDecimal(quoteOrderQty),
      quantity: formatNullableDecimal(quantity),
      price: formatNullableDecimal(price),
      executedQty: '0',
      cummulativeQuoteQty: '0',
      errorCode: null,
      errorMessage: null,
      lastReconciledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.ordersById.set(order.id, order);
    this.orderIdByUserIdem.set(idemLookup, order.id);
    return { created: true, order: { ...order } };
  }

  async updateOrderAfterExchange(orderId, fields) {
    const existing = this.ordersById.get(orderId);
    if (!existing) return null;
    const updated = {
      ...existing,
      status: fields.status,
      exchangeOrderId:
        fields.exchangeOrderId !== undefined && fields.exchangeOrderId !== null
          ? Number(fields.exchangeOrderId)
          : existing.exchangeOrderId,
      executedQty:
        fields.executedQty !== undefined && fields.executedQty !== null
          ? String(fields.executedQty)
          : existing.executedQty,
      cummulativeQuoteQty:
        fields.cummulativeQuoteQty !== undefined && fields.cummulativeQuoteQty !== null
          ? String(fields.cummulativeQuoteQty)
          : existing.cummulativeQuoteQty,
      errorCode: fields.errorCode ?? null,
      errorMessage: fields.errorMessage ?? null,
      lastReconciledAt: fields.lastReconciledAt
        ? new Date(fields.lastReconciledAt).toISOString()
        : existing.lastReconciledAt,
      updatedAt: new Date().toISOString(),
    };
    this.ordersById.set(orderId, updated);
    return { ...updated };
  }

  async findOrderByIdForUser(orderId, userId) {
    const order = this.ordersById.get(orderId);
    if (!order || order.userId !== userId) return null;
    return { ...order };
  }

  async listOrdersForUser(userId, { limit = 30, offset = 0, symbol = null } = {}) {
    const all = Array.from(this.ordersById.values())
      .filter((o) => o.userId === userId && (!symbol || o.symbol === symbol))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return all.slice(offset, offset + limit).map((o) => ({ ...o }));
  }

  async recordAuditEvent(event) {
    this.auditEvents.push({ ...event, createdAt: new Date().toISOString() });
  }
}
