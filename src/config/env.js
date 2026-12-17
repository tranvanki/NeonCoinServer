import 'dotenv/config';

const ALLOWED_BINANCE_REST_HOSTS = new Set(['testnet.binance.vision']);
const ALLOWED_BINANCE_WS_HOSTS = new Set(['ws-api.testnet.binance.vision']);

export function assertBinanceTestnetUrl(rawUrl, kind = 'REST') {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Binance ${kind} URL: ${rawUrl}`);
  }

  const host = parsed.hostname.toLowerCase();
  const allowed = kind === 'WS' ? ALLOWED_BINANCE_WS_HOSTS : ALLOWED_BINANCE_REST_HOSTS;
  if (!allowed.has(host)) {
    throw new Error(
      `SECURITY BLOCK: Mainnet or non-Testnet Binance host "${host}" is forbidden. Only Spot Testnet is allowed.`,
    );
  }
  return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
}

export function loadConfig(rawEnv = process.env, { requireSecrets = rawEnv.NODE_ENV !== 'test' } = {}) {
  if (requireSecrets) {
    for (const key of ['BINANCE_TESTNET_API_KEY', 'BINANCE_ED25519_PRIVATE_KEY']) {
      if (!rawEnv[key]) {
        throw new Error(`Missing ${key} in .env`);
      }
    }
  }

  const restUrl = assertBinanceTestnetUrl(
    rawEnv.BINANCE_TESTNET_REST_URL || 'https://testnet.binance.vision',
    'REST',
  );
  const wsUrl = assertBinanceTestnetUrl(
    rawEnv.BINANCE_TESTNET_WS_URL || 'wss://ws-api.testnet.binance.vision/ws-api/v3',
    'WS',
  );

  const oidcIssuer = (rawEnv.OIDC_ISSUER || 'http://localhost:8080/realms/neoncoin-local').replace(
    /\/+$/,
    '',
  );
  const oidcAudience = (rawEnv.OIDC_AUDIENCE || 'neoncoin-api').trim();
  const oidcJwksUri =
    rawEnv.OIDC_JWKS_URI || `${oidcIssuer}/protocol/openid-connect/certs`;

  return {
    port: Number(rawEnv.PORT) || 3000,
    host: rawEnv.HOST || '0.0.0.0',
    databaseUrl:
      rawEnv.DATABASE_URL || 'postgresql://neoncoin:neoncoin_dev@localhost:5432/neoncoin',
    oidc: {
      issuer: oidcIssuer,
      audience: oidcAudience,
      jwksUri: oidcJwksUri,
    },
    binance: {
      apiKey: rawEnv.BINANCE_TESTNET_API_KEY || '',
      privateKeyPem: (rawEnv.BINANCE_ED25519_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
      restUrl,
      wsUrl,
      timeoutMs: Number(rawEnv.BINANCE_TIMEOUT_MS) || 10_000,
    },
  };
}

export const config = loadConfig();
