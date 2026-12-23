# Upfilly White-Label Shopify App Integration

## 1. Business Requirement & Integration Overview

Each Upfilly white-label client already owns and operates their own Shopify store. Upfilly acts as the backend integration layer connecting each existing client Shopify store (`<store>.myshopify.com`) to its dedicated Upfilly white-label tenant via **Shopify OAuth 2.0** and the **Shopify Admin REST API**.

### Key Boundaries
- **Does NOT create Shopify stores**, merchant accounts, or Partner development stores (`ShopifyService.getProvisioningCapability()` reports `store_creation_supported: false`, `mode: "oauth_connect_only"`).
- **Maintains strict multi-tenant isolation** so each tenant connects its own store independently with AES-256-GCM encrypted credentials and tenant-scoped synchronized records.
- **Never exposes Shopify secrets or access tokens** to frontend (`Client/`) or Super Admin API responses.

---

## 2. Architecture Diagram

```mermaid
flowchart LR
    UC["Upfilly Client"] -->|"1. Connect Store / Trigger Sync"| UB["Upfilly Backend (Sails.js API)"]
    UB -->|"2. Redirect w/ Signed State & Scopes"| SO["Shopify OAuth (/admin/oauth/authorize)"]
    SO -->|"3. Merchant Approves App"| ECS["Existing Client Shopify Store (<store>.myshopify.com)"]
    ECS -->|"4. OAuth Callback (code, shop, hmac, state)"| UB
    UB -->|"5. Exchange Code + Sync / Register Webhooks"| SAPI["Shopify Admin API"]
    SAPI -->|"6. Store Metadata, Products, Orders & Webhooks"| UB
    UB -->|"7. Encrypt Token (AES-256-GCM) & Store Tenant Data"| UDB["Upfilly Database (MongoDB)"]
```

---

## 3. OAuth Connection Workflow

1. Merchant logs into their Upfilly white-label tenant account.
2. Merchant submits their existing Shopify store domain (e.g., `client-store.myshopify.com`) to `POST /api/shopify/connect` (or `POST /api/whitelabel/shopify/connect`).
3. Backend authenticates the user (`isAuthorized`), verifies tenant ownership and allowed store-manager role, and normalizes/validates `<store>.myshopify.com` (rejecting non-HTTPS, IP literals, ports, paths, or malformed domains).
4. Backend checks active ownership conflicts (preventing another tenant from hijacking an already-connected store and preventing unintended overwrites unless `reconnect=true`).
5. Backend generates a 24-byte cryptographic nonce + timestamp, signs it with HMAC-SHA256 (`SHOPIFY_API_SECRET`), stores only its SHA-256 hash (`state_hash`) in `whitelabel_shopify_oauth_states` (10-minute TTL), and returns `authorization_url`.
6. Merchant approves permissions on Shopify. Shopify redirects to `GET /api/shopify/callback` (or `/api/whitelabel/shopify/callback`).
7. Callback verifies:
   - OAuth `state` HMAC signature and atomic one-time DB consumption (`status: "pending"` → `"used"`).
   - Shopify callback `hmac` query parameter using `crypto.timingSafeEqual`.
8. Backend exchanges `code` at `POST https://<shop>/admin/oauth/access_token` for an offline access token, validates granted scopes against `SHOPIFY_SCOPES`, and verifies store details via `GET /admin/api/<version>/shop.json`.
9. Backend encrypts the access token using **AES-256-GCM** (`v1:<iv>:<authTag>:<ciphertext>`), saves the store connection in `whitelabel_shopify_stores`, and updates non-secret summary fields on `tenants` and the tenant DB `settings` collection (`type: "shopify_store"`).

> White-label registration endpoints (`POST /platform/register` and `POST /platform/onboarding/step-d`) also invoke non-blocking `ShopifyService.prepareOnboardingShopifyConnection()` so optional OAuth initiation never blocks tenant provisioning.

---

## 4. API Endpoint Documentation

Both `/api/shopify/*` and `/api/whitelabel/shopify/*` routes map to `WhiteLabelShopifyController`:

### A. Initiate Connection (Authenticated)
- `POST /api/shopify/connect` (alias: `POST /api/whitelabel/shopify/connect`)
- **Headers:** `Authorization: Bearer <jwt>`, `x-tenant-domain: <subdomain>`
- **Body:**
```json
{
  "shop": "client-store.myshopify.com",
  "return_url": "https://brand.upfilly.com/integrations/shopify",
  "reconnect": false
}
```
- **Response (`200`):** `{ success: true, data: { authorization_url, shop_domain, state_expires_at, scopes, provisioning_capability } }`

