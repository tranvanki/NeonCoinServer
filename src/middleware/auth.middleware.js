import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config/env.js';

export function createOidcJwtVerifier({
  issuer = config.oidc.issuer,
  audience = config.oidc.audience,
  jwksUri = config.oidc.jwksUri,
  jwks = null,
} = {}) {
  const keySet = jwks || createRemoteJWKSet(new URL(jwksUri));
  return async function verifyAccessToken(token) {
    const { payload } = await jwtVerify(token, keySet, {
      issuer,
      audience,
    });
    return payload;
  };
}

export function createAuthMiddleware({ repo, verifyAccessToken }) {
  return async function requireAuth(req, res, next) {
    try {
      const authHeader = req.get('Authorization') || '';
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (!match) {
        return res.status(401).json({
          error: 'Missing or malformed Authorization Bearer token',
          code: 'UNAUTHORIZED',
        });
      }

      let payload;
      try {
        payload = await verifyAccessToken(match[1]);
      } catch {
        return res.status(401).json({
          error: 'Invalid, expired, or wrong-audience access token',
          code: 'UNAUTHORIZED',
        });
      }

      const issuer = typeof payload.iss === 'string' ? payload.iss.trim() : '';
      const subject = typeof payload.sub === 'string' ? payload.sub.trim() : '';
      if (!issuer || !subject) {
        return res.status(401).json({
          error: 'Token is missing required OIDC (iss, sub) identity claims',
          code: 'UNAUTHORIZED',
        });
      }

      const username =
        typeof payload.preferred_username === 'string'
          ? payload.preferred_username
          : typeof payload.name === 'string'
            ? payload.name
            : null;
      const email = typeof payload.email === 'string' ? payload.email : null;

      // Danh tính chỉ lấy từ cặp (iss, sub) đã xác thực chữ ký JWKS, tuyệt đối không lấy userId từ request.
      const user = await repo.upsertUserFromClaims({
        issuer,
        subject,
        username,
        email,
      });

      req.user = user;
      req.authClaims = { iss: issuer, sub: subject };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
