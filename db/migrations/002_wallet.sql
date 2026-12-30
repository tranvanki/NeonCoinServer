CREATE TABLE IF NOT EXISTS wallet_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asset TEXT NOT NULL CHECK (asset ~ '^[A-Z0-9]{2,12}$'),
  balance NUMERIC(30, 8) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_wallet_accounts_user_asset UNIQUE (user_id, asset)
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_account_id UUID NOT NULL
    REFERENCES wallet_accounts(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('CREDIT', 'DEBIT')),
  amount NUMERIC(30, 8) NOT NULL CHECK (amount > 0),
  idempotency_key TEXT NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_wallet_transactions_account_idempotency
    UNIQUE (wallet_account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_account_created
  ON wallet_transactions (wallet_account_id, created_at DESC);