### B. OAuth Callback (Public Shopify Redirect)
- `GET /api/shopify/callback` (alias: `GET /api/whitelabel/shopify/callback`)
- Validates state + HMAC, completes token exchange & store verification, and redirects to `return_url` (with `shopify_status=connected`, `shop_domain`, `shopify_shop_id`) or returns sanitized `200` JSON.

### C. Connection Status (Authenticated)
- `GET /api/shopify/status` (alias: `GET /api/whitelabel/shopify/status`)
- **Response (`200`):** Returns `{ connected, status, ui_state, reauthorization_required, store, product_count, order_count, sync_status, tracking_status, scope_status, provisioning_capability }`.
- Supported `ui_state` values for Frontend Dashboard: `disconnected`, `connected`, `reauthorization_required`, `sync_in_progress`, `sync_completed`, `sync_failed`.

### D. Disconnect Store (Authenticated)
- `DELETE /api/shopify/disconnect` (alias: `DELETE /api/whitelabel/shopify/disconnect`)
- Marks the caller tenant's active connection `disconnected`, nulls `encrypted_access_token`, and clears tenant summary connection metadata.

### E. Synchronization & Product/Order Endpoints (Authenticated, Tenant-Scoped)
- `POST /api/shopify/sync` (alias: `/api/whitelabel/shopify/sync`) — Unified sync (`scope: "all" | "products" | "orders"`, `background: true | false`). Returns `202` with `job_id` when queued in background, or `200` when completed synchronously.
- `GET /api/shopify/sync-status` (alias: `/api/whitelabel/shopify/sync-status`) — Returns `sync_status`, `reauthorization_required`, `last_synced_at`, `last_error`, `product_count`, `order_count`, and `recent_jobs`.
- `POST /api/shopify/sync/products` & `POST /api/shopify/sync/orders` — Dedicated product/order sync triggers.
- `GET /api/shopify/products` — Paginated tenant-scoped synced Shopify catalog (`page`, `count`, `search`).
- `GET /api/shopify/orders` — Paginated tenant-scoped synced orders (`page`, `count`, `financial_status`).

### F. Tracking Integration Endpoints
- `POST /api/shopify/tracking/events` (alias: `/api/whitelabel/shopify/tracking/events`, Public storefront-capable or authenticated) — Records `product_viewed`, `add_to_cart`, `checkout_initiated`, `purchase_completed` idempotently using `event_id` / `idempotency_key`.
- `GET /api/shopify/tracking/status` (Authenticated) — Returns `tracking_enabled`, `last_event_at`, `total_events`, and per-event `event_counts`.
- `PUT /api/shopify/tracking/settings` (Authenticated) — Updates `{ tracking_enabled: true | false }`.

### G. Webhooks Registration & Receiver
- `POST /api/shopify/webhooks/register` (Authenticated) — Registers required webhook topics for the connected store.
- `POST /api/shopify/webhooks` (Public — HMAC verified) — Receives signed Shopify webhook deliveries.

### H. Super Admin Monitoring Endpoints (Super Admin Role Required)
- `GET /admin/whitelabel/shopify/integrations` (alias: `GET /api/admin/shopify/integrations`) — Paginated list across tenants (`search`, `connection_status`, `sync_status`, `page`, `limit`) with KPI counts (`total_tenants`, `connected`, `disconnected`, `reauthorization_required`, `sync_failed`) and sanitized per-tenant status, sync/product/tracking counts, and recent errors.
- `GET /admin/whitelabel/shopify/integrations/:tenantId` (alias: `GET /api/admin/shopify/integrations/:tenantId`) — Detailed health view (`integration`, `sync`, `tracking`, `recent_webhooks`) with zero tokens/secrets exposed.

---

## 5. Database Structure

All Shopify collections reside in the Upfilly MongoDB Master DB with summary status replicated to each tenant DB (`settings` where `type: "shopify_store"`):

