const crypto = require('crypto');
const axios = require('axios');
const { ObjectId } = require('mongodb');
const multiTenant = require('../utils/multiTenant');

let localConfig = {};
try {
  localConfig = require('../../config/local');
} catch (err) {
  localConfig = {};
}

const DEFAULT_API_VERSION = '2025-01';
const DEFAULT_SCOPES = 'read_products,read_orders';
const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000;
const STORES_COLLECTION = 'whitelabel_shopify_stores';
const STATES_COLLECTION = 'whitelabel_shopify_oauth_states';
const WEBHOOK_EVENTS_COLLECTION = 'whitelabel_shopify_webhook_events';
const PRODUCTS_COLLECTION = 'whitelabel_shopify_products';
const ORDERS_COLLECTION = 'whitelabel_shopify_orders';
const SYNC_JOBS_COLLECTION = 'whitelabel_shopify_sync_jobs';
const TRACKING_EVENTS_COLLECTION = 'whitelabel_shopify_tracking_events';
const SUPPORTED_TRACKING_EVENTS = new Set([
  'product_viewed',
  'add_to_cart',
  'checkout_initiated',
  'purchase_completed',
]);
const DEFAULT_WEBHOOK_TOPICS = [
  'app/uninstalled',
  'products/create',
  'products/update',
  'products/delete',
  'orders/create',
  'orders/updated',
];
const SHOP_DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,59}[a-z0-9])?\.myshopify\.com$/;

const indexedDbs = new WeakSet();

class ShopifyIntegrationError extends Error {
  constructor(message, statusCode = 400, code = 'SHOPIFY_ERROR', details = null) {
    super(message);
    this.name = 'ShopifyIntegrationError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function getSailsConfig() {
  return (typeof sails !== 'undefined' && sails.config) ? sails.config : {};
}

function getShopifyConfig() {
  const cfg = getSailsConfig();
  const apiKey = String(process.env.SHOPIFY_API_KEY || cfg.SHOPIFY_API_KEY || '').trim();
  const apiSecret = String(process.env.SHOPIFY_API_SECRET || cfg.SHOPIFY_API_SECRET || '').trim();
  const apiVersion = String(process.env.SHOPIFY_API_VERSION || cfg.SHOPIFY_API_VERSION || DEFAULT_API_VERSION).trim();
  const scopesRaw = String(process.env.SHOPIFY_SCOPES || cfg.SHOPIFY_SCOPES || DEFAULT_SCOPES).trim();
  const scopes = scopesRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const explicitCallback = String(process.env.SHOPIFY_CALLBACK_URL || cfg.SHOPIFY_CALLBACK_URL || '').trim();
  const appUrl = String(
    process.env.SHOPIFY_APP_URL || cfg.SHOPIFY_APP_URL || process.env.FRONT_WEB_URL || cfg.FRONT_WEB_URL || ''
  ).trim().replace(/\/+$/, '');
  const backBaseUrl = String(
    process.env.BACK_WEB_URL || cfg.BACK_WEB_URL || localConfig.BACK_WEB_URL || ''
  ).trim().replace(/\/+$/, '');
  const callbackUrl = explicitCallback || (backBaseUrl ? `${backBaseUrl}/api/whitelabel/shopify/callback` : '');
  const explicitWebhookUrl = String(process.env.SHOPIFY_WEBHOOK_URL || cfg.SHOPIFY_WEBHOOK_URL || '').trim();
  let derivedWebhookUrl = explicitWebhookUrl;
  if (!derivedWebhookUrl && callbackUrl) {
    derivedWebhookUrl = callbackUrl.replace(/\/callback\/?$/i, '/webhooks');
  } else if (!derivedWebhookUrl && backBaseUrl) {
    derivedWebhookUrl = `${backBaseUrl}/api/shopify/webhooks`;
  }

  const encryptionSecret = String(
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY ||
      cfg.SHOPIFY_TOKEN_ENCRYPTION_KEY ||
      process.env.CRYPTO_SECREATE_KEY ||
      cfg.CRYPTO_SECREATE_KEY ||
      localConfig.CRYPTO_SECREATE_KEY ||
      apiSecret ||
      ''
  ).trim();

  const stateTtlMs = Number(process.env.SHOPIFY_OAUTH_STATE_TTL_MS || cfg.SHOPIFY_OAUTH_STATE_TTL_MS) || DEFAULT_STATE_TTL_MS;

  return {
    apiKey,
    apiSecret,
    apiVersion,
    scopes: scopes.length > 0 ? scopes : DEFAULT_SCOPES.split(','),
    appUrl,
    callbackUrl,
    webhookUrl: derivedWebhookUrl,
    encryptionSecret,
    stateTtlMs,
  };
}

function getProvisioningCapability() {
  const config = getShopifyConfig();
  const oauthConfigured = Boolean(config.apiKey && config.apiSecret && config.callbackUrl);

  return {
    store_creation_supported: false,
    oauth_connection_supported: oauthConfigured,
    mode: 'oauth_connect_only',
  };
}

function assertOAuthConfigured(config) {
  if (!config.apiKey || !config.apiSecret) {
    throw new ShopifyIntegrationError(
      'Shopify integration is not configured. Missing SHOPIFY_API_KEY or SHOPIFY_API_SECRET.',
      503,
      'SHOPIFY_NOT_CONFIGURED'
    );
  }
  if (!config.callbackUrl) {
    throw new ShopifyIntegrationError(
      'Shopify callback URL is not configured (SHOPIFY_CALLBACK_URL or BACK_WEB_URL).',
      503,
      'SHOPIFY_CALLBACK_NOT_CONFIGURED'
    );
  }

  let parsed;
  try {
    parsed = new URL(config.callbackUrl);
  } catch (err) {
    throw new ShopifyIntegrationError(
      'Configured Shopify callback URL is invalid.',
      500,
      'SHOPIFY_INVALID_CALLBACK_URL'
    );
  }

  const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && isLocalHost)) {
    throw new ShopifyIntegrationError(
      'Shopify callback URL must use HTTPS.',
      500,
      'SHOPIFY_INSECURE_CALLBACK_URL'
    );
  }
}

function normalizeShopDomain(rawDomain) {
  if (!rawDomain || typeof rawDomain !== 'string') {
    throw new ShopifyIntegrationError(
      'A valid Shopify store domain is required (e.g. your-store.myshopify.com).',
      400,
      'INVALID_SHOP_DOMAIN'
    );
  }

  let candidate = rawDomain.trim().toLowerCase();
  if (!candidate) {
    throw new ShopifyIntegrationError(
      'A valid Shopify store domain is required (e.g. your-store.myshopify.com).',
      400,
      'INVALID_SHOP_DOMAIN'
    );
  }

  if (candidate.includes('://')) {
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (err) {
      throw new ShopifyIntegrationError(
        'Invalid Shopify store domain format.',
        400,
        'INVALID_SHOP_DOMAIN'
      );
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      (parsed.pathname && parsed.pathname !== '/') ||
      parsed.search ||
      parsed.hash
    ) {
      throw new ShopifyIntegrationError(
        'Shopify domain must be a clean store hostname such as your-store.myshopify.com.',
        400,
        'INVALID_SHOP_DOMAIN'
      );
    }
    candidate = parsed.hostname.toLowerCase();
  }

  candidate = candidate.replace(/\.+$/, '');

  if (!SHOP_DOMAIN_REGEX.test(candidate)) {
    throw new ShopifyIntegrationError(
      'Invalid Shopify store domain. Expected format: <store-name>.myshopify.com.',
      400,
      'INVALID_SHOP_DOMAIN'
    );
  }

  return candidate;
}

function sanitizeReturnUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocalHost)) {
      return parsed.toString();
    }
  } catch (err) {
    return null;
  }
  return null;
}

