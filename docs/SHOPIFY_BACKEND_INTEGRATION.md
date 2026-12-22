# Multi-Tenant White-Label Shopify Backend Integration

## 1. Architecture & Workflow Overview

This integration allows each registered white-label tenant (`Tenants` on the `multitenant` architecture) to connect their own Shopify store via **Shopify App OAuth 2.0** without exposing Shopify API secrets or allowing cross-tenant store access.

### Provisioning Capability & Limitation Note

- **Connecting an Existing Shopify Store (Implemented):** Uses Shopify's official App OAuth 2.0 Authorization Code flow and Shopify Admin REST API (`shop.json`) to verify store ownership and store encrypted offline access tokens (`AES-256-GCM`).
- **Automatic Store Creation (Requires Shopify Partner Eligibility):** Standard Shopify Admin APIs and public App OAuth **cannot** programmatically create new Shopify merchant stores. Automated store creation requires an eligible **Shopify Partner Organization / Plus or Development Store provisioning workflow** with Partner API credentials (`SHOPIFY_PARTNER_ORG_ID`, `SHOPIFY_PARTNER_API_TOKEN`), which are **not configured** in this repository. Accordingly, `ShopifyService.getProvisioningCapability()` reports `mode: "oauth_connect_only"` (`store_creation_supported: false`), and white-label onboarding uses a **non-blocking OAuth 2.0 step** after or alongside tenant creation while merchants create stores manually in Shopify Partners / Shopify Signup if they do not already have one.

### Architecture Diagram

```mermaid
flowchart LR
    FE["White-label Frontend (Client/)"] -->|1. Register / Onboarding| REG["Backend Registration API (/platform/register or /platform/onboarding/step-d)"]
    REG -->|2. Create Tenant & Provision DB| TDB["Tenant Database & Master DB (tenants)"]
    FE -->|3. POST /api/whitelabel/shopify/connect| CONN["Backend Shopify Connect API"]
    CONN -->|4. Store hashed OAuth state & return Auth URL| TDB
    FE -->|5. Redirect merchant to authorize| OAUTH["Shopify OAuth (/admin/oauth/authorize)"]
    OAUTH -->|6. Redirect with code, shop, state, hmac| CB["Backend Callback (GET /api/whitelabel/shopify/callback)"]
    CB -->|7. Verify state & HMAC, exchange code for token + GET shop.json| SAPI["Shopify Admin API"]
    SAPI -->|8. Return access token + verified shop details| CB
    CB -->|9. Encrypt token (AES-256-GCM) & link shop_domain -> tenant_id| TDB
```

---

## 2. Registration & OAuth Flow

1. **White-label registration completes (non-blocking):**
   - `POST /platform/register` (`PlatformController.registerBusiness`) and `POST /platform/onboarding/step-d` (`WhiteLabelOnboardingController.onboardingStepD`) provision the tenant record (`tenants`) and dedicated database (`upfilly_tenant_<subdomain>`).
   - If `shopify_shop_domain` is optionally passed during signup and `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` are configured, registration initiates OAuth (`shopify.status = "pending_authorization"`, `authorization_url` returned). If omitted or unconfigured, registration still succeeds cleanly (`shopify_status = "not_connected"`).
2. **Initiate connection (`POST /api/whitelabel/shopify/connect`):**
   - Requires authenticated white-label tenant manager (`isAuthorized`, roles: `admin`, `super_admin`, `brand`, `white_lable`, `white_label`, `merchant`).
   - Normalizes and validates `<store>.myshopify.com`, checks duplicate/other-tenant ownership conflicts, generates a 24-byte random nonce + HMAC-signed `state`, stores SHA-256 `state_hash` in `whitelabel_shopify_oauth_states` (10-minute TTL), and returns `authorization_url`.
3. **Shopify OAuth callback (`GET /api/whitelabel/shopify/callback`):**
   - Public Shopify redirect endpoint (explicitly permitted in `config/policies.js` and `TENANT_AGNOSTIC_PATH_PREFIXES` in `api/middlewares/tenantResolver.js`).
   - Validates `state` signature + one-time atomic DB consumption (`status: "pending"` -> `"used"`), verifies Shopify callback `hmac` using `crypto.timingSafeEqual`, exchanges `code` for an offline access token, validates granted OAuth scopes, fetches `GET /admin/api/<version>/shop.json`, encrypts the token with AES-256-GCM, and saves the tenant association.