1. **`whitelabel_shopify_stores`** (`api/models/WhiteLabelShopifyStores.js`) — `tenant_id`, `user_id`, `shop_domain`, `shopify_shop_id`, `shop_name`, `shop_email`, `primary_domain`, `currency`, `country_code`, `plan_name`, `connection_status` (`pending` | `connected` | `disconnected` | `error`), `reauthorization_required`, `encrypted_access_token`, `token_key_version`, `requested_scopes`, `granted_scopes`, `connected_at`, `last_synced_at`, `last_sync_status`, `last_sync_error`, `tracking_enabled`, `last_tracking_event_at`, `disconnected_at`, `disconnected_by`, `uninstalled_via_webhook`, `isDeleted`.
   - Partial unique indexes: `{ shop_domain: 1 }` and `{ tenant_id: 1 }` where `connection_status: 'connected', isDeleted: false`.
2. **`whitelabel_shopify_oauth_states`** — `state_hash` (unique), `tenant_id`, `user_id`, `shop_domain`, `return_url`, `reconnect`, `requested_scopes`, `status`, `expires_at` (TTL `expireAfterSeconds: 0`).
3. **`whitelabel_shopify_webhook_events`** — `webhook_id` (unique), `topic`, `shop_domain`, `status`, `received_at`, `expires_at` (30-day TTL).
4. **`whitelabel_shopify_products`** — `tenant_id`, `shop_domain`, `shopify_product_id`, `title`, `description`, `body_html`, `handle`, `status`, `vendor`, `product_type`, `tags`, `sku`, `price`, `compare_at_price`, `inventory_quantity`, `variants`, `images`, `primary_image`, `published_at`, `synced_at`, `isDeleted`.
   - Unique index: `{ tenant_id: 1, shopify_product_id: 1 }`.
5. **`whitelabel_shopify_orders`** — `tenant_id`, `shop_domain`, `shopify_order_id`, `order_number`, `name`, `currency`, `total_price`, `subtotal_price`, `total_tax`, `financial_status`, `fulfillment_status`, `referring_site`, `landing_site`, `discount_codes`, `line_items`, `synced_at`, `isDeleted`.
   - Unique index: `{ tenant_id: 1, shopify_order_id: 1 }`.
6. **`whitelabel_shopify_sync_jobs`** — `tenant_id`, `shop_domain`, `scope`, `status`, `products_synced`, `orders_synced`, `error_message`, `started_at`, `completed_at`, `created_at`.
7. **`whitelabel_shopify_tracking_events`** — `tenant_id`, `shop_domain`, `event_type`, `idempotency_key`, `payload` (non-PII attribution/product metadata), `occurred_at`, `created_at`.
   - Unique index: `{ tenant_id: 1, idempotency_key: 1 }`.
8. **`tenants`** (`api/models/Tenants.js`) — Sanitized summary fields only.

> Note: Existing Upfilly `Product` records (`api/models/Product.js` for sponsorship placements) are untouched; synced Shopify catalog products live separately in `whitelabel_shopify_products`.

---

## 6. Multi-Tenant Isolation

- Every authenticated Shopify operation calls `resolveAuthorizedTenant()`, enforcing JWT authentication, store-manager role validation, and strict matching against `req.tenant`.
- Cross-tenant `tenant_id` overrides are rejected with HTTP `403 CROSS_TENANT_FORBIDDEN`.
- Database partial unique indexes enforce 1-to-1 active store-to-tenant mapping (`STORE_OWNED_BY_OTHER_TENANT` / `TENANT_ALREADY_CONNECTED` / `DUPLICATE_STORE_CONNECTION`).
- Super Admin endpoints validate `role` in `['admin', 'super_admin']` AND `!req.tenant`, preventing tenant users from accessing cross-tenant monitoring.

---

## 7. Shopify Admin API Usage

- **Store metadata** (`GET /admin/api/<version>/shop.json`): verifies store identity, currency, country, and plan.
- **Products, descriptions, SKUs, variants, images & pricing** (`GET /admin/api/<version>/products.json`): supports catalog synchronization.
- **Orders & line items** (`GET /admin/api/<version>/orders.json?status=any`): supports order/commission attribution checks.
- **Pagination:** Follows Shopify RFC-5988 `Link: <...>; rel="next"` cursor (`page_info`) headers.
- **Rate Limits, Retries & Revocation:** Monitors `X-Shopify-Shop-Api-Call-Limit`, retries transient `429` (`Retry-After`) and `5xx` / timeout errors with exponential backoff, and marks `reauthorization_required: true` if Shopify returns `401`/`403`.

---

## 8. Webhook & Tracking Integration