function deriveAesKey(secret) {
  if (!secret) {
    throw new ShopifyIntegrationError(
      'Token encryption key is not configured.',
      500,
      'ENCRYPTION_KEY_MISSING'
    );
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptAccessToken(plainToken, customSecret = null) {
  if (!plainToken || typeof plainToken !== 'string') {
    throw new ShopifyIntegrationError('Access token must be a non-empty string.', 500, 'INVALID_TOKEN');
  }
  const config = getShopifyConfig();
  const key = deriveAesKey(customSecret || config.encryptionSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainToken, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptAccessToken(payload, customSecret = null) {
  if (!payload || typeof payload !== 'string') {
    throw new ShopifyIntegrationError('Encrypted token payload is missing.', 500, 'MISSING_ENCRYPTED_TOKEN');
  }
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new ShopifyIntegrationError('Unsupported encrypted token format.', 500, 'INVALID_ENCRYPTED_TOKEN');
  }
  const config = getShopifyConfig();
  const key = deriveAesKey(customSecret || config.encryptionSecret);
  const iv = Buffer.from(parts[1], 'hex');
  const authTag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

function hashStateToken(rawState) {
  return crypto.createHash('sha256').update(String(rawState)).digest('hex');
}

function signStatePayload(nonce, timestampMs, apiSecret) {
  const payload = `${nonce}.${timestampMs}`;
  const sig = crypto.createHmac('sha256', apiSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyStateSignature(stateToken, apiSecret) {
  if (!stateToken || typeof stateToken !== 'string') return false;
  const parts = stateToken.split('.');
  if (parts.length !== 3) return false;
  const [nonce, timestampMs, providedSig] = parts;
  if (!nonce || !timestampMs || !/^[a-f0-9]{64}$/i.test(providedSig)) {
    return false;
  }
  const expectedSig = crypto
    .createHmac('sha256', apiSecret)
    .update(`${nonce}.${timestampMs}`)
    .digest('hex');
  const a = Buffer.from(providedSig.toLowerCase(), 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function encodeShopifyHmacValue(val, isKey = false) {
  const str = String(Array.isArray(val) ? `["${val.join('", "')}"]` : val);
  const replaced = str.replace(/%/g, '%25').replace(/&/g, '%26');
  return isKey ? replaced.replace(/=/g, '%3D') : replaced;
}

function verifyShopifyCallbackHmac(queryParams, apiSecret) {
  if (!queryParams || typeof queryParams !== 'object' || !apiSecret) {
    return false;
  }
  const providedHmac = typeof queryParams.hmac === 'string' ? queryParams.hmac.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(providedHmac)) {
    return false;
  }

  const pairs = Object.keys(queryParams)
    .filter((key) => key !== 'hmac' && key !== 'signature' && queryParams[key] !== undefined)
    .sort()
    .map((key) => `${encodeShopifyHmacValue(key, true)}=${encodeShopifyHmacValue(queryParams[key], false)}`);

  const message = pairs.join('&');
  const digest = crypto.createHmac('sha256', apiSecret).update(message).digest('hex');

  const providedBuf = Buffer.from(providedHmac, 'hex');
  const digestBuf = Buffer.from(digest, 'hex');
  if (providedBuf.length !== digestBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, digestBuf);
}

async function ensureShopifyIndexes(masterDb) {
  if (!masterDb || indexedDbs.has(masterDb)) return;

  await Promise.all([
    masterDb.collection(STATES_COLLECTION).createIndex({ state_hash: 1 }, { unique: true, background: true }),
    masterDb.collection(STATES_COLLECTION).createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, background: true }),
    masterDb.collection(STATES_COLLECTION).createIndex({ tenant_id: 1, shop_domain: 1 }, { background: true }),
    masterDb.collection(STORES_COLLECTION).createIndex(
      { shop_domain: 1 },
      {
        unique: true,
        background: true,
        partialFilterExpression: { connection_status: 'connected', isDeleted: false },
      }
    ),
    masterDb.collection(STORES_COLLECTION).createIndex(
      { tenant_id: 1 },
      {
        unique: true,
        background: true,
        partialFilterExpression: { connection_status: 'connected', isDeleted: false },
      }
    ),
    masterDb.collection(STORES_COLLECTION).createIndex({ tenant_id: 1, connection_status: 1 }, { background: true }),
    masterDb.collection(STORES_COLLECTION).createIndex({ shopify_shop_id: 1 }, { background: true }),
    masterDb.collection(WEBHOOK_EVENTS_COLLECTION).createIndex({ webhook_id: 1 }, { unique: true, background: true }),
    masterDb.collection(WEBHOOK_EVENTS_COLLECTION).createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, background: true }),
    masterDb.collection(WEBHOOK_EVENTS_COLLECTION).createIndex({ shop_domain: 1, topic: 1 }, { background: true }),
    masterDb.collection(PRODUCTS_COLLECTION).createIndex(
      { tenant_id: 1, shopify_product_id: 1 },
      { unique: true, background: true }
    ),
    masterDb.collection(PRODUCTS_COLLECTION).createIndex({ tenant_id: 1, shop_domain: 1, isDeleted: 1 }, { background: true }),
    masterDb.collection(ORDERS_COLLECTION).createIndex(
      { tenant_id: 1, shopify_order_id: 1 },
      { unique: true, background: true }
    ),
    masterDb.collection(ORDERS_COLLECTION).createIndex({ tenant_id: 1, shop_domain: 1, created_at_shopify: -1 }, { background: true }),
    masterDb.collection(SYNC_JOBS_COLLECTION).createIndex({ tenant_id: 1, created_at: -1 }, { background: true }),
    masterDb.collection(TRACKING_EVENTS_COLLECTION).createIndex(
      { tenant_id: 1, idempotency_key: 1 },
      { unique: true, background: true }
    ),
    masterDb.collection(TRACKING_EVENTS_COLLECTION).createIndex(
      { tenant_id: 1, event_type: 1, occurred_at: -1 },
      { background: true }
    ),
  ]);

  indexedDbs.add(masterDb);
}

function sanitizeStoreMetadata(storeDoc) {
  if (!storeDoc) return null;
  return {
    id: storeDoc._id ? String(storeDoc._id) : storeDoc.id || null,
    tenant_id: storeDoc.tenant_id || null,
    shop_domain: storeDoc.shop_domain || null,
    shopify_shop_id: storeDoc.shopify_shop_id || null,
    shop_name: storeDoc.shop_name || null,
    shop_email: storeDoc.shop_email || null,
    primary_domain: storeDoc.primary_domain || null,
    currency: storeDoc.currency || null,
    country_code: storeDoc.country_code || null,
    plan_name: storeDoc.plan_name || null,
    connection_status: storeDoc.connection_status || 'disconnected',
    reauthorization_required: Boolean(storeDoc.reauthorization_required),
    granted_scopes: Array.isArray(storeDoc.granted_scopes) ? storeDoc.granted_scopes : [],
    connected_at: storeDoc.connected_at || null,
    last_synced_at: storeDoc.last_synced_at || null,
    last_sync_status: storeDoc.last_sync_status || 'idle',
    last_sync_error: storeDoc.last_sync_error || null,
    tracking_enabled: storeDoc.tracking_enabled !== false,
    last_tracking_event_at: storeDoc.last_tracking_event_at || null,
    disconnected_at: storeDoc.disconnected_at || null,
  };
}

function mapAxiosError(err, defaultMessage, defaultCode, defaultStatus = 502) {
  if (err instanceof ShopifyIntegrationError) return err;

  const status = err && err.response ? err.response.status : null;
  if (status === 429) {
    const retryAfter = err.response.headers && err.response.headers['retry-after'];
    return new ShopifyIntegrationError(
      'Shopify API rate limit reached. Please retry shortly.',
      429,
      'SHOPIFY_RATE_LIMITED',
      retryAfter ? { retry_after: retryAfter } : null
    );
  }
  if (status === 401 || status === 403) {
    return new ShopifyIntegrationError(
      'Shopify rejected authorization or lacks required permissions.',
      status,
      'SHOPIFY_INSUFFICIENT_PERMISSIONS'
    );
  }
  if (status === 422) {
    return new ShopifyIntegrationError(
      'Shopify rejected the request payload.',
      422,
      'SHOPIFY_UNPROCESSABLE_ENTITY'
    );
  }
  if (
    (status && status >= 500) ||
    (err && ['ECONNABORTED', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT'].includes(err.code))
  ) {
    return new ShopifyIntegrationError(
      'Shopify service is temporarily unavailable. Please try again shortly.',
      503,
      'SHOPIFY_UNAVAILABLE'
    );
  }

  return new ShopifyIntegrationError(
    defaultMessage,
    defaultStatus,
    defaultCode
  );
}

function validateGrantedScopes(requiredScopes, grantedScopeString) {
  const granted = String(grantedScopeString || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const missing = requiredScopes.filter((reqScope) => !granted.includes(reqScope));
  return { granted, missing };
}

async function resolveDb(explicitMasterDb) {
  if (explicitMasterDb) return explicitMasterDb;
  const db = await multiTenant.getMasterDb();
  if (!db) {
    throw new ShopifyIntegrationError('Database connection unavailable.', 503, 'DATABASE_UNAVAILABLE');
  }
  return db;
}

async function syncTenantShopifySummary(masterDb, tenantId, summaryFields, tenantRecord = null) {
  if (!masterDb || !tenantId) return;

  const filter = ObjectId.isValid(tenantId)
    ? { _id: new ObjectId(tenantId) }
    : { id: String(tenantId) };

  await masterDb.collection('tenants').updateOne(filter, {
    $set: {
      ...summaryFields,
      updatedAt: new Date(),
    },
  });

  if (typeof Tenants !== 'undefined' && Tenants.updateOne) {
    try {
      await Tenants.updateOne({ id: String(tenantId) }).set(summaryFields);
    } catch (e) {
      // Waterline sync is secondary to masterDb collection update
    }
  }

  if (tenantRecord && tenantRecord.db_name) {
    try {
      const tenantDb = await multiTenant.ensureTenantConnection(
        tenantRecord.db_name,
        tenantRecord.db_connection_uri
      );
      await tenantDb.collection('settings').updateOne(
        { type: 'shopify_store' },
        {
          $set: {
            type: 'shopify_store',
            ...summaryFields,
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );
    } catch (tenantDbErr) {
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.warn('ShopifyService: Failed updating tenant DB shopify_store settings:', tenantDbErr.message);
      }
    }
  }
}

async function findTenantById(masterDb, tenantId) {
  if (!masterDb || !tenantId) return null;
  if (ObjectId.isValid(String(tenantId))) {
    const byObjId = await masterDb.collection('tenants').findOne({
      _id: new ObjectId(String(tenantId)),
      isDeleted: { $ne: true },
    });
    if (byObjId) return byObjId;
  }
  return await masterDb.collection('tenants').findOne({
    id: String(tenantId),
    isDeleted: { $ne: true },
  });
}

async function initiateConnection({
  tenant,
  userId,
  shopDomain,
  returnUrl = null,
  reconnect = false,
  masterDb: providedDb = null,
}) {
  const config = getShopifyConfig();
  assertOAuthConfigured(config);

  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }

  const tenantId = String(tenant.id || tenant._id);
  const normalizedDomain = normalizeShopDomain(shopDomain);
  const cleanReturnUrl = sanitizeReturnUrl(returnUrl);
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);

  // Prevent connecting a store that belongs to another tenant
  const activeShopConflict = await masterDb.collection(STORES_COLLECTION).findOne({
    shop_domain: normalizedDomain,
    connection_status: 'connected',
    isDeleted: false,
  });
  if (activeShopConflict && String(activeShopConflict.tenant_id) !== tenantId) {
    throw new ShopifyIntegrationError(
      'This Shopify store is already connected to another white-label tenant.',
      409,
      'STORE_OWNED_BY_OTHER_TENANT'
    );
  }

  // Prevent unintended overwrite of this tenant's active connection
  const activeTenantStore = await masterDb.collection(STORES_COLLECTION).findOne({
    tenant_id: tenantId,
    connection_status: 'connected',
    isDeleted: false,
  });
  if (activeTenantStore && !reconnect) {
    if (activeTenantStore.shop_domain === normalizedDomain) {
      throw new ShopifyIntegrationError(
        'This Shopify store is already connected to your tenant. Disconnect first or pass reconnect=true.',
        409,
        'DUPLICATE_STORE_CONNECTION'
      );
    }
    throw new ShopifyIntegrationError(
      'Another Shopify store is already connected to this tenant. Disconnect it before connecting a new store.',
      409,
      'TENANT_ALREADY_CONNECTED'
    );
  }

  // Expire prior pending states for this tenant so retries stay clean
  await masterDb.collection(STATES_COLLECTION).updateMany(
    { tenant_id: tenantId, status: 'pending' },
    { $set: { status: 'superseded', updated_at: new Date() } }
  );

  const nonce = crypto.randomBytes(24).toString('hex');
  const nowMs = Date.now();
  const stateToken = signStatePayload(nonce, nowMs, config.apiSecret);
  const expiresAt = new Date(nowMs + config.stateTtlMs);

  await masterDb.collection(STATES_COLLECTION).insertOne({
    state_hash: hashStateToken(stateToken),
    tenant_id: tenantId,
    user_id: userId ? String(userId) : null,
    shop_domain: normalizedDomain,
    return_url: cleanReturnUrl,
    reconnect: Boolean(reconnect),
    requested_scopes: config.scopes,
    status: 'pending',
    expires_at: expiresAt,
    created_at: new Date(nowMs),
    updated_at: new Date(nowMs),
  });

  const authParams = new URLSearchParams({
    client_id: config.apiKey,
    scope: config.scopes.join(','),
    redirect_uri: config.callbackUrl,
    state: stateToken,
  });

  const authorizationUrl = `https://${normalizedDomain}/admin/oauth/authorize?${authParams.toString()}`;

  return {
    authorization_url: authorizationUrl,
    shop_domain: normalizedDomain,
    state_expires_at: expiresAt.toISOString(),
    scopes: config.scopes,
    provisioning_capability: getProvisioningCapability(),
  };
}

async function handleOAuthCallback({
  query,
  masterDb: providedDb = null,
  httpClient = axios,
}) {
  const config = getShopifyConfig();
  assertOAuthConfigured(config);

  const params = query && typeof query === 'object' ? query : {};

  if (params.error) {
    const desc = params.error_description || 'Shopify authorization was cancelled or denied.';
    throw new ShopifyIntegrationError(
      String(desc),
      400,
      params.error === 'access_denied' ? 'OAUTH_CANCELLED' : 'OAUTH_DENIED'
    );
  }

  const { code, shop, state } = params;
  if (!state) {
    throw new ShopifyIntegrationError('Missing OAuth state parameter.', 400, 'MISSING_STATE');
  }

  // Validate signature & HMAC before touching DB or external APIs
  if (!verifyStateSignature(state, config.apiSecret)) {
    throw new ShopifyIntegrationError('Invalid OAuth state signature.', 400, 'INVALID_STATE');
  }

  if (!verifyShopifyCallbackHmac(params, config.apiSecret)) {
    throw new ShopifyIntegrationError('Invalid Shopify callback HMAC signature.', 401, 'INVALID_HMAC');
  }

  const normalizedDomain = normalizeShopDomain(shop);
  if (!code || typeof code !== 'string' || !code.trim()) {
    throw new ShopifyIntegrationError('Missing Shopify authorization code.', 400, 'MISSING_AUTH_CODE');
  }

  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);

  // Atomically consume pending, unexpired state matching the shop domain
  const stateHash = hashStateToken(state);
  const now = new Date();
  const stateResult = await masterDb.collection(STATES_COLLECTION).findOneAndUpdate(
    {
      state_hash: stateHash,
      shop_domain: normalizedDomain,
      status: 'pending',
      expires_at: { $gt: now },
    },
    {
      $set: { status: 'used', used_at: now, updated_at: now },
    },
    { returnDocument: 'after' }
  );

  const stateRecord = (stateResult && stateResult.value !== undefined) ? stateResult.value : stateResult;
  if (!stateRecord) {
    const existingState = await masterDb.collection(STATES_COLLECTION).findOne({ state_hash: stateHash });
    if (existingState && existingState.expires_at && new Date(existingState.expires_at) <= now) {
      throw new ShopifyIntegrationError('OAuth state has expired. Please restart the connection.', 400, 'EXPIRED_STATE');
    }
    throw new ShopifyIntegrationError('Invalid, already used, or mismatched OAuth state.', 400, 'INVALID_OR_REUSED_STATE');
  }

  const tenantId = String(stateRecord.tenant_id);
  const tenant = await findTenantById(masterDb, tenantId);
  if (!tenant) {
    throw new ShopifyIntegrationError('Associated white-label tenant no longer exists.', 404, 'TENANT_NOT_FOUND');
  }

  // Re-verify cross-tenant and duplicate protections before network exchange
  const otherTenantStore = await masterDb.collection(STORES_COLLECTION).findOne({
    shop_domain: normalizedDomain,
    connection_status: 'connected',
    isDeleted: false,
    tenant_id: { $ne: tenantId },
  });
  if (otherTenantStore) {
    throw new ShopifyIntegrationError(
      'This Shopify store is already connected to another white-label tenant.',
      409,
      'STORE_OWNED_BY_OTHER_TENANT'
    );
  }

  const existingTenantActive = await masterDb.collection(STORES_COLLECTION).findOne({
    tenant_id: tenantId,
    connection_status: 'connected',
    isDeleted: false,
  });
  if (existingTenantActive && !stateRecord.reconnect) {
    throw new ShopifyIntegrationError(
      'This tenant already has an active Shopify store connection.',
      409,
      'DUPLICATE_STORE_CONNECTION'
    );
  }

  // Exchange authorization code for offline access token
  let tokenData;
  try {
    const tokenResp = await httpClient.post(
      `https://${normalizedDomain}/admin/oauth/access_token`,
      {
        client_id: config.apiKey,
        client_secret: config.apiSecret,
        code: code.trim(),
      },
      {
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        timeout: 15000,
      }
    );
    tokenData = tokenResp && tokenResp.data ? tokenResp.data : null;
  } catch (err) {
    throw mapAxiosError(err, 'Failed to exchange authorization code with Shopify.', 'TOKEN_EXCHANGE_FAILED', 502);
  }

  if (!tokenData || !tokenData.access_token || typeof tokenData.access_token !== 'string') {
    throw new ShopifyIntegrationError(
      'Shopify token exchange returned an invalid response.',
      502,
      'TOKEN_EXCHANGE_FAILED'
    );
  }

  const requiredScopes = Array.isArray(stateRecord.requested_scopes) && stateRecord.requested_scopes.length > 0
    ? stateRecord.requested_scopes
    : config.scopes;
  const { granted, missing } = validateGrantedScopes(requiredScopes, tokenData.scope);
  if (missing.length > 0) {
    throw new ShopifyIntegrationError(
      `Shopify authorization granted insufficient scopes. Missing: ${missing.join(', ')}`,
      403,
      'INSUFFICIENT_SCOPES',
      { missing_scopes: missing }
    );
  }

  // Fetch verified shop details from Shopify Admin API
  let shopDetails;
  try {
    const shopResp = await httpClient.get(
      `https://${normalizedDomain}/admin/api/${config.apiVersion}/shop.json`,
      {
        headers: {
          'X-Shopify-Access-Token': tokenData.access_token,
          Accept: 'application/json',
        },
        timeout: 15000,
      }
    );
    shopDetails = shopResp && shopResp.data && shopResp.data.shop ? shopResp.data.shop : null;
  } catch (err) {
    throw mapAxiosError(err, 'Failed to retrieve store details from Shopify.', 'SHOP_FETCH_FAILED', 502);
  }

  if (!shopDetails || !shopDetails.id) {
    throw new ShopifyIntegrationError('Shopify shop verification returned incomplete store metadata.', 502, 'SHOP_FETCH_FAILED');
  }

  const encryptedToken = encryptAccessToken(tokenData.access_token, config.encryptionSecret);
  const connectedAt = new Date();

  // If explicit reconnect was authorized, deactivate previous tenant connections cleanly
  if (stateRecord.reconnect && existingTenantActive) {
    await masterDb.collection(STORES_COLLECTION).updateMany(
      { tenant_id: tenantId, connection_status: 'connected', isDeleted: false },
      {
        $set: {
          connection_status: 'disconnected',
          encrypted_access_token: null,
          disconnected_at: connectedAt,
          updatedAt: connectedAt,
        },
      }
    );
  }

  const storeDoc = {
    tenant_id: tenantId,
    user_id: stateRecord.user_id || null,
    shop_domain: normalizedDomain,
    shopify_shop_id: String(shopDetails.id),
    shop_name: shopDetails.name ? String(shopDetails.name) : normalizedDomain,
    shop_email: shopDetails.email ? String(shopDetails.email) : null,
    primary_domain: shopDetails.domain ? String(shopDetails.domain) : normalizedDomain,
    currency: shopDetails.currency ? String(shopDetails.currency) : 'USD',
    country_code: shopDetails.country_code ? String(shopDetails.country_code) : null,
    plan_name: shopDetails.plan_name ? String(shopDetails.plan_name) : null,
    connection_status: 'connected',
    reauthorization_required: false,
    encrypted_access_token: encryptedToken,
    token_key_version: 'v1',
    requested_scopes: requiredScopes,
    granted_scopes: granted,
    connected_at: connectedAt,
    last_synced_at: connectedAt,
    last_sync_status: 'idle',
    last_sync_error: null,
    tracking_enabled: true,
    disconnected_at: null,
    isDeleted: false,
    createdAt: connectedAt,
    updatedAt: connectedAt,
  };

  let insertedId = null;
  try {
    const insertRes = await masterDb.collection(STORES_COLLECTION).insertOne(storeDoc);
    insertedId = insertRes.insertedId;
  } catch (dbErr) {
    if (dbErr && dbErr.code === 11000) {
      throw new ShopifyIntegrationError(
        'This Shopify store or tenant already has an active connection.',
        409,
        'DUPLICATE_STORE_CONNECTION'
      );
    }
    throw new ShopifyIntegrationError('Failed saving Shopify store connection.', 500, 'DATABASE_ERROR');
  }

  try {
    await syncTenantShopifySummary(
      masterDb,
      tenantId,
      {
        shopify_connected: true,
        shopify_shop_domain: storeDoc.shop_domain,
        shopify_shop_id: storeDoc.shopify_shop_id,
        shopify_status: 'connected',
        shopify_connected_at: connectedAt,
        shopify_last_synced_at: connectedAt,
      },
      tenant
    );
  } catch (syncErr) {
    // Roll back store record if tenant association update fails unexpectedly
    if (insertedId) {
      await masterDb.collection(STORES_COLLECTION).deleteOne({ _id: insertedId }).catch(() => {});
    }
    throw new ShopifyIntegrationError('Failed associating Shopify store with tenant.', 500, 'DATABASE_ERROR');
  }

  storeDoc._id = insertedId;
  return {
    store: sanitizeStoreMetadata(storeDoc),
    return_url: stateRecord.return_url || null,
  };
}

async function countCollectionDocs(masterDb, collectionName, filter) {
  const col = masterDb.collection(collectionName);
  if (typeof col.countDocuments === 'function') {
    return await col.countDocuments(filter);
  }
  const cursor = col.find(filter);
  const rows = typeof cursor.toArray === 'function' ? await cursor.toArray() : [];
  return rows.length;
}

async function getConnectionStatus({ tenant, masterDb: providedDb = null }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }

  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);

  const activeStore = await masterDb.collection(STORES_COLLECTION).findOne({
    tenant_id: tenantId,
    connection_status: { $in: ['connected', 'error'] },
    isDeleted: false,
  });

  if (!activeStore) {
    const productCount = await countCollectionDocs(masterDb, PRODUCTS_COLLECTION, {
      tenant_id: tenantId,
      isDeleted: { $ne: true },
    });
    return {
      connected: false,
      status: tenant.shopify_status || 'not_connected',
      ui_state: 'disconnected',
      reauthorization_required: false,
      store: null,
      product_count: productCount,
      order_count: 0,
      sync_status: {
        status: 'idle',
        last_synced_at: tenant.shopify_last_synced_at || null,
        last_error: null,
      },
      tracking_status: {
        enabled: false,
        last_event_at: null,
      },
      scope_status: {
        required_scopes: getShopifyConfig().scopes,
        granted_scopes: [],
        missing_scopes: getShopifyConfig().scopes,
        all_required_granted: false,
      },
      provisioning_capability: getProvisioningCapability(),
    };
  }

  const requiredScopes = getShopifyConfig().scopes;
  const grantedScopes = Array.isArray(activeStore.granted_scopes) ? activeStore.granted_scopes : [];
  const missingScopes = requiredScopes.filter((s) => !grantedScopes.includes(s));
  const reauthRequired =
    Boolean(activeStore.reauthorization_required) || activeStore.connection_status === 'error';

  const [productCount, orderCount] = await Promise.all([
    countCollectionDocs(masterDb, PRODUCTS_COLLECTION, { tenant_id: tenantId, isDeleted: { $ne: true } }),
    countCollectionDocs(masterDb, ORDERS_COLLECTION, { tenant_id: tenantId, isDeleted: { $ne: true } }),
  ]);

  let uiState = 'connected';
  if (reauthRequired) {
    uiState = 'reauthorization_required';
  } else if (activeStore.last_sync_status === 'in_progress') {
    uiState = 'sync_in_progress';
  } else if (activeStore.last_sync_status === 'failed') {
    uiState = 'sync_failed';
  } else if (activeStore.last_sync_status === 'completed') {
    uiState = 'sync_completed';
  }

  return {
    connected: !reauthRequired,
    status: reauthRequired ? 'reauthorization_required' : 'connected',
    ui_state: uiState,
    reauthorization_required: reauthRequired,
    store: sanitizeStoreMetadata(activeStore),
    product_count: productCount,
    order_count: orderCount,
    sync_status: {
      status: activeStore.last_sync_status || 'idle',
      last_synced_at: activeStore.last_synced_at || null,
      last_error: activeStore.last_sync_error || null,
    },
    tracking_status: {
      enabled: activeStore.tracking_enabled !== false && !reauthRequired,
      last_event_at: activeStore.last_tracking_event_at || null,
      supported_events: Array.from(SUPPORTED_TRACKING_EVENTS),
    },
    scope_status: {
      required_scopes: requiredScopes,
      granted_scopes: grantedScopes,
      missing_scopes: missingScopes,
      all_required_granted: missingScopes.length === 0,
    },
    provisioning_capability: getProvisioningCapability(),
  };
}

async function disconnectStore({ tenant, userId = null, masterDb: providedDb = null }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }

  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);

  const activeStore = await masterDb.collection(STORES_COLLECTION).findOne({
    tenant_id: tenantId,
    connection_status: 'connected',
    isDeleted: false,
  });

  if (!activeStore) {
    throw new ShopifyIntegrationError('No connected Shopify store found for this tenant.', 404, 'STORE_NOT_CONNECTED');
  }

  const disconnectedAt = new Date();
  const updateRes = await masterDb.collection(STORES_COLLECTION).updateOne(
    {
      _id: activeStore._id,
      tenant_id: tenantId,
      connection_status: 'connected',
    },
    {
      $set: {
        connection_status: 'disconnected',
        encrypted_access_token: null,
        disconnected_at: disconnectedAt,
        disconnected_by: userId ? String(userId) : null,
        updatedAt: disconnectedAt,
      },
    }
  );

  if (!updateRes || updateRes.matchedCount === 0) {
    throw new ShopifyIntegrationError('Could not disconnect Shopify store.', 409, 'DISCONNECT_CONFLICT');
  }

  await syncTenantShopifySummary(
    masterDb,
    tenantId,
    {
      shopify_connected: false,
      shopify_shop_domain: null,
      shopify_shop_id: null,
      shopify_status: 'disconnected',
      shopify_last_synced_at: disconnectedAt,
    },
    tenant
  );

  return {
    disconnected: true,
    shop_domain: activeStore.shop_domain,
    disconnected_at: disconnectedAt,
  };
}

