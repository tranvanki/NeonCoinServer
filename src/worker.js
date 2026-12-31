import { getPool, closePool } from './db/pool.js';
import { PostgresRepository } from './db/repository.js';
import { createBinanceClient } from './services/binance.service.js';
import { createOrderService } from './services/order.service.js';

const POLL_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS) || 20_000;
const BATCH_SIZE = Number(process.env.RECONCILE_BATCH_SIZE) || 20;

async function runReconcileCycle({ repo, orderService }) {
  const pending = await repo.listOrdersPendingReconcile(BATCH_SIZE);
  let reconciled = 0;
  for (const order of pending) {
    await orderService.reconcileOrderIfNeeded(order, { swallowUpstreamErrors: true });
    reconciled += 1;
  }
  return reconciled;
}

async function startWorker() {
  const repo = new PostgresRepository(getPool());
  const binanceClient = createBinanceClient();
  const orderService = createOrderService({ repo, binanceClient });

  let running = true;
  let timer = null;

  const stop = async (signal) => {
    if (!running) return;
    running = false;
    if (timer) clearTimeout(timer);
    console.log(`[Worker] Received ${signal}, shutting down...`);
    await closePool();
    process.exit(0);
  };

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  console.log(`[Worker] Reconciliation worker started (interval=${POLL_INTERVAL_MS}ms)`);

  async function loop() {
    if (!running) return;
    try {
      const count = await runReconcileCycle({ repo, orderService });
      if (count > 0) {
        console.log(`[Worker] Reconciled ${count} pending order(s)`);
      }
    } catch (err) {
      console.error(`[Worker] Reconciliation cycle error: ${err.message}`);
    } finally {
      if (running) {
        timer = setTimeout(loop, POLL_INTERVAL_MS);
      }
    }
  }

  loop();
}

export { runReconcileCycle };

const isDirectRun =
  process.argv[1] && new URL(import.meta.url).pathname.toLowerCase().endsWith(
    process.argv[1].replace(/\\/g, '/').toLowerCase(),
  );

if (isDirectRun) {
  startWorker();
}
