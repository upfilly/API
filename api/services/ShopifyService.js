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
  const backBaseUrl = String(
    process.env.BACK_WEB_URL || cfg.BACK_WEB_URL || localConfig.BACK_WEB_URL || ''
  ).trim().replace(/\/+$/, '');
  const callbackUrl = explicitCallback || (backBaseUrl ? `${backBaseUrl}/api/whitelabel/shopify/callback` : '');

  const encryptionSecret = String(
    process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY ||
      cfg.SHOPIFY_TOKEN_ENCRYPTION_KEY ||
      process.env.CRYPTO_SECREATE_KEY ||
      cfg.CRYPTO_SECREATE_KEY ||
      localConfig.CRYPTO_SECREATE_KEY ||
      apiSecret ||
      ''
  ).trim();

  const partnerOrgId = String(process.env.SHOPIFY_PARTNER_ORG_ID || cfg.SHOPIFY_PARTNER_ORG_ID || '').trim();
  const partnerApiToken = String(process.env.SHOPIFY_PARTNER_API_TOKEN || cfg.SHOPIFY_PARTNER_API_TOKEN || '').trim();
  const stateTtlMs = Number(process.env.SHOPIFY_OAUTH_STATE_TTL_MS || cfg.SHOPIFY_OAUTH_STATE_TTL_MS) || DEFAULT_STATE_TTL_MS;

  return {
    apiKey,
    apiSecret,
    apiVersion,
    scopes: scopes.length > 0 ? scopes : DEFAULT_SCOPES.split(','),
    callbackUrl,
    encryptionSecret,
    partnerOrgId,
    partnerApiToken,
    stateTtlMs,
  };
}

function getProvisioningCapability() {
  const config = getShopifyConfig();
  const partnerConfigured = Boolean(config.partnerOrgId && config.partnerApiToken);
  const oauthConfigured = Boolean(config.apiKey && config.apiSecret && config.callbackUrl);

  return {
    store_creation_supported: partnerConfigured,
    oauth_connection_supported: oauthConfigured,
    mode: partnerConfigured ? 'partner_provisioning_and_oauth' : 'oauth_connect_only',
    partner_provisioning_note: partnerConfigured
      ? 'Shopify Partner credentials detected; verify Plus/Organization eligibility before calling provisioning endpoints.'
      : 'Automatic Shopify store creation is not available without eligible Shopify Partner provisioning credentials. Use OAuth 2.0 to connect an existing Shopify store or provision manually in Shopify Partners.',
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
    merchant_id: storeDoc.merchant_id || null,
    connection_status: storeDoc.connection_status || 'disconnected',
    granted_scopes: Array.isArray(storeDoc.granted_scopes) ? storeDoc.granted_scopes : [],
    connected_at: storeDoc.connected_at || null,
    last_synced_at: storeDoc.last_synced_at || null,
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
    merchant_id: null,
    connection_status: 'connected',
    encrypted_access_token: encryptedToken,
    token_key_version: 'v1',
    requested_scopes: requiredScopes,
    granted_scopes: granted,
    connected_at: connectedAt,
    last_synced_at: connectedAt,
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

async function getConnectionStatus({ tenant, masterDb: providedDb = null }) {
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
    return {
      connected: false,
      status: tenant.shopify_status || 'not_connected',
      store: null,
      provisioning_capability: getProvisioningCapability(),
    };
  }

  return {
    connected: true,
    status: 'connected',
    store: sanitizeStoreMetadata(activeStore),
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
  getShopifyConfig,
  getProvisioningCapability,
  normalizeShopDomain,
  encryptAccessToken,
  decryptAccessToken,
  verifyShopifyCallbackHmac,
  verifyStateSignature,
  validateGrantedScopes,
  ensureShopifyIndexes,
  sanitizeStoreMetadata,
  initiateConnection,
  handleOAuthCallback,
  getConnectionStatus,
  disconnectStore,
  prepareOnboardingShopifyConnection,
};
