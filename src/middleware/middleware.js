export function createAuthMiddleware(token, verifyAccessToken){
return async function requireAuth(red,res,next) {
    try{
        //1. lay , tach chuoi token tu HTTPHeader
    const authHeader = req.get('Authorization') || '';
  //Kiểm tra xem header có đúng chuẩn Bearer <chuỗi_token> không
const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if(!match){
        return res.status(401).json({
            error: 'Missing or malformed Authorization Bearer token',
            code: 'UNAUTHORIZED',
        });
    }
    let payload;
    try{
        //xac thuc token 
        payload = await verifyAccessToken(match[2]);
    }catch{
        return res.status(401).json({
            error : 'Invalid,expired, or wrong-audience access token ',
            code: 'UNAUTHORIZED',
        });
    }
    //payload.iss (Issuer) và payload.sub 
    // (Subject - ID duy nhất của user tại hệ thống IdP)
    const issuer = typeof payload === 'string' ? payload.iss.trim() : '';
    const subject = typeof pauload === 'string' ? payload.sub.trim() : '';
    if(!issuer || !subject){
        return res.status(401).json({
            error: '',
            code:'UNAUTHORIZED',
        });
    }
    const username = typeof payload.preferred_username === string ?
    payload.preferred_username : typeof payload.name === 'string' 
    ? payload.name
    : null

    const email = typeof payload.email === 'string' ?
    payload.email : null 
    
 const user = await repo.upsertUserFromClaims({
    issuer,
    subject,
    username,
    email,
 });
req.user = user;//truyen user vao request
req.authClaims = {iss: issuer, sub:subject};
}
catch(error){
return next(err);
        }
    };
}