- **Raw Body Capture:** `config/http.js` captures exact `req.rawBody` bytes before JSON parsing exclusively for `/api/shopify/webhooks*` and `/api/whitelabel/shopify/webhooks*`.
- **HMAC Verification & Idempotency:** Validates `X-Shopify-Hmac-Sha256` against `rawBody` using `crypto.timingSafeEqual` and deduplicates by `X-Shopify-Webhook-Id` in `whitelabel_shopify_webhook_events`.
- **Topics:** `app/uninstalled`, `products/create`, `products/update`, `products/delete`, `orders/create`, `orders/updated`.
- **`app/uninstalled`:** Immediately disables store connection, nulls `encrypted_access_token`, and updates tenant status.
- **Tracking Bridge:** Preserves existing Upfilly tracking (`AffiliateLink`, `TrackingManagement`, `GeneralPurposeTracking`) while storing deduplicated Shopify conversion funnel events (`product_viewed`, `add_to_cart`, `checkout_initiated`, `purchase_completed`) in `whitelabel_shopify_tracking_events` without collecting unnecessary customer PII.

---

## 9. Environment Variables

Configure via server environment variables (do **not** commit real secrets):

| Variable | Required | Default / Example | Description |
| --- | --- | --- | --- |
| `SHOPIFY_API_KEY` | Yes | `your_shopify_client_id` | Client ID from Shopify Dev Dashboard |
| `SHOPIFY_API_SECRET` | Yes | `your_shopify_client_secret` | Client Secret (OAuth HMAC, state HMAC, webhook HMAC) |
| `SHOPIFY_APP_URL` | Recommended | `https://app.upfilly.com` | Frontend / App URL configured in Shopify App setup |
| `SHOPIFY_API_VERSION` | No | `2025-01` | Shopify Admin REST API version |
| `SHOPIFY_SCOPES` | No | `read_products,read_orders` | Comma-separated least-privilege OAuth scopes |
| `SHOPIFY_CALLBACK_URL` | Yes (or `BACK_WEB_URL`) | `https://api.upfilly.com/api/shopify/callback` | HTTPS OAuth redirect URI |
| `SHOPIFY_WEBHOOK_URL` | Recommended | `https://api.upfilly.com/api/shopify/webhooks` | HTTPS endpoint for Shopify webhook delivery |
| `SHOPIFY_TOKEN_ENCRYPTION_KEY` | Recommended | Random 32-byte hex | Key used to derive AES-256-GCM encryption key |
| `SHOPIFY_OAUTH_STATE_TTL_MS` | No | `600000` | OAuth state validity window (ms) |

---

## 10. Shopify Dev Dashboard Configuration

1. Open **Shopify Dev Dashboard / Shopify Partners → Apps → Create App**.
2. Set **App URL** to `SHOPIFY_APP_URL`.
3. Add **Allowed redirection URL(s)**:
   - `https://<your-api-domain>/api/shopify/callback`
   - `https://<your-api-domain>/api/whitelabel/shopify/callback`
4. Copy **Client ID** → `SHOPIFY_API_KEY` and **Client Secret** → `SHOPIFY_API_SECRET`.
5. Set **Webhooks API version** to `2025-01` (`SHOPIFY_API_VERSION`).

---

## 11. Required OAuth Scopes

- `read_products`: Read merchant products, descriptions, variants, SKUs, prices, and images.
- `read_orders`: Read merchant orders and line items for attribution/sync.

---

## 12. Testing Instructions

Run the isolated mocked integration & security suite (makes zero live calls to Shopify or production MongoDB):

```bash
node test/shopify.integration.test.js
```

---

## 13. Deployment & Rollback Requirements

1. Ensure valid SSL/TLS (`https://`) on `SHOPIFY_CALLBACK_URL` and `SHOPIFY_WEBHOOK_URL`.
2. Run with `NODE_ENV=production` so non-HTTPS callbacks and debug `x-tenant-id` override headers are blocked.
3. Ensure MongoDB credentials for `MASTER_DB_NAME` permit index creation on `whitelabel_shopify_*` collections.
4. Keep `SHOPIFY_API_SECRET` and `SHOPIFY_TOKEN_ENCRYPTION_KEY` out of source control and frontend builds.
5. **Rollback:** All new Shopify collections (`whitelabel_shopify_*`) and summary fields on `tenants` are additive; reverting the API commit leaves legacy Upfilly tenant, campaign, product, and tracking collections intact.