function verifyShopifyWebhookHmac(rawBody, providedHmac, apiSecret) {
  if (!apiSecret || !providedHmac || typeof providedHmac !== 'string') {
    return false;
  }
  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody || {}), 'utf8');
  const expectedBase64 = crypto
    .createHmac('sha256', apiSecret)
    .update(bodyBuf)
    .digest('base64');

  const providedBuf = Buffer.from(providedHmac.trim(), 'utf8');
  const expectedBuf = Buffer.from(expectedBase64, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractNextPageUrl(linkHeader) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel=["']?next["']?/i);
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  return null;
}

async function getActiveStoreWithToken(tenant, masterDb) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }
  const tenantId = String(tenant.id || tenant._id);
  const store = await masterDb.collection(STORES_COLLECTION).findOne({
    tenant_id: tenantId,
    connection_status: 'connected',
    isDeleted: false,
  });
  if (!store || !store.encrypted_access_token) {
    throw new ShopifyIntegrationError(
      'No active Shopify store is connected for this tenant.',
      404,
      'STORE_NOT_CONNECTED'
    );
  }
  const accessToken = decryptAccessToken(store.encrypted_access_token);
  return { tenantId, store, accessToken };
}

async function shopifyAdminRequest({
  method = 'GET',
  url,
  accessToken,
  data = undefined,
  httpClient = axios,
  maxRetries = 2,
  retryBaseDelayMs = 250,
}) {
  let attempt = 0;
  while (true) {
    try {
      const reqConfig = {
        headers: {
          'X-Shopify-Access-Token': accessToken,
          Accept: 'application/json',
          ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        timeout: 15000,
      };
      const lowerMethod = String(method || 'GET').toLowerCase();
      let resp;
      if (lowerMethod === 'get' || lowerMethod === 'delete') {
        resp = await httpClient[lowerMethod](url, reqConfig);
      } else {
        resp = await httpClient[lowerMethod](url, data, reqConfig);
      }

      const callLimit = resp && resp.headers && resp.headers['x-shopify-shop-api-call-limit'];
      if (typeof callLimit === 'string' && callLimit.includes('/')) {
        const [usedStr, maxStr] = callLimit.split('/');
        const used = Number(usedStr);
        const max = Number(maxStr);
        if (Number.isFinite(used) && Number.isFinite(max) && max > 0 && used / max >= 0.85) {
          await sleep(Math.min(retryBaseDelayMs, 500));
        }
      }

      return resp;
    } catch (err) {
      const status = err && err.response ? err.response.status : null;
      const isTransient =
        status === 429 ||
        (status && status >= 500) ||
        (err && ['ECONNABORTED', 'ECONNRESET', 'ETIMEDOUT'].includes(err.code));

      if (isTransient && attempt < maxRetries) {
        attempt += 1;
        const retryAfterSec =
          err && err.response && err.response.headers && Number(err.response.headers['retry-after']);
        const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 2000)
          : retryBaseDelayMs * Math.pow(2, attempt - 1);
        await sleep(delayMs);
        continue;
      }

      throw mapAxiosError(err, 'Shopify Admin API request failed.', 'SHOPIFY_API_ERROR', 502);
    }
  }
}

async function shopifyAdminPaginatedGet({
  initialUrl,
  accessToken,
  resultKey,
  httpClient = axios,
  maxPages = 20,
  retryBaseDelayMs = 250,
}) {
  const items = [];
  let nextUrl = initialUrl;
  let pagesFetched = 0;

  while (nextUrl && pagesFetched < maxPages) {
    const resp = await shopifyAdminRequest({
      method: 'GET',
      url: nextUrl,
      accessToken,
      httpClient,
      retryBaseDelayMs,
    });
    const payload = resp && resp.data ? resp.data : {};
    const pageItems = Array.isArray(payload[resultKey]) ? payload[resultKey] : [];
    items.push(...pageItems);
    pagesFetched += 1;

    const linkHeader = resp && resp.headers ? resp.headers.link || resp.headers.Link : null;
    nextUrl = extractNextPageUrl(linkHeader);
  }

  return {
    items,
    pages_fetched: pagesFetched,
    has_more: Boolean(nextUrl),
  };
}

function normalizeShopifyProduct(rawProduct, tenantId, shopDomain, syncedAt = new Date()) {
  const variants = Array.isArray(rawProduct.variants)
    ? rawProduct.variants.map((v) => ({
        shopify_variant_id: v.id ? String(v.id) : null,
        title: v.title || null,
        sku: v.sku || null,
        price: v.price !== undefined && v.price !== null ? String(v.price) : null,
        compare_at_price: v.compare_at_price || null,
        inventory_quantity: typeof v.inventory_quantity === 'number' ? v.inventory_quantity : null,
      }))
    : [];

  const images = Array.isArray(rawProduct.images)
    ? rawProduct.images.map((img) => ({
        shopify_image_id: img.id ? String(img.id) : null,
        src: img.src || null,
        alt: img.alt || null,
        position: img.position || null,
      }))
    : [];

  const primaryVariant = variants.length > 0 ? variants[0] : null;
  const primaryPrice = primaryVariant && primaryVariant.price !== null ? Number(primaryVariant.price) : null;
  const primaryCompareAtPrice =
    primaryVariant && primaryVariant.compare_at_price !== null ? Number(primaryVariant.compare_at_price) : null;
  const numericInventories = variants
    .map((v) => v.inventory_quantity)
    .filter((qty) => typeof qty === 'number' && Number.isFinite(qty));
  const totalInventory =
    numericInventories.length > 0
      ? numericInventories.reduce((acc, qty) => acc + qty, 0)
      : null;

  const rawBodyHtml = rawProduct.body_html ? String(rawProduct.body_html) : '';
  const plainDescription = rawBodyHtml
    ? rawBodyHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const tagsList = Array.isArray(rawProduct.tags)
    ? rawProduct.tags.map((t) => String(t).trim()).filter(Boolean)
    : String(rawProduct.tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

  return {
    tenant_id: String(tenantId),
    shop_domain: String(shopDomain),
    shopify_product_id: String(rawProduct.id),
    title: rawProduct.title ? String(rawProduct.title) : '',
    description: plainDescription,
    body_html: rawBodyHtml || null,
    handle: rawProduct.handle ? String(rawProduct.handle) : null,
    status: rawProduct.status ? String(rawProduct.status) : 'active',
    vendor: rawProduct.vendor ? String(rawProduct.vendor) : null,
    product_type: rawProduct.product_type ? String(rawProduct.product_type) : null,
    tags: tagsList,
    sku: primaryVariant ? primaryVariant.sku : null,
    price: Number.isFinite(primaryPrice) ? primaryPrice : null,
    compare_at_price: Number.isFinite(primaryCompareAtPrice) ? primaryCompareAtPrice : null,
    inventory_quantity: totalInventory,
    variants,
    images,
    primary_image: (rawProduct.image && rawProduct.image.src) || (images[0] && images[0].src) || null,
    published_at: rawProduct.published_at ? new Date(rawProduct.published_at) : null,
    created_at_shopify: rawProduct.created_at ? new Date(rawProduct.created_at) : null,
    updated_at_shopify: rawProduct.updated_at ? new Date(rawProduct.updated_at) : null,
    synced_at: syncedAt,
    isDeleted: false,
  };
}

function normalizeShopifyOrder(rawOrder, tenantId, shopDomain, syncedAt = new Date()) {
  const lineItems = Array.isArray(rawOrder.line_items)
    ? rawOrder.line_items.map((li) => ({
        shopify_line_item_id: li.id ? String(li.id) : null,
        shopify_product_id: li.product_id ? String(li.product_id) : null,
        shopify_variant_id: li.variant_id ? String(li.variant_id) : null,
        title: li.title || null,
        sku: li.sku || null,
        quantity: typeof li.quantity === 'number' ? li.quantity : 1,
        price: li.price !== undefined && li.price !== null ? String(li.price) : null,
      }))
    : [];

  const discountCodes = Array.isArray(rawOrder.discount_codes)
    ? rawOrder.discount_codes.map((d) => ({
        code: d.code || null,
        amount: d.amount || null,
        type: d.type || null,
      }))
    : [];

  return {
    tenant_id: String(tenantId),
    shop_domain: String(shopDomain),
    shopify_order_id: String(rawOrder.id),
    order_number: rawOrder.order_number !== undefined && rawOrder.order_number !== null ? String(rawOrder.order_number) : null,
    name: rawOrder.name ? String(rawOrder.name) : null,
    currency: rawOrder.currency ? String(rawOrder.currency) : 'USD',
    total_price: rawOrder.total_price !== undefined && rawOrder.total_price !== null ? String(rawOrder.total_price) : '0.00',
    subtotal_price: rawOrder.subtotal_price !== undefined && rawOrder.subtotal_price !== null ? String(rawOrder.subtotal_price) : null,
    total_tax: rawOrder.total_tax !== undefined && rawOrder.total_tax !== null ? String(rawOrder.total_tax) : null,
    financial_status: rawOrder.financial_status ? String(rawOrder.financial_status) : null,
    fulfillment_status: rawOrder.fulfillment_status ? String(rawOrder.fulfillment_status) : null,
    referring_site: rawOrder.referring_site || null,
    landing_site: rawOrder.landing_site || null,
    discount_codes: discountCodes,
    line_items: lineItems,
    created_at_shopify: rawOrder.created_at ? new Date(rawOrder.created_at) : null,
    updated_at_shopify: rawOrder.updated_at ? new Date(rawOrder.updated_at) : null,
    synced_at: syncedAt,
    isDeleted: false,
  };
}

async function markStoreSyncOutcome({ tenant, store, masterDb, status, errorMessage = null, reauthRequired = false }) {
  const now = new Date();
  const storeUpdate = {
    last_sync_status: status,
    last_sync_error: errorMessage,
    updatedAt: now,
  };
  if (status === 'completed') {
    storeUpdate.last_synced_at = now;
    storeUpdate.reauthorization_required = false;
  }
  if (reauthRequired) {
    storeUpdate.reauthorization_required = true;
    storeUpdate.connection_status = 'error';
  }

  await masterDb.collection(STORES_COLLECTION).updateOne({ _id: store._id }, { $set: storeUpdate });

  const tenantSummary = {
    ...(status === 'completed' ? { shopify_last_synced_at: now } : {}),
    ...(reauthRequired ? { shopify_connected: false, shopify_status: 'error' } : {}),
  };
  if (Object.keys(tenantSummary).length > 0) {
    await syncTenantShopifySummary(masterDb, String(store.tenant_id), tenantSummary, tenant);
  }
}

async function syncProducts({
  tenant,
  masterDb: providedDb = null,
  httpClient = axios,
  limit = 50,
  maxPages = 20,
  retryBaseDelayMs = 250,
}) {
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);
  const config = getShopifyConfig();
  const { tenantId, store, accessToken } = await getActiveStoreWithToken(tenant, masterDb);

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 250);
  const initialUrl = `https://${store.shop_domain}/admin/api/${config.apiVersion}/products.json?limit=${safeLimit}`;

  let paginated;
  try {
    paginated = await shopifyAdminPaginatedGet({
      initialUrl,
      accessToken,
      resultKey: 'products',
      httpClient,
      maxPages,
      retryBaseDelayMs,
    });
  } catch (err) {
    const isAuthError =
      err instanceof ShopifyIntegrationError && (err.statusCode === 401 || err.statusCode === 403);
    await markStoreSyncOutcome({
      tenant,
      store,
      masterDb,
      status: 'failed',
      errorMessage: err.message,
      reauthRequired: isAuthError,
    });
    throw err;
  }

  const { items, pages_fetched, has_more } = paginated;
  const syncedAt = new Date();
  let upserted = 0;

  for (const rawProduct of items) {
    if (!rawProduct || !rawProduct.id) continue;
    const doc = normalizeShopifyProduct(rawProduct, tenantId, store.shop_domain, syncedAt);
    await masterDb.collection(PRODUCTS_COLLECTION).updateOne(
      { tenant_id: tenantId, shopify_product_id: doc.shopify_product_id },
      { $set: doc, $setOnInsert: { createdAt: syncedAt } },
      { upsert: true }
    );
    upserted += 1;
  }

  await markStoreSyncOutcome({ tenant, store, masterDb, status: 'completed' });

  return {
    shop_domain: store.shop_domain,
    synced_count: upserted,
    pages_fetched,
    has_more,
    synced_at: syncedAt.toISOString(),
  };
}

async function syncOrders({
  tenant,
  masterDb: providedDb = null,
  httpClient = axios,
  status = 'any',
  limit = 50,
  maxPages = 20,
  retryBaseDelayMs = 250,
}) {
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);
  const config = getShopifyConfig();
  const { tenantId, store, accessToken } = await getActiveStoreWithToken(tenant, masterDb);

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 250);
  const safeStatus = encodeURIComponent(String(status || 'any'));
  const initialUrl = `https://${store.shop_domain}/admin/api/${config.apiVersion}/orders.json?status=${safeStatus}&limit=${safeLimit}`;

  let paginated;
  try {
    paginated = await shopifyAdminPaginatedGet({
      initialUrl,
      accessToken,
      resultKey: 'orders',
      httpClient,
      maxPages,
      retryBaseDelayMs,
    });
  } catch (err) {
    const isAuthError =
      err instanceof ShopifyIntegrationError && (err.statusCode === 401 || err.statusCode === 403);
    await markStoreSyncOutcome({
      tenant,
      store,
      masterDb,
      status: 'failed',
      errorMessage: err.message,
      reauthRequired: isAuthError,
    });
    throw err;
  }

  const { items, pages_fetched, has_more } = paginated;
  const syncedAt = new Date();
  let upserted = 0;

  for (const rawOrder of items) {
    if (!rawOrder || !rawOrder.id) continue;
    const doc = normalizeShopifyOrder(rawOrder, tenantId, store.shop_domain, syncedAt);
    await masterDb.collection(ORDERS_COLLECTION).updateOne(
      { tenant_id: tenantId, shopify_order_id: doc.shopify_order_id },
      { $set: doc, $setOnInsert: { createdAt: syncedAt } },
      { upsert: true }
    );
    upserted += 1;
  }

  await markStoreSyncOutcome({ tenant, store, masterDb, status: 'completed' });

  return {
    shop_domain: store.shop_domain,
    synced_count: upserted,
    pages_fetched,
    has_more,
    synced_at: syncedAt.toISOString(),
  };
}