---

## 3. Environment Variables

Add the following to your server environment (never commit real secrets to git or `config/env/production.js`):

| Variable | Required | Default / Example | Description |
| --- | --- | --- | --- |
| `SHOPIFY_API_KEY` | Yes | `your_client_id` | Shopify Partner App API Key (Client ID) |
| `SHOPIFY_API_SECRET` | Yes | `your_client_secret` | Shopify Partner App API Secret (used for HMAC & state signing) |
| `SHOPIFY_SCOPES` | No | `read_products,read_orders` | Least-privilege comma-separated Shopify OAuth scopes |
| `SHOPIFY_API_VERSION` | No | `2025-01` | Shopify Admin REST API version |
| `SHOPIFY_CALLBACK_URL` | Recommended | `https://api.upfilly.com/api/whitelabel/shopify/callback` | HTTPS callback URL (falls back to `${BACK_WEB_URL}/api/whitelabel/shopify/callback`) |
| `SHOPIFY_TOKEN_ENCRYPTION_KEY` | Recommended | (fallback: `CRYPTO_SECREATE_KEY`) | Dedicated secret used to derive the 32-byte AES-256-GCM key |
| `SHOPIFY_OAUTH_STATE_TTL_MS` | No | `600000` | OAuth `state` expiration in milliseconds (default 10 min) |
| `SHOPIFY_PARTNER_ORG_ID` | Optional | Empty | Reserved for eligible Partner store-creation workflows |
| `SHOPIFY_PARTNER_API_TOKEN` | Optional | Empty | Reserved for eligible Partner store-creation workflows |

---

## 4. Shopify Partner App Configuration & Scopes

1. Open your **Shopify Partners Dashboard → Apps → Create app (Public / Custom Distribution as required)**.
2. Set **App URL** to your white-label portal / platform onboarding URL.
3. Add the exact **Allowed redirection URL(s)**:
   - Production: `https://api.upfilly.com/api/whitelabel/shopify/callback` (and/or your API domain, e.g. `https://upfillyapi.inonecall.org/api/whitelabel/shopify/callback`).
   - All externally accessible callback URLs must use **HTTPS**.
4. Copy **Client ID** → `SHOPIFY_API_KEY` and **Client Secret** → `SHOPIFY_API_SECRET`.
5. Configure least-privilege scopes (`read_products,read_orders`, expanding only when additional Shopify features are added).

---

## 5. Database Changes

### Collections in Master DB

1. **`whitelabel_shopify_stores`** (`api/models/WhiteLabelShopifyStores.js`)
   - Stores: `tenant_id`, `user_id`, `shop_domain`, `shopify_shop_id`, `shop_name`, `shop_email`, `primary_domain`, `currency`, `country_code`, `plan_name`, `merchant_id`, `connection_status` (`pending` | `connected` | `disconnected` | `error`), `encrypted_access_token` (`v1:<iv>:<authTag>:<cipher>`), `token_key_version`, `requested_scopes`, `granted_scopes`, `connected_at`, `last_synced_at`, `disconnected_at`, `isDeleted`.
   - **Indexes** (created idempotently by `ShopifyService.ensureShopifyIndexes`):
     - Partial unique index `{ shop_domain: 1 }` (`connection_status: 'connected', isDeleted: false`) — prevents a Shopify store from being connected to multiple tenants simultaneously.
     - Partial unique index `{ tenant_id: 1 }` (`connection_status: 'connected', isDeleted: false`) — prevents duplicate active connections for one tenant.
     - Secondary indexes on `{ tenant_id: 1, connection_status: 1 }` and `{ shopify_shop_id: 1 }`.

2. **`whitelabel_shopify_oauth_states`**
   - Stores single-use hashed state tokens: `state_hash` (unique index), `tenant_id`, `user_id`, `shop_domain`, `return_url`, `reconnect`, `requested_scopes`, `status` (`pending` | `used` | `superseded`), `expires_at` (MongoDB TTL index).

3. **`tenants`** (`api/models/Tenants.js`) & Tenant DB `settings` (`type: "shopify_store"`)
   - Safe summary metadata only (`shopify_connected`, `shopify_shop_domain`, `shopify_shop_id`, `shopify_status`, `shopify_connected_at`, `shopify_last_synced_at`). **Tokens are never stored on tenant or user documents.**

---

## 6. API Endpoints

