# NeonCoin Server: Low-Level System Design

## 1. Scope

NeonCoin Server is an Express backend-for-frontend for the mobile client. It validates Keycloak-issued access tokens, provides per-user watchlists and order history, and proxies balance/order operations to Binance Spot Testnet using server-held credentials.

Authentication is stateless at the API boundary: each protected request carries a Bearer access token that the server verifies locally using the identity provider's JWKS. The server does not keep login sessions or token state. PostgreSQL still stores the user's internal profile and application data.

## 2. System context

```mermaid
flowchart LR
    Client[Flutter client]
    API[NeonCoin Express API]
    KC[Keycloak OIDC realm]
    JWKS[Keycloak JWKS endpoint]
    DB[(PostgreSQL)]
    Binance[Binance Spot Testnet]

    Client -->|OIDC login / PKCE| KC
    Client -->|Bearer access token| API
    API -->|Fetch/cache signing keys| JWKS
    API -->|User, watchlist, orders, audit| DB
    API -->|Signed Testnet requests| Binance
```

### Main components

| Component | Responsibility |
| --- | --- |
| Express app | Public health/static routes, JSON parsing, API router, not-found and error handling |
| OIDC verifier | Verify token signature against JWKS and enforce configured issuer and audience |
| Authentication middleware | Require Bearer token, validate identity claims, resolve/upsert the internal user |
| API router | Expose authenticated user, watchlist, balance, and order endpoints |
| PostgreSQL repository | Persist user identity, watchlist items, orders, and audit events |
| Order service | Validate requests, enforce idempotency, persist order intent, submit/reconcile with exchange |
| Binance client | Enforce Testnet-only host, sign requests with Ed25519, apply timeouts, parse exchange results |

## 3. Runtime and request pipeline

The server creates a shared PostgreSQL pool, repository, Binance client, OIDC verifier, order service, and Express app. The HTTP pipeline is:

1. Disable the `X-Powered-By` response header.
2. Parse JSON request bodies with a 64 KB limit.
3. Serve `GET /` and public `GET /health`.
4. Route `/api/v1/*` through authentication middleware before endpoint handlers.
5. Return JSON 404 responses for unknown paths and JSON errors through the final error handler.

The server attempts the SQL migration on startup but currently logs a warning and continues listening if migration fails. A deployment should separately gate traffic on database readiness.

## 4. Stateless authentication design

### Token acquisition

The mobile client authenticates with the `neoncoin-local` Keycloak realm using OIDC Authorization Code + PKCE (`S256`) and sends the resulting access token on API calls:

```http
Authorization: Bearer <access_token>
```

The local realm configures the `neoncoin-api` audience. Its access token lifespan is 900 seconds. These are development settings; production realm/client settings must be configured independently.

### Validation and identity resolution

For every request under `/api/v1`:

1. Read and parse the `Authorization` header. Missing or malformed Bearer credentials return `401 UNAUTHORIZED`.
2. Verify the JWT signature using the configured remote JWKS, and require the configured `iss` and `aud`. The JWT library validates registered time claims such as `exp`; invalid, expired, wrong-issuer, wrong-audience, or invalid-signature tokens return `401`.
3. Require non-empty string `iss` and `sub` claims. Missing identity claims return `401`.
4. Treat `(iss, sub)` as the sole identity key. Optional `preferred_username` (falling back to `name`) and `email` are profile attributes only.
5. Upsert the matching row in `users` using the unique `(oidc_issuer, oidc_subject)` constraint.
6. Attach the resolved internal user to `req.user` and the validated identity pair to `req.authClaims`, then continue to the route.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant K as Keycloak JWKS
    participant D as PostgreSQL
    C->>A: Request + Authorization: Bearer JWT
    A->>A: Parse Bearer token
    A->>K: Resolve signing key (cached remote JWKS)
    K-->>A: Public signing key
    A->>A: Verify signature, issuer, audience, expiry
    A->>A: Require iss and sub
    A->>D: Upsert user by (iss, sub)
    D-->>A: Internal user record
    A->>A: Attach req.user / req.authClaims
    A-->>C: Protected endpoint response
