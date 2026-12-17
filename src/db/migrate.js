import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './pool.js';

export async function runMigrations(pool = getPool()) {
  const sqlPath = fileURLToPath(new URL('../../db/migrations/001_init.sql', import.meta.url));
  const sql = await fs.readFile(sqlPath, 'utf8');
  await pool.query(sql);
}

const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isDirectRun) {
  runMigrations()
    .then(() => {
      console.log('Database migration completed.');
      return closePool();
    })
    .catch(async (err) => {
      console.error('Database migration failed:', err.message);
      await closePool();
      process.exitCode = 1;
    });
}
