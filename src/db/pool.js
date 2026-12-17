import pg from 'pg';
import { config } from '../config/env.js';

const { Pool } = pg;

let sharedPool = null;

export function getPool(connectionString = config.databaseUrl) {
  if (!sharedPool) {
    sharedPool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return sharedPool;
}

export async function closePool() {
  if (sharedPool) {
    await sharedPool.end();
    sharedPool = null;
  }
}
