# NeonCoin Server

Backend-for-Frontend (Node.js 22 + Express 5) cho ứng dụng Flutter **NeonCoin** trong môi trường phát triển cục bộ (\$0 budget):

- **Xác thực OIDC Stateless**: Kiểm tra chữ ký JWKS, `iss`, `aud = neoncoin-api` và `exp` của Bearer Access Token cấp bởi **Keycloak Local** (`realm: neoncoin-local`, public client `neoncoin-mobile` với PKCE `S256`). Danh tính lấy duy nhất từ `(iss, sub)`, không nhận `userId` từ request và không lưu mật khẩu người dùng.
- **PostgreSQL 16**: Lưu `users`, `watchlist_items`, `orders` và `audit_events` cô lập theo từng người dùng.
- **Ví Demo & Giao dịch Binance Spot Testnet**: Ký Ed25519 phía server để đọc số dư (`/api/v3/account`), đặt lệnh Market/Limit Mua/Bán kèm `Idempotency-Key` + `newClientOrderId`, và đối chiếu trạng thái lệnh (`origClientOrderId`) khi gặp timeout. Chốt chặn cứng từ chối mọi domain Mainnet.

## REST API

Chỉ `GET /` và `GET /health` mở công khai; endpoint `POST /buy` cũ đã bị gỡ bỏ. Mọi route `/api/v1/*` bắt buộc header `Authorization: Bearer <access_token>`:

| Method | Path | Mô tả |
| --- | --- | --- |
| `GET` | `/health` | Kiểm tra sống `{ "ok": true, "environment": "testnet" }` |
| `GET` | `/api/v1/me` | Trả thông tin người dùng nội bộ gắn với `(iss, sub)` |
| `GET` | `/api/v1/watchlist` | Danh sách CoinGecko `coinIds` người dùng đang theo dõi |
| `PUT` | `/api/v1/watchlist/:coinId` | Thêm coin vào watchlist (idempotent) |
| `DELETE` | `/api/v1/watchlist/:coinId` | Xóa coin khỏi watchlist |
| `GET` | `/api/v1/account/balances` | Đọc số dư Ví Demo trên Binance Spot Testnet (cần role `trader`) |
| `POST` | `/api/v1/orders` | Đặt lệnh Spot Testnet (cần role `trader` và header `Idempotency-Key`) |
| `GET` | `/api/v1/orders` | Lịch sử lệnh của người dùng (cần role `trader`) |
| `GET` | `/api/v1/orders/:id` | Chi tiết một lệnh và đối chiếu trực tiếp với Binance Testnet (cần role `trader`) |

Role được lưu trong `users.role`; tài khoản mới mặc định là `trader` để giữ nguyên luồng hiện tại. Tài khoản có role khác vẫn dùng được `/me` và watchlist, nhưng các API số dư/lệnh trả `403 FORBIDDEN`.

## Chạy Local (\$0 Stack)

1. Khởi chạy PostgreSQL 16 + Keycloak 26 (tự import realm `neoncoin-local` và 2 tài khoản mẫu `demo_alice` / `demo_bob`, mật khẩu `Demo@1234`):
   ```powershell
   docker compose up -d
   ```
2. Sao chép `.env.example` sang `.env` và điền `BINANCE_TESTNET_API_KEY` + `BINANCE_ED25519_PRIVATE_KEY` (tạo miễn phí tại `https://testnet.binance.vision`). Không commit `.env`; nếu khóa từng được đưa vào source/Git, hãy thu hồi chúng trên Binance Testnet và thay bằng khóa mới.
3. Cài đặt gói, chạy migration và khởi động server:
   ```powershell
   npm.cmd install
   npm.cmd run migrate
   npm.cmd run dev
   ```
4. Khi chạy với máy ảo/thiết bị Android qua ADB, ánh xạ cổng để giữ nguyên issuer `localhost`:
   ```powershell
   adb reverse tcp:8080 tcp:8080
   adb reverse tcp:3000 tcp:3000
   ```
5. Chạy bộ kiểm thử tự động:
   ```powershell
   npm.cmd test
   ```
