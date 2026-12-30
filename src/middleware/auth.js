import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config/env.js';
//ham xac thuc JWT tu App truyen vao
//kiểm tra xem chuỗi token co hop le ko
export function createOidcJwtVerifier({
    // định danh của bên cấp token
    issuer = config.oidc.issuer,
    //Mã định danh của chính Backend
    audience = config.oidc.audience,//chặn trường hợp hacker lấy token của một App khác 
   //Endpoint công khai của IdP chứa danh sách Public Key
    jwksUri = config.oidc.jwksUri,
    //Tham số tùy chọn dùng khi chạy Unit Test 
    jwks = null,
} = {}) {
    //Luu tru bo public key da tai ve 
    //library jose tu dong cache = createRemoteJWKSet
    const keySet = jwks || createRemoteJWKSet(new URL(jwksUri));
   //Tra ve verifyAccessToken(token)
   //Nhận vào chuỗi token thô
   //Gọi hàm jwtVerify(token, keySet, { issuer, audience }) của thư viện jose
   //jwtVerify kiểm tra cấu trúc JWT
   //          đối chiếu chữ ký điện tử với keySet
   //          kiểm tra hạn sử dụng (exp)
   //          kiểm tra khớp issuer + audience
    return async function verifyAccessToken(token){
        const {payload} = await jwtVerify(token,keySet,{
            issuer,
            audience,
            
        });
        //Nếu hợp lệ, trả về payload
        return payload;
    }
}
