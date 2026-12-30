// import { createRemoteJWKSet, jwtVerify } from 'jose';
// import { config } from '../config/env.js';

// import { createOidcVerifier } from './auth.js';
//ham toan middleware: check header cua token => check authorize
export function createAuthMiddleware({ repo, verifyAccessToken }) {
  //repo: Tầng Repository giao tiếp với Database
  //verifyAccessToken: Hàm kiểm tra token
  return async function requireAuth(req, res, next) {//ham factory 
    try {
  //1. Lấy và tách chuỗi Token từ HTTP Header:

      const authHeader = req.get('Authorization') || '';
  //Kiểm tra xem header có đúng chuẩn Bearer <chuỗi_token> không
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (!match) {
        return res.status(401).json({
          error: 'Missing or malformed Authorization Bearer token',
          code: 'UNAUTHORIZED',
        });
      }
 
      let payload;
      try {
        //xac thuc token 
        payload = await verifyAccessToken(match[1]);
      } catch {
        return res.status(401).json({
          error: 'Invalid, expired, or wrong-audience access token',
          code: 'UNAUTHORIZED',
        });
      }
//kiem tra dinh danh bat buoc:OIDC Claims
//Issuer +payload.sub (Subject - ID duy nhất của user tại hệ thống IdP
//Nếu token thiếu 1 trong 2 trường này -> token không đủ  định danh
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