async function syncAll({
  tenant,
  scope = 'all',
  background = false,
  limit = 50,
  maxPages = 20,
  retryBaseDelayMs = 250,
  masterDb: providedDb = null,
  httpClient = axios,
  backgroundDispatcher = null,
}) {
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);
  const { tenantId, store } = await getActiveStoreWithToken(tenant, masterDb);

  const normalizedScope = ['products', 'orders', 'all'].includes(String(scope || '').toLowerCase())
    ? String(scope).toLowerCase()
    : 'all';

  const startedAt = new Date();
  const jobDoc = {
    tenant_id: tenantId,
    shop_domain: store.shop_domain,
    scope: normalizedScope,
    status: 'in_progress',
    products_synced: 0,
    orders_synced: 0,
    error_message: null,
    started_at: startedAt,
    completed_at: null,
    created_at: startedAt,
    updated_at: startedAt,
  };
  const jobInsert = await masterDb.collection(SYNC_JOBS_COLLECTION).insertOne(jobDoc);
  const jobId = jobInsert.insertedId;

  await masterDb.collection(STORES_COLLECTION).updateOne(
    { _id: store._id },
    { $set: { last_sync_status: 'in_progress', last_sync_error: null, updatedAt: startedAt } }
  );

  const executeJob = async () => {
    try {
      let prodRes = null;
      let orderRes = null;
      if (normalizedScope === 'all' || normalizedScope === 'products') {
        prodRes = await syncProducts({ tenant, masterDb, httpClient, limit, maxPages, retryBaseDelayMs });
      }
      if (normalizedScope === 'all' || normalizedScope === 'orders') {
        orderRes = await syncOrders({ tenant, masterDb, httpClient, limit, maxPages, retryBaseDelayMs });
      }
      const completedAt = new Date();
      const productsSynced = prodRes ? prodRes.synced_count : 0;
      const ordersSynced = orderRes ? orderRes.synced_count : 0;
      await masterDb.collection(SYNC_JOBS_COLLECTION).updateOne(
        { _id: jobId },
        {
          $set: {
            status: 'completed',
            products_synced: productsSynced,
            orders_synced: ordersSynced,
            completed_at: completedAt,
            updated_at: completedAt,
          },
        }
      );
      return {
        job_id: String(jobId),
        status: 'completed',
        scope: normalizedScope,
        shop_domain: store.shop_domain,
        products_synced: productsSynced,
        orders_synced: ordersSynced,
        completed_at: completedAt.toISOString(),
      };
    } catch (err) {
      const failedAt = new Date();
      await masterDb.collection(SYNC_JOBS_COLLECTION).updateOne(
        { _id: jobId },
        {
          $set: {
            status: 'failed',
            error_message: err.message,
            completed_at: failedAt,
            updated_at: failedAt,
          },
        }
      );
      throw err;
    }
  };

  if (background) {
    const runBg = () =>
      executeJob().catch((err) => {
        if (typeof sails !== 'undefined' && sails.log) {
          sails.log.error('ShopifyService.syncAll background error:', err.message);
        }
      });
    if (typeof backgroundDispatcher === 'function') {
      backgroundDispatcher(runBg);
    } else {
      setImmediate(runBg);
    }
    return {
      job_id: String(jobId),
      status: 'in_progress',
      queued: true,
      scope: normalizedScope,
      shop_domain: store.shop_domain,
      started_at: startedAt.toISOString(),
    };
  }

  return await executeJob();
}

async function getSyncStatus({ tenant, masterDb: providedDb = null }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }
  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);

  const [store, productCount, orderCount, jobsCursor] = await Promise.all([
    masterDb.collection(STORES_COLLECTION).findOne({
      tenant_id: tenantId,
      connection_status: { $in: ['connected', 'error'] },
      isDeleted: false,
    }),
    countCollectionDocs(masterDb, PRODUCTS_COLLECTION, { tenant_id: tenantId, isDeleted: { $ne: true } }),
    countCollectionDocs(masterDb, ORDERS_COLLECTION, { tenant_id: tenantId, isDeleted: { $ne: true } }),
    masterDb.collection(SYNC_JOBS_COLLECTION).find({ tenant_id: tenantId }),
  ]);

  const rawJobs = typeof jobsCursor.toArray === 'function' ? await jobsCursor.toArray() : [];
  const recentJobs = rawJobs
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
    .slice(0, 10)
    .map((j) => ({
      job_id: j._id ? String(j._id) : null,
      scope: j.scope || 'all',
      status: j.status || 'completed',
      products_synced: j.products_synced || 0,
      orders_synced: j.orders_synced || 0,
      error_message: j.error_message || null,
      started_at: j.started_at || null,
      completed_at: j.completed_at || null,
    }));

  return {
    connected: Boolean(store && store.connection_status === 'connected' && !store.reauthorization_required),
    reauthorization_required: Boolean(store && (store.reauthorization_required || store.connection_status === 'error')),
    shop_domain: store ? store.shop_domain : null,
    sync_status: store ? store.last_sync_status || 'idle' : 'disconnected',
    last_synced_at: store ? store.last_synced_at || null : null,
    last_error: store ? store.last_sync_error || null : null,
    product_count: productCount,
    order_count: orderCount,
    recent_jobs: recentJobs,
  };
}

async function listSyncedProducts({ tenant, masterDb: providedDb = null, page = 1, count = 25, search = '' }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }
  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);
  const safePage = Math.max(Number(page) || 1, 1);
  const safeCount = Math.min(Math.max(Number(count) || 25, 1), 100);
  const filter = { tenant_id: tenantId, isDeleted: { $ne: true } };
  if (search && String(search).trim()) {
    filter.title = { $regex: String(search).trim(), $options: 'i' };
  }
  const cursor = masterDb.collection(PRODUCTS_COLLECTION).find(filter);
  const allRows = typeof cursor.toArray === 'function' ? await cursor.toArray() : [];
  const total = allRows.length;
  const start = (safePage - 1) * safeCount;
  return {
    items: allRows.slice(start, start + safeCount),
    total,
    page: safePage,
    count: safeCount,
  };
}

async function listSyncedOrders({ tenant, masterDb: providedDb = null, page = 1, count = 25, financialStatus = '' }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }
  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);
  const safePage = Math.max(Number(page) || 1, 1);
  const safeCount = Math.min(Math.max(Number(count) || 25, 1), 100);
  const filter = { tenant_id: tenantId, isDeleted: { $ne: true } };
  if (financialStatus && String(financialStatus).trim()) {
    filter.financial_status = String(financialStatus).trim();
  }
  const cursor = masterDb.collection(ORDERS_COLLECTION).find(filter);
  const allRows = typeof cursor.toArray === 'function' ? await cursor.toArray() : [];
  const total = allRows.length;
  const start = (safePage - 1) * safeCount;
  return {
    items: allRows.slice(start, start + safeCount),
    total,
    page: safePage,
    count: safeCount,
  };
}

async function registerWebhooks({
  tenant,
  topics = DEFAULT_WEBHOOK_TOPICS,
  webhookAddress = null,
  masterDb: providedDb = null,
  httpClient = axios,
}) {
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);
  const config = getShopifyConfig();
  const targetAddress = String(webhookAddress || config.webhookUrl || '').trim();
  if (!targetAddress || !targetAddress.startsWith('https://')) {
    throw new ShopifyIntegrationError(
      'HTTPS webhook URL is required to register Shopify webhooks.',
      400,
      'INVALID_WEBHOOK_URL'
    );
  }

  const { store, accessToken } = await getActiveStoreWithToken(tenant, masterDb);
  const registered = [];
  const skipped = [];

  for (const topic of topics) {
    try {
      const resp = await shopifyAdminRequest({
        method: 'POST',
        url: `https://${store.shop_domain}/admin/api/${config.apiVersion}/webhooks.json`,
        accessToken,
        data: {
          webhook: {
            topic,
            address: targetAddress,
            format: 'json',
          },
        },
        httpClient,
      });
      registered.push({
        topic,
        shopify_webhook_id: resp && resp.data && resp.data.webhook ? String(resp.data.webhook.id) : null,
      });
    } catch (err) {
      if (err instanceof ShopifyIntegrationError && err.statusCode === 422) {
        skipped.push({ topic, reason: 'already_registered' });
      } else {
        throw err;
      }
    }
  }

  return {
    shop_domain: store.shop_domain,
    webhook_address: targetAddress,
    registered,
    skipped,
  };
}

