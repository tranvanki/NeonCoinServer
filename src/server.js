import { createApp } from './app.js';
import { config } from './config/env.js';
import { runMigrations } from './db/migrate.js';

async function bootstrap() {
  try {
    //chay db
    await runMigrations();
  } catch (err) {
    console.warn(
      `[Warn] PostgreSQL migration skipped/failed at startup (${err.message}). Ensure Docker postgres is running.`,
    );
  }
//
  const app = createApp();
  app.listen(config.port, config.host, () => {
    console.log(
      `NeonCoin Server listening on http://${config.host}:${config.port} 
      (OIDC issuer: ${config.oidc.issuer}, Binance: ${config.binance.restUrl})`,
    );
  });
}

bootstrap();

