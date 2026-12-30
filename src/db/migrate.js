import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './pool.js';

const MIGRATION_FILES = ['001_init.sql', '002_wallet.sql'];

export async function runMigrations(pool = getPool()) {
  for (const filename of MIGRATION_FILES) {
    const sqlPath = fileURLToPath(
      new URL(`../../db/migrations/${filename}`, import.meta.url),
    );
    const sql = await fs.readFile(sqlPath, 'utf8');
    await pool.query(sql);
  }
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