async function processWebhookEventAsync({ topic, shopDomain, payload, store, masterDb }) {
  const tenantId = String(store.tenant_id);
  const now = new Date();

  if (topic === 'products/create' || topic === 'products/update') {
    if (payload && payload.id) {
      const doc = normalizeShopifyProduct(payload, tenantId, shopDomain, now);
      await masterDb.collection(PRODUCTS_COLLECTION).updateOne(
        { tenant_id: tenantId, shopify_product_id: doc.shopify_product_id },
        { $set: doc, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
    }
  } else if (topic === 'products/delete') {
    if (payload && payload.id) {
      await masterDb.collection(PRODUCTS_COLLECTION).updateOne(
        { tenant_id: tenantId, shopify_product_id: String(payload.id) },
        { $set: { isDeleted: true, synced_at: now } }
      );
    }
  } else if (topic === 'orders/create' || topic === 'orders/updated') {
    if (payload && payload.id) {
      const doc = normalizeShopifyOrder(payload, tenantId, shopDomain, now);
      await masterDb.collection(ORDERS_COLLECTION).updateOne(
        { tenant_id: tenantId, shopify_order_id: doc.shopify_order_id },
        { $set: doc, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
      if (store.tracking_enabled !== false) {
        const trackKey = `order_${topic}:${String(payload.id)}`;
        await recordTrackingEventInternal({
          tenantId,
          store,
          masterDb,
          eventType: 'purchase_completed',
          idempotencyKey: trackKey,
          payload: {
            shopify_order_id: String(payload.id),
            order_number: doc.order_number,
            currency: doc.currency,
            total_price: doc.total_price,
            line_items_count: doc.line_items.length,
            discount_codes: doc.discount_codes,
            referring_site: doc.referring_site,
            landing_site: doc.landing_site,
          },
          occurredAt: doc.updated_at_shopify || doc.created_at_shopify || now,
        });
      }
    }
  }

  await masterDb.collection(STORES_COLLECTION).updateOne(
    { _id: store._id },
    { $set: { last_synced_at: now, last_sync_status: 'completed', updatedAt: now } }
  );
}

async function recordTrackingEventInternal({
  tenantId,
  store,
  masterDb,
  eventType,
  idempotencyKey,
  payload = {},
  occurredAt = new Date(),
}) {
  const cleanEvent = String(eventType || '').trim().toLowerCase();
  if (!SUPPORTED_TRACKING_EVENTS.has(cleanEvent)) {
    throw new ShopifyIntegrationError(
      `Unsupported Shopify tracking event '${cleanEvent}'. Supported: ${Array.from(SUPPORTED_TRACKING_EVENTS).join(', ')}`,
      400,
      'INVALID_TRACKING_EVENT'
    );
  }

  const keyStr =
    idempotencyKey && String(idempotencyKey).trim()
      ? String(idempotencyKey).trim()
      : crypto
          .createHash('sha256')
          .update(`${tenantId}:${cleanEvent}:${JSON.stringify(payload || {})}`)
          .digest('hex');

  const safePayload = {
    shopify_product_id: payload.shopify_product_id ? String(payload.shopify_product_id) : null,
    shopify_variant_id: payload.shopify_variant_id ? String(payload.shopify_variant_id) : null,
    shopify_order_id: payload.shopify_order_id ? String(payload.shopify_order_id) : null,
    order_number: payload.order_number ? String(payload.order_number) : null,
    currency: payload.currency ? String(payload.currency) : null,
    total_price: payload.total_price !== undefined && payload.total_price !== null ? String(payload.total_price) : null,
    quantity: typeof payload.quantity === 'number' ? payload.quantity : null,
    campaign_unique_id: payload.campaign_unique_id ? String(payload.campaign_unique_id) : null,
    affiliate_id: payload.affiliate_id ? String(payload.affiliate_id) : null,
    referring_site: payload.referring_site ? String(payload.referring_site) : null,
    landing_site: payload.landing_site ? String(payload.landing_site) : null,
    discount_codes: Array.isArray(payload.discount_codes) ? payload.discount_codes : [],
    line_items_count: typeof payload.line_items_count === 'number' ? payload.line_items_count : null,
  };

  try {
    await masterDb.collection(TRACKING_EVENTS_COLLECTION).insertOne({
      tenant_id: String(tenantId),
      shop_domain: store.shop_domain,
      event_type: cleanEvent,
      idempotency_key: keyStr,
      payload: safePayload,
      occurred_at: occurredAt instanceof Date ? occurredAt : new Date(occurredAt),
      created_at: new Date(),
    });
  } catch (dbErr) {
    if (dbErr && dbErr.code === 11000) {
      return { recorded: true, duplicate: true, event_type: cleanEvent, idempotency_key: keyStr };
    }
    throw new ShopifyIntegrationError('Failed recording Shopify tracking event.', 500, 'DATABASE_ERROR');
  }

  await masterDb.collection(STORES_COLLECTION).updateOne(
    { _id: store._id },
    { $set: { last_tracking_event_at: new Date(), updatedAt: new Date() } }
  );

  return { recorded: true, duplicate: false, event_type: cleanEvent, idempotency_key: keyStr };
}

async function trackStorefrontEvent({
  tenant = null,
  shopDomain = null,
  eventType,
  eventId = null,
  payload = {},
  masterDb: providedDb = null,
}) {
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);

  let store = null;
  if (tenant && (tenant.id || tenant._id)) {
    const tenantId = String(tenant.id || tenant._id);
    store = await masterDb.collection(STORES_COLLECTION).findOne({
      tenant_id: tenantId,
      connection_status: 'connected',
      isDeleted: false,
    });
    if (shopDomain && store && normalizeShopDomain(shopDomain) !== store.shop_domain) {
      throw new ShopifyIntegrationError(
        'Store domain does not match authenticated tenant Shopify connection.',
        403,
        'CROSS_TENANT_FORBIDDEN'
      );
    }
  } else if (shopDomain) {
    const normalizedShop = normalizeShopDomain(shopDomain);
    store = await masterDb.collection(STORES_COLLECTION).findOne({
      shop_domain: normalizedShop,
      connection_status: 'connected',
      isDeleted: false,
    });
  } else {
    throw new ShopifyIntegrationError('Tenant context or Shopify shop domain is required.', 400, 'MISSING_SHOP_DOMAIN');
  }

  if (!store) {
    throw new ShopifyIntegrationError('No connected Shopify store found for tracking event.', 404, 'STORE_NOT_CONNECTED');
  }
  if (store.tracking_enabled === false) {
    return { recorded: false, ignored: true, reason: 'tracking_disabled' };
  }

  return await recordTrackingEventInternal({
    tenantId: String(store.tenant_id),
    store,
    masterDb,
    eventType,
    idempotencyKey: eventId,
    payload,
  });
}

async function getTrackingSummary({ tenant, masterDb: providedDb = null }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }
  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);

  const [store, eventsCursor] = await Promise.all([
    masterDb.collection(STORES_COLLECTION).findOne({
      tenant_id: tenantId,
      connection_status: { $in: ['connected', 'error'] },
      isDeleted: false,
    }),
    masterDb.collection(TRACKING_EVENTS_COLLECTION).find({ tenant_id: tenantId }),
  ]);

  const rows = typeof eventsCursor.toArray === 'function' ? await eventsCursor.toArray() : [];
  const counts = {
    product_viewed: 0,
    add_to_cart: 0,
    checkout_initiated: 0,
    purchase_completed: 0,
  };
  for (const r of rows) {
    if (counts[r.event_type] !== undefined) {
      counts[r.event_type] += 1;
    }
  }

  return {
    connected: Boolean(store && store.connection_status === 'connected'),
    tracking_enabled: store ? store.tracking_enabled !== false : false,
    shop_domain: store ? store.shop_domain : null,
    last_event_at: store ? store.last_tracking_event_at || null : null,
    total_events: rows.length,
    event_counts: counts,
    supported_events: Array.from(SUPPORTED_TRACKING_EVENTS),
  };
}

async function updateTrackingSettings({ tenant, trackingEnabled, masterDb: providedDb = null }) {
  if (!tenant || (!tenant.id && !tenant._id)) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }
  const tenantId = String(tenant.id || tenant._id);
  const masterDb = await resolveDb(providedDb);

  const store = await masterDb.collection(STORES_COLLECTION).findOne({
    tenant_id: tenantId,
    connection_status: { $in: ['connected', 'error'] },
    isDeleted: false,
  });
  if (!store) {
    throw new ShopifyIntegrationError('No connected Shopify store found for this tenant.', 404, 'STORE_NOT_CONNECTED');
  }

  const enabled = Boolean(trackingEnabled);
  await masterDb.collection(STORES_COLLECTION).updateOne(
    { _id: store._id, tenant_id: tenantId },
    { $set: { tracking_enabled: enabled, updatedAt: new Date() } }
  );

  return {
    shop_domain: store.shop_domain,
    tracking_enabled: enabled,
  };
}

async function listAdminIntegrations({
  masterDb: providedDb = null,
  page = 1,
  limit = 20,
  search = '',
  connectionStatus = '',
  syncStatus = '',
}) {
  const masterDb = await resolveDb(providedDb);
  const safePage = Math.max(Number(page) || 1, 1);
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const searchLower = String(search || '').trim().toLowerCase();
  const connFilter = String(connectionStatus || '').trim().toLowerCase();
  const syncFilter = String(syncStatus || '').trim().toLowerCase();

  const [tenantsCursor, storesCursor, productsCursor, jobsCursor, trackingCursor] = await Promise.all([
    masterDb.collection('tenants').find({ isDeleted: { $ne: true } }),
    masterDb.collection(STORES_COLLECTION).find({ isDeleted: { $ne: true } }),
    masterDb.collection(PRODUCTS_COLLECTION).find({ isDeleted: { $ne: true } }),
    masterDb.collection(SYNC_JOBS_COLLECTION).find({}),
    masterDb.collection(TRACKING_EVENTS_COLLECTION).find({}),
  ]);

  const [tenants, stores, products, jobs, trackingEvents] = await Promise.all([
    typeof tenantsCursor.toArray === 'function' ? tenantsCursor.toArray() : [],
    typeof storesCursor.toArray === 'function' ? storesCursor.toArray() : [],
    typeof productsCursor.toArray === 'function' ? productsCursor.toArray() : [],
    typeof jobsCursor.toArray === 'function' ? jobsCursor.toArray() : [],
    typeof trackingCursor.toArray === 'function' ? trackingCursor.toArray() : [],
  ]);

  const storeByTenant = new Map();
  for (const s of stores) {
    const tid = String(s.tenant_id);
    const existing = storeByTenant.get(tid);
    if (!existing || s.connection_status === 'connected' || s.connection_status === 'error') {
      storeByTenant.set(tid, s);
    }
  }

  const productCountByTenant = new Map();
  for (const p of products) {
    const tid = String(p.tenant_id);
    productCountByTenant.set(tid, (productCountByTenant.get(tid) || 0) + 1);
  }

  const trackingCountByTenant = new Map();
  for (const e of trackingEvents) {
    const tid = String(e.tenant_id);
    trackingCountByTenant.set(tid, (trackingCountByTenant.get(tid) || 0) + 1);
  }

  const latestErrorsByTenant = new Map();
  for (const j of jobs) {
    if (j.status === 'failed' && j.error_message) {
      const tid = String(j.tenant_id);
      if (!latestErrorsByTenant.has(tid)) latestErrorsByTenant.set(tid, []);
      latestErrorsByTenant.get(tid).push({
        job_id: j._id ? String(j._id) : null,
        scope: j.scope || 'all',
        message: j.error_message,
        occurred_at: j.completed_at || j.created_at || null,
      });
    }
  }

  const rows = tenants.map((t) => {
    const tid = String(t.id || t._id);
    const store = storeByTenant.get(tid) || null;
    const status = store ? store.connection_status : (t.shopify_status || 'not_connected');
    const reauth = Boolean(store && (store.reauthorization_required || store.connection_status === 'error'));
    const syncState = store ? store.last_sync_status || 'idle' : 'idle';
    const errors = (latestErrorsByTenant.get(tid) || []).slice(0, 3);
    if (store && store.last_sync_error && errors.length === 0) {
      errors.push({ message: store.last_sync_error, occurred_at: store.updatedAt || null });
    }

    return {
      tenant_id: tid,
      business_name: t.business_name || t.brand_name || null,
      subdomain: t.subdomain || null,
      admin_email: t.admin_email || null,
      shop_domain: store ? store.shop_domain : (t.shopify_shop_domain || null),
      shopify_shop_id: store ? store.shopify_shop_id : (t.shopify_shop_id || null),
      shop_name: store ? store.shop_name : null,
      connection_status: reauth ? 'reauthorization_required' : status,
      reauthorization_required: reauth,
      connected_at: store ? store.connected_at || null : (t.shopify_connected_at || null),
      last_synced_at: store ? store.last_synced_at || null : (t.shopify_last_synced_at || null),
      sync_status: syncState,
      product_count: productCountByTenant.get(tid) || 0,
      tracking_status: {
        enabled: Boolean(store && store.connection_status === 'connected' && store.tracking_enabled !== false),
        total_events: trackingCountByTenant.get(tid) || 0,
        last_event_at: store ? store.last_tracking_event_at || null : null,
      },
      recent_errors: errors,
    };
  });

  const kpis = {
    total_tenants: rows.length,
    connected: rows.filter((r) => r.connection_status === 'connected').length,
    disconnected: rows.filter((r) => r.connection_status === 'disconnected' || r.connection_status === 'not_connected').length,
    reauthorization_required: rows.filter((r) => r.reauthorization_required).length,
    sync_failed: rows.filter((r) => r.sync_status === 'failed').length,
  };

  const filtered = rows.filter((r) => {
    if (connFilter && r.connection_status !== connFilter) return false;
    if (syncFilter && r.sync_status !== syncFilter) return false;
    if (searchLower) {
      const hay = [r.tenant_id, r.business_name, r.subdomain, r.admin_email, r.shop_domain, r.shop_name]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(searchLower)) return false;
    }
    return true;
  });

  const start = (safePage - 1) * safeLimit;
  return {
    kpis,
    items: filtered.slice(start, start + safeLimit),
    total: filtered.length,
    page: safePage,
    limit: safeLimit,
  };
}