### A. `POST /api/whitelabel/shopify/connect` (Authenticated)
- **Headers:** `Authorization: Bearer <jwt>`, optional `x-tenant-domain: <subdomain>`
- **Request Body:**
```json
{
  "shop_domain": "acme-store.myshopify.com",
  "return_url": "https://acme.upfilly.com/settings/integrations",
  "reconnect": false
}
```
- **200 Response:**
```json
{
  "success": true,
  "code": 200,
  "message": "Shopify authorization URL generated successfully.",
  "data": {
    "authorization_url": "https://acme-store.myshopify.com/admin/oauth/authorize?...",
    "shop_domain": "acme-store.myshopify.com",
    "state_expires_at": "2026-12-22T06:00:00.000Z",
    "scopes": ["read_products", "read_orders"],
    "provisioning_capability": {
      "store_creation_supported": false,
      "oauth_connection_supported": true,
      "mode": "oauth_connect_only"
    }
  }
}
```

### B. `GET /api/whitelabel/shopify/callback` (Shopify OAuth Redirect)
- **Query Params:** `code`, `shop`, `state`, `hmac` (or `error`, `error_description` on user cancel)
- Redirects to `return_url` (appending `shopify_status=connected`, `shop_domain`, `shopify_shop_id`) if provided, or returns **200 JSON** with sanitized store metadata (never returns tokens/secrets).

### C. `GET /api/whitelabel/shopify/status` (Authenticated)
- **200 Response (Connected):**
```json
{
  "success": true,
  "code": 200,
  "message": "Shopify connection status fetched successfully.",
  "data": {
    "connected": true,
    "status": "connected",
    "store": {
      "tenant_id": "6b2000000000000000000001",
      "shop_domain": "acme-store.myshopify.com",
      "shopify_shop_id": "5511223344",
      "shop_name": "Acme Store",
      "connection_status": "connected",
      "granted_scopes": ["read_products", "read_orders"]
    }
  }
}
```

### D. `DELETE /api/whitelabel/shopify/disconnect` (Authenticated)
- Disconnects only the caller's tenant connection, nulls out `encrypted_access_token`, updates `tenants` summary to `shopify_connected: false`, `shopify_status: "disconnected"`.

---

## 7. Error Handling

| Scenario | HTTP Code | `error_code` |
| --- | --- | --- |
| Invalid / non-myshopify domain | `400` | `INVALID_SHOP_DOMAIN` |
| User cancels Shopify OAuth | `400` | `OAUTH_CANCELLED` |
| Missing / invalid / tampered / expired / replayed state | `400` | `INVALID_STATE`, `EXPIRED_STATE`, `INVALID_OR_REUSED_STATE` |
| Invalid callback HMAC | `401` | `INVALID_HMAC` |
| Unauthenticated request | `401` | `UNAUTHORIZED` |
| Cross-tenant access or disallowed role | `403` | `CROSS_TENANT_FORBIDDEN`, `FORBIDDEN` |
| Insufficient granted Shopify scopes | `403` | `INSUFFICIENT_SCOPES` |
| Store already owned by another tenant / duplicate active store | `409` | `STORE_OWNED_BY_OTHER_TENANT`, `DUPLICATE_STORE_CONNECTION` |
| Shopify rate limit (`429`) | `429` | `SHOPIFY_RATE_LIMITED` |
| Shopify token/shop error or downtime | `502` / `503` | `TOKEN_EXCHANGE_FAILED`, `SHOP_FETCH_FAILED`, `SHOPIFY_UNAVAILABLE` |

---

## 8. Testing Instructions

Run the mocked integration & security test suite (uses Node built-ins + in-memory DB/HTTP mocks; makes no network calls to Shopify):

```bash
node test/shopify.integration.test.js
```

---

## 9. Production Deployment Checklist

1. Configure all required Shopify environment variables (`SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_CALLBACK_URL`, `SHOPIFY_TOKEN_ENCRYPTION_KEY`, `SHOPIFY_SCOPES`).
2. Ensure HTTPS is active on `SHOPIFY_CALLBACK_URL` and the exact URL is allowlisted in Shopify Partners Dashboard.
3. Verify MongoDB user permissions allow index creation on `whitelabel_shopify_stores` and `whitelabel_shopify_oauth_states` in the master database.
4. Keep `NODE_ENV=production` so non-HTTPS callbacks and debug tenant override headers are rejected.
