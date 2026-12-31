CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE wallet_accounts
  ADD COLUMN IF NOT EXISTS locked_balance NUMERIC(30, 8) NOT NULL DEFAULT 0
  CHECK (locked_balance >= 0);

ALTER TABLE wallet_transactions
  ADD COLUMN IF NOT EXISTS entry_type TEXT NOT NULL DEFAULT 'POSTED'
    CHECK (entry_type IN ('POSTED', 'RESERVE', 'RELEASE', 'SETTLE_DEBIT', 'SETTLE_CREDIT')),
  ADD COLUMN IF NOT EXISTS balance_after NUMERIC(30, 8),
  ADD COLUMN IF NOT EXISTS locked_after NUMERIC(30, 8),
  ADD COLUMN IF NOT EXISTS reference_type TEXT,
  ADD COLUMN IF NOT EXISTS reference_id TEXT;

CREATE TABLE IF NOT EXISTS payment_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL DEFAULT 'stripe',
  external_event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  order_or_session_id TEXT,
  amount NUMERIC(30, 8),
  currency TEXT,
  status TEXT NOT NULL CHECK (status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payment_events_user
  ON payment_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_reconcile_queue
  ON orders (status, last_reconciled_at NULLS FIRST)
  WHERE status IN ('UNKNOWN', 'NEW', 'PARTIALLY_FILLED');