async function getAdminIntegrationDetails({ tenantId, masterDb: providedDb = null }) {
  const masterDb = await resolveDb(providedDb);
  const tenant = await findTenantById(masterDb, tenantId);
  if (!tenant) {
    throw new ShopifyIntegrationError('White-label tenant not found.', 404, 'TENANT_NOT_FOUND');
  }

  const tid = String(tenant.id || tenant._id);
  const [statusData, syncStatus, trackingSummary] = await Promise.all([
    getConnectionStatus({ tenant, masterDb }),
    getSyncStatus({ tenant, masterDb }),
    getTrackingSummary({ tenant, masterDb }),
  ]);

  const resolvedShopDomain = (statusData.store && statusData.store.shop_domain) || tenant.shopify_shop_domain || null;
  const webhookCursor = resolvedShopDomain
    ? masterDb.collection(WEBHOOK_EVENTS_COLLECTION).find({ shop_domain: resolvedShopDomain })
    : masterDb.collection(WEBHOOK_EVENTS_COLLECTION).find({ shop_domain: '__none__' });

  const rawWebhooks = typeof webhookCursor.toArray === 'function' ? await webhookCursor.toArray() : [];
  const recentWebhooks = rawWebhooks
    .sort((a, b) => new Date(b.received_at || 0).getTime() - new Date(a.received_at || 0).getTime())
    .slice(0, 15)
    .map((w) => ({
      webhook_id: w.webhook_id,
      topic: w.topic,
      shop_domain: w.shop_domain,
      status: w.status,
      received_at: w.received_at,
    }));

  return {
    tenant: {
      tenant_id: tid,
      business_name: tenant.business_name || null,
      subdomain: tenant.subdomain || null,
      admin_email: tenant.admin_email || null,
      status: tenant.status || null,
    },
    integration: statusData,
    sync: syncStatus,
    tracking: trackingSummary,
    recent_webhooks: recentWebhooks,
  };
}

async function handleWebhook({
  headers = {},
  rawBody = null,
  body = {},
  masterDb: providedDb = null,
  backgroundDispatcher = null,
}) {
  const config = getShopifyConfig();
  if (!config.apiSecret) {
    throw new ShopifyIntegrationError('Shopify API secret is not configured.', 503, 'SHOPIFY_NOT_CONFIGURED');
  }

  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    normalizedHeaders[String(k).toLowerCase()] = v;
  }

  const providedHmac = normalizedHeaders['x-shopify-hmac-sha256'];
  if (!verifyShopifyWebhookHmac(rawBody !== null && rawBody !== undefined ? rawBody : body, providedHmac, config.apiSecret)) {
    throw new ShopifyIntegrationError('Invalid Shopify webhook HMAC signature.', 401, 'INVALID_WEBHOOK_HMAC');
  }

  const topic = String(normalizedHeaders['x-shopify-topic'] || '').trim().toLowerCase();
  const rawShopDomain = normalizedHeaders['x-shopify-shop-domain'];
  const webhookId = String(normalizedHeaders['x-shopify-webhook-id'] || '').trim();

  if (!topic || !rawShopDomain) {
    throw new ShopifyIntegrationError('Missing required Shopify webhook headers.', 400, 'MISSING_WEBHOOK_HEADERS');
  }

  const shopDomain = normalizeShopDomain(String(rawShopDomain));
  const masterDb = await resolveDb(providedDb);
  await ensureShopifyIndexes(masterDb);

  const eventId =
    webhookId ||
    crypto
      .createHash('sha256')
      .update(`${topic}:${shopDomain}:`)
      .update(Buffer.isBuffer(rawBody) ? rawBody : JSON.stringify(body || {}))
      .digest('hex');

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  try {
    await masterDb.collection(WEBHOOK_EVENTS_COLLECTION).insertOne({
      webhook_id: eventId,
      topic,
      shop_domain: shopDomain,
      status: 'received',
      received_at: now,
      expires_at: expiresAt,
    });
  } catch (dbErr) {
    if (dbErr && dbErr.code === 11000) {
      return {
        received: true,
        duplicate: true,
        topic,
        shop_domain: shopDomain,
        webhook_id: eventId,
      };
    }
    throw new ShopifyIntegrationError('Failed recording webhook event.', 500, 'DATABASE_ERROR');
  }

  const activeStore = await masterDb.collection(STORES_COLLECTION).findOne({
    shop_domain: shopDomain,
    connection_status: 'connected',
    isDeleted: false,
  });

  if (!activeStore) {
    return {
      received: true,
      duplicate: false,
      ignored: true,
      reason: 'no_active_store_connection',
      topic,
      shop_domain: shopDomain,
      webhook_id: eventId,
    };
  }

  if (topic === 'app/uninstalled') {
    const tenant = await findTenantById(masterDb, activeStore.tenant_id);
    await masterDb.collection(STORES_COLLECTION).updateOne(
      { _id: activeStore._id, tenant_id: activeStore.tenant_id, connection_status: 'connected' },
      {
        $set: {
          connection_status: 'disconnected',
          encrypted_access_token: null,
          disconnected_at: now,
          disconnected_by: 'shopify_webhook:app/uninstalled',
          uninstalled_via_webhook: true,
          updatedAt: now,
        },
      }
    );

    await syncTenantShopifySummary(
      masterDb,
      activeStore.tenant_id,
      {
        shopify_connected: false,
        shopify_shop_domain: null,
        shopify_shop_id: null,
        shopify_status: 'disconnected',
        shopify_last_synced_at: now,
      },
      tenant
    );

    return {
      received: true,
      duplicate: false,
      uninstalled: true,
      topic,
      shop_domain: shopDomain,
      webhook_id: eventId,
    };
  }

  const runAsync = () =>
    processWebhookEventAsync({
      topic,
      shopDomain,
      payload: body,
      store: activeStore,
      masterDb,
    }).catch((err) => {
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error(`ShopifyService.handleWebhook background error (${topic}):`, err.message);
      }
    });

  if (typeof backgroundDispatcher === 'function') {
    backgroundDispatcher(runAsync);
  } else {
    setImmediate(runAsync);
  }

  return {
    received: true,
    duplicate: false,
    queued: true,
    topic,
    shop_domain: shopDomain,
    webhook_id: eventId,
  };
}

/**
 * Non-blocking helper invoked during white-label registration/onboarding.
 * If shopDomain is passed and Shopify OAuth is configured, returns an authorization URL;
 * otherwise returns capability metadata without blocking tenant registration.
 */
async function prepareOnboardingShopifyConnection({
  tenant,
  userId = null,
  shopDomain = null,
  returnUrl = null,
  masterDb = null,
}) {
  const capability = getProvisioningCapability();
  if (!shopDomain || !String(shopDomain).trim()) {
    return {
      status: 'not_requested',
      connected: false,
      provisioning_capability: capability,
    };
  }

  if (!capability.oauth_connection_supported) {
    return {
      status: 'not_configured',
      connected: false,
      message: 'Tenant registered. Shopify OAuth keys are not configured on the server yet; connect later once configured.',
      provisioning_capability: capability,
    };
  }

  try {
    const result = await initiateConnection({
      tenant,
      userId,
      shopDomain,
      returnUrl,
      masterDb,
    });
    return {
      status: 'pending_authorization',
      connected: false,
      ...result,
    };
  } catch (err) {
    return {
      status: 'connection_deferred',
      connected: false,
      error_code: err.code || 'SHOPIFY_INIT_FAILED',
      message: err.message,
      provisioning_capability: capability,
    };
  }
}

module.exports = {
  ShopifyIntegrationError,
  STORES_COLLECTION,
  STATES_COLLECTION,
  WEBHOOK_EVENTS_COLLECTION,
  PRODUCTS_COLLECTION,
  ORDERS_COLLECTION,
  SYNC_JOBS_COLLECTION,
  TRACKING_EVENTS_COLLECTION,
  SUPPORTED_TRACKING_EVENTS,
  DEFAULT_WEBHOOK_TOPICS,
  getShopifyConfig,
  getProvisioningCapability,
  normalizeShopDomain,
  encryptAccessToken,
  decryptAccessToken,
  verifyShopifyCallbackHmac,
  verifyShopifyWebhookHmac,
  verifyStateSignature,
  validateGrantedScopes,
  ensureShopifyIndexes,
  sanitizeStoreMetadata,
  initiateConnection,
  handleOAuthCallback,
  getConnectionStatus,
  disconnectStore,
  syncProducts,
  syncOrders,
  syncAll,
  getSyncStatus,
  listSyncedProducts,
  listSyncedOrders,
  registerWebhooks,
  handleWebhook,
  trackStorefrontEvent,
  getTrackingSummary,
  updateTrackingSettings,
  listAdminIntegrations,
  getAdminIntegrationDetails,
  prepareOnboardingShopifyConnection,
};
