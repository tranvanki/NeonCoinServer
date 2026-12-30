import crypto from 'node:crypto';
import { config } from '../config/env.js';

export function buildSortedQuery(params) {
  return Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
    .join('&');
}

export function signPayloadEd25519(payload, privateKeyPem = config.binance.privateKeyPem) {
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(privateKeyPem);
  } catch {
    throw new Error(
      'Invalid BINANCE_ED25519_PRIVATE_KEY. Use a PKCS#8 PEM-formatted Ed25519 private key.',
    );
  }


  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('BINANCE_ED25519_PRIVATE_KEY must contain an Ed25519 private key.');
  }

  return crypto.sign(null, Buffer.from(payload), privateKey).toString('base64');
}

export function signParams(params, privateKeyPem = config.binance.privateKeyPem) {
  const payload = buildSortedQuery(params);
  return signPayloadEd25519(payload, privateKeyPem);
}