```

### Stateless properties and boundaries

- No server-side login session, access-token table, or per-request introspection call is used.
- JWKS may be cached by the verifier; this is public key material, not user session state.
- The database lookup/upsert persists the application's user profile, not the bearer token.
- API identity is never accepted from a request body, query parameter, or client-supplied user ID.
- A valid token is accepted until it expires, subject to key availability/rotation and the configured issuer/audience. There is no per-user token-revocation lookup in the current API.
- Authentication is distinct from authorization. Every `/api/v1` request is authenticated; balance and order routes additionally require the persisted `trader` role. The database role defaults to `trader` to preserve current account behavior.

### Logout behavior and limits

- **Client behavior:** Mobile logout calls Keycloak end-session with the ID token and post-logout redirect, then clears saved tokens and account-scoped local data. A Keycloak end-session error is logged, but does not prevent local logout.
- **Failure mode:** Secure-storage deletion errors are also logged but not returned to the logout flow. The app can therefore show a signed-out state while a token remains on the device and is restored on a later launch.
- **Backend behavior:** There is no logout or token-revocation endpoint, and the API does not store active sessions or access tokens. Mobile logout does not invalidate tokens already issued.
- **Business impact:** The user can leave the authenticated app state without ending the Keycloak browser SSO session. The API may continue accepting an otherwise valid token until expiry. The checked-in local realm sets a 900-second access-token lifetime; production lifetime depends on its Keycloak configuration. Logout also does not delete or disable either user account.
- **Operational check:** If the app shows signed out but the next login does not request credentials, check the Keycloak end-session result and the deployed post-logout redirect configuration. Report local logout and identity-provider logout as separate outcomes.

### Authentication failure behavior

| Condition | Result |
| --- | --- |
| Missing or malformed Bearer header | `401`, `UNAUTHORIZED` |
| Invalid signature, expired token, wrong issuer/audience | `401`, `UNAUTHORIZED` |
| Missing `iss` or `sub` | `401`, `UNAUTHORIZED` |
| Authenticated user lacks the required `trader` role | `403`, `FORBIDDEN` |
| Repository or unexpected middleware failure | Forward to the shared error handler |

The verifier failure response deliberately does not disclose cryptographic or token-validation details.

## 5. API surface

Only the health and static landing routes are public. All listed `/api/v1` routes require a verified access token.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness response |
| `GET` | `/api/v1/me` | Return the authenticated internal user profile |
| `GET` | `/api/v1/watchlist` | List the authenticated user's watchlist |
| `PUT` | `/api/v1/watchlist/:coinId` | Add a coin idempotently |
| `DELETE` | `/api/v1/watchlist/:coinId` | Remove a coin |
| `GET` | `/api/v1/account/balances` | Read Testnet balances; requires `trader` role |
| `POST` | `/api/v1/orders` | Submit a Testnet order; requires `trader` role and `Idempotency-Key` |
| `GET` | `/api/v1/orders` | List the authenticated user's orders; requires `trader` role |
| `GET` | `/api/v1/orders/:id` | Read and reconcile one of the authenticated user's orders; requires `trader` role |

## 6. Persistence model

- `users`: internal UUID and OIDC identity, unique on `(oidc_issuer, oidc_subject)`.
- `watchlist_items`: `(user_id, coin_id)` primary key ensures one item per user and isolates records by user.
- `orders`: stores normalized order intent and exchange status. `(user_id, idempotency_key)` is unique; `client_order_id` is globally unique.
- `audit_events`: append-oriented record of order submit/reconcile outcomes.

Queries that read or mutate user-owned data include the authenticated internal `user_id`. In particular, order detail lookup filters on both order ID and user ID; an order belonging to another user is returned as not found.

## 7. Order submit and recovery flow

1. Normalize and validate symbol, side, type, quantity/price fields, and the 8–128 character idempotency key.
2. Calculate a SHA-256 hash from the canonical order parameters.
3. Insert a `PENDING_SUBMIT` order intent. A repeated key for the same user:
   - with a different request hash returns `409 IDEMPOTENCY_CONFLICT`;
   - while the first request is pending returns `409 ORDER_IN_PROGRESS`;
   - after completion returns the stored order as an idempotent replay, without resubmitting.
4. Submit the order to Binance Testnet with the persisted `client_order_id`.
5. Persist the exchange result and audit event. Exchange rejection becomes `REJECTED`; an ambiguous timeout becomes `UNKNOWN` and returns `504` with reconciliation required.
6. Reconcile unresolved orders using `origClientOrderId`. A found exchange order updates the stored status; a confirmed `-2013` for an `UNKNOWN` order marks it `EXPIRED_UNSENT`.

The Binance client rejects non-Testnet hostnames and signs exchange requests server-side. The client never receives the API secret/private key.

## 8. Data ownership and security invariants

- The authenticated `(iss, sub)` pair is the source of identity; never trust a submitted `userId`.
- Every user-owned database operation is scoped by the internal `user_id`.
- The API accepts only configured issuer/audience tokens and requires a valid signature and expiry.
- Exchange requests are restricted to Binance Spot Testnet.
- Idempotency state is persisted before an exchange submission so retries do not blindly create duplicate orders.
- Production deployment must use TLS, non-demo Keycloak credentials, protected secrets, database network isolation, and appropriate API/identity-provider rate limits. The checked-in realm and Compose settings are for local development only.

## 9. Operational follow-ups

- Add readiness checks that fail traffic when PostgreSQL or required configuration is unavailable; startup currently continues after migration failure.
- Add rate limits at the API edge and configure Keycloak brute-force protections for deployed environments.
- Pin and regularly update runtime/container images, and verify the actual deployed Node.js patch version.
- Assign non-trader roles through a trusted administrative process when read-only or other permission tiers are needed; do not accept roles from client-controlled claims or request fields.
- Confirm whether product logout means local sign-out, Keycloak SSO termination, or immediate access-token revocation. The current API supports the first through the mobile client; it does not provide immediate token revocation. Select and document a revocation strategy before promising immediate invalidation.
