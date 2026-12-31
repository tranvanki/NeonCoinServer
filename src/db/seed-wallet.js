import { config } from '../config/env.js';
import { closePool, getPool } from './pool.js';

const url = new URL(config.databaseUrl);
if (process.env.NODE_ENV === 'production' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search) {
  throw new Error('Wallet fixtures require a local development database.');
}

const issuer = 'https://wallet-seed.invalid';

async function seed() {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const users = await client.query(`
      INSERT INTO users (oidc_issuer, oidc_subject, username, email)
      SELECT $1, name, name, name || '@example.invalid'
      FROM (
        SELECT 'mock_' || lpad(n::text, 4, '0') AS name
        FROM generate_series(1, 1000) AS series(n)
      ) AS fixtures
      ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING
    `, [issuer]);

    // Keep balances at zero so they agree with the empty transaction history.
    const wallets = await client.query(`
      INSERT INTO wallet_accounts (user_id, asset)
      SELECT u.id, (ARRAY['BTC', 'ETH', 'USDT', 'SOL', 'BNB'])[1 + (n - 1) % 5]
      FROM generate_series(1, 100) AS series(n)
      JOIN users u ON u.oidc_issuer = $1
        AND u.oidc_subject = 'mock_' || lpad(n::text, 4, '0')
      ON CONFLICT (user_id, asset) DO NOTHING
    `, [issuer]);
    await client.query('COMMIT');
    console.log(`Inserted ${users.rowCount} users and ${wallets.rowCount} wallet accounts.`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

await seed().finally(closePool);
