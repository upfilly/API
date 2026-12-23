/**
 * Comprehensive mocked test suite for Multi-Tenant White-Label Shopify Integration.
 * Uses only Node built-in modules (assert, crypto) + in-memory mocked MongoDB & Shopify HTTP client.
 * Never calls real Shopify APIs or touches production databases.
 *
 * Run: node test/shopify.integration.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const { ObjectId } = require('mongodb');

// Configure isolated test environment variables before importing service/controller
process.env.NODE_ENV = 'test';
process.env.SHOPIFY_API_KEY = 'test_shopify_client_id';
process.env.SHOPIFY_API_SECRET = 'test_shopify_client_secret_value_123456';
process.env.SHOPIFY_SCOPES = 'read_products,read_orders';
process.env.SHOPIFY_API_VERSION = '2025-01';
process.env.SHOPIFY_CALLBACK_URL = 'https://api.test-upfilly.local/api/whitelabel/shopify/callback';
process.env.SHOPIFY_TOKEN_ENCRYPTION_KEY = 'test_token_encryption_secret_key_for_unit_tests';

const ShopifyService = require('../api/services/ShopifyService');
const WhiteLabelShopifyController = require('../api/controllers/WhiteLabelShopifyController');
const WhiteLabelAdminController = require('../api/controllers/WhiteLabelAdminController');
const policiesConfig = require('../config/policies');
const routesConfig = require('../config/routes');
const isAuthorizedPolicy = require('../api/policies/isAuthorized');

function createInMemoryMasterDb() {
  const collections = {
    tenants: [],
    whitelabel_shopify_oauth_states: [],
    whitelabel_shopify_stores: [],
  };

  function matchesFilter(doc, filter) {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      const actual = k === '_id' ? doc._id : doc[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof ObjectId) && !(v instanceof Date)) {
        if ('$ne' in v) {
          if (String(actual) === String(v.$ne) || actual === v.$ne) return false;
        }
        if ('$in' in v && Array.isArray(v.$in)) {
          if (!v.$in.includes(actual)) return false;
        }
        if ('$gt' in v) {
          if (!(actual && new Date(actual).getTime() > new Date(v.$gt).getTime())) return false;
        }
        if ('$regex' in v) {
          const flags = v.$options || '';
          const re = new RegExp(v.$regex, flags);
          if (!re.test(String(actual || ''))) return false;
        }
      } else {
        if (k === '_id' && actual && v) {
          if (String(actual) !== String(v)) return false;
        } else if (actual !== v) {
          return false;
        }
      }
    }
    return true;
  }

  return {
    collections,
    collection(name) {
      if (!collections[name]) collections[name] = [];
      const rows = collections[name];
      return {
        async createIndex() {
          return 'mock_idx';
        },
        async findOne(filter) {
          return rows.find((doc) => matchesFilter(doc, filter)) || null;
        },
        async countDocuments(filter) {
          return rows.filter((doc) => matchesFilter(doc, filter)).length;
        },
        find(filter) {
          const matched = rows.filter((doc) => matchesFilter(doc, filter));
          return {
            async toArray() {
              return matched.map((doc) => ({ ...doc }));
            },
          };
        },
        async insertOne(doc) {
          if (name === 'whitelabel_shopify_stores' && doc.connection_status === 'connected' && !doc.isDeleted) {
            const dupShop = rows.find(
              (r) => r.shop_domain === doc.shop_domain && r.connection_status === 'connected' && !r.isDeleted
            );
            const dupTenant = rows.find(
              (r) => r.tenant_id === doc.tenant_id && r.connection_status === 'connected' && !r.isDeleted
            );
            if (dupShop || dupTenant) {
              const dupErr = new Error('E11000 duplicate key error');
              dupErr.code = 11000;
              throw dupErr;
            }
          }
          if (name === 'whitelabel_shopify_webhook_events') {
            const dupEvt = rows.find((r) => r.webhook_id === doc.webhook_id);
            if (dupEvt) {
              const dupErr = new Error('E11000 duplicate key error');
              dupErr.code = 11000;
              throw dupErr;
            }
          }
          if (name === 'whitelabel_shopify_tracking_events') {
            const dupTrack = rows.find(
              (r) => r.tenant_id === doc.tenant_id && r.idempotency_key === doc.idempotency_key
            );
            if (dupTrack) {
              const dupErr = new Error('E11000 duplicate key error');
              dupErr.code = 11000;
              throw dupErr;
            }
          }
          const _id = doc._id || new ObjectId();
          const stored = { ...doc, _id };
          rows.push(stored);
          return { insertedId: _id };
        },
        async updateOne(filter, update, opts = {}) {
          const idx = rows.findIndex((doc) => matchesFilter(doc, filter));
          if (idx === -1) {
            if (opts.upsert && (update.$set || update.$setOnInsert)) {
              const _id = new ObjectId();
              rows.push({
                _id,
                ...filter,
                ...(update.$setOnInsert || {}),
                ...(update.$set || {}),
              });
              return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
            }
            return { matchedCount: 0, modifiedCount: 0 };
          }
          if (update.$set) {
            Object.assign(rows[idx], update.$set);
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter, update) {
          let modified = 0;
          for (const doc of rows) {
            if (matchesFilter(doc, filter)) {
              if (update.$set) Object.assign(doc, update.$set);
              modified++;
            }
          }
          return { matchedCount: modified, modifiedCount: modified };
        },
        async findOneAndUpdate(filter, update) {
          const idx = rows.findIndex((doc) => matchesFilter(doc, filter));
          if (idx === -1) return { value: null };
          if (update.$set) Object.assign(rows[idx], update.$set);
          return { value: { ...rows[idx] } };
        },
        async deleteOne(filter) {
          const idx = rows.findIndex((doc) => matchesFilter(doc, filter));
          if (idx === -1) return { deletedCount: 0 };
          rows.splice(idx, 1);
          return { deletedCount: 1 };
        },
      };
    },
  };
}

function createMockRes() {
  const result = { statusCode: 200, body: null, redirectUrl: null };
  const res = {
    status(code) {
      result.statusCode = code;
      return res;
    },
    json(payload) {
      result.body = payload;
      return result;
    },
    redirect(url) {
      result.redirectUrl = url;
      return result;
    },
  };
  return { res, result };
}

function signShopifyQuery(params, secret) {
  const pairs = Object.keys(params)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort()
    .map((k) => `${k}=${params[k]}`);
  const hmac = crypto.createHmac('sha256', secret).update(pairs.join('&')).digest('hex');
  return { ...params, hmac };
}

async function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  const TENANT_A_ID = new ObjectId('6b2000000000000000000001');
  const TENANT_B_ID = new ObjectId('6b2000000000000000000002');

  function seedBaseDb() {
    const masterDb = createInMemoryMasterDb();
    masterDb.collections.tenants.push(
      {
        _id: TENANT_A_ID,
        subdomain: 'acme',
        business_name: 'Acme WhiteLabel',
        admin_email: 'owner@acme.com',
        master_user_id: 'user_a',
        status: 'active',
        plan_status: 'active',
        shopify_connected: false,
        shopify_status: 'not_connected',
        isDeleted: false,
      },
      {
        _id: TENANT_B_ID,
        subdomain: 'beta',
        business_name: 'Beta WhiteLabel',
        admin_email: 'owner@beta.com',
        master_user_id: 'user_b',
        status: 'active',
        plan_status: 'active',
        shopify_connected: false,
        shopify_status: 'not_connected',
        isDeleted: false,
      }
    );
    return masterDb;
  }

  function createMockShopifyHttp({ access_token, shopId, domain = 'mock-store.myshopify.com', scope = 'read_products,read_orders' }) {
    return {
      async post() {
        return { data: { access_token, scope } };
      },
      async get() {
        return {
          data: {
            shop: {
              id: Number(shopId) || 123456,
              name: 'Mock Shopify Store',
              email: 'merchant@mock-store.com',
              domain,
              currency: 'USD',
              country_code: 'US',
              plan_name: 'basic',
            },
          },
          headers: {},
        };
      },
    };
  }

  test('Routes & Policies enforce auth on connect/status/disconnect and public callback', async () => {
    assert.strictEqual(routesConfig.routes['post /api/whitelabel/shopify/connect'], 'WhiteLabelShopifyController.connect');
    assert.strictEqual(routesConfig.routes['get /api/whitelabel/shopify/callback'], 'WhiteLabelShopifyController.callback');
    assert.strictEqual(routesConfig.routes['get /api/whitelabel/shopify/status'], 'WhiteLabelShopifyController.status');
    assert.strictEqual(routesConfig.routes['delete /api/whitelabel/shopify/disconnect'], 'WhiteLabelShopifyController.disconnect');
    assert.strictEqual(policiesConfig.policies.WhiteLabelShopifyController.callback, true);
    assert.strictEqual(policiesConfig.policies.WhiteLabelShopifyController.connect, undefined);

    const { res, result } = createMockRes();
    let nextCalled = false;
    await isAuthorizedPolicy({ headers: {}, query: {} }, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(result.statusCode, 401);
  });

  test('Shopify provisioning capability honestly reports oauth_connect_only without Partner creds', async () => {
    const cap = ShopifyService.getProvisioningCapability();
    assert.strictEqual(cap.oauth_connection_supported, true);
    assert.strictEqual(cap.store_creation_supported, false);
    assert.strictEqual(cap.mode, 'oauth_connect_only');
  });

  test('Invalid store domain validation rejects malformed, non-myshopify, IP, and insecure domains', async () => {
    const invalidDomains = [
      '',
      null,
      'evil.com',
      'myshopify.com',
      'myshopify.com.attacker.com',
      'http://acme-store.myshopify.com',
      'https://user:pass@acme-store.myshopify.com',
      'https://acme-store.myshopify.com/admin',
      '127.0.0.1',
    ];
    for (const d of invalidDomains) {
      assert.throws(() => ShopifyService.normalizeShopDomain(d), (err) => err.code === 'INVALID_SHOP_DOMAIN');
    }
    assert.strictEqual(
      ShopifyService.normalizeShopDomain('https://Acme-Store.myshopify.com/'),
      'acme-store.myshopify.com'
    );
  });

  test('OAuth initiation creates signed state, stores hash only, and builds HTTPS authorize URL', async () => {
    const masterDb = seedBaseDb();
    const { res, result } = createMockRes();
    await WhiteLabelShopifyController.connect(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        tenant: masterDb.collections.tenants[0],
        body: {
          shop_domain: 'https://acme-shop.myshopify.com',
          return_url: 'https://acme.upfilly.com/settings/integrations',
        },
      },
      res
    );

    assert.strictEqual(result.statusCode, 200);
    assert.strictEqual(result.body.success, true);
    const url = new URL(result.body.data.authorization_url);
    assert.strictEqual(url.origin, 'https://acme-shop.myshopify.com');
    assert.strictEqual(url.pathname, '/admin/oauth/authorize');
    assert.strictEqual(url.searchParams.get('client_id'), process.env.SHOPIFY_API_KEY);
    assert.strictEqual(url.searchParams.get('scope'), 'read_products,read_orders');
    assert.strictEqual(url.searchParams.get('redirect_uri'), process.env.SHOPIFY_CALLBACK_URL);
    const rawState = url.searchParams.get('state');
    assert(ShopifyService.verifyStateSignature(rawState, process.env.SHOPIFY_API_SECRET));
    assert.strictEqual(masterDb.collections.whitelabel_shopify_oauth_states.length, 1);
    assert.notStrictEqual(masterDb.collections.whitelabel_shopify_oauth_states[0].state_hash, rawState);
  });

  test('Callback HMAC validation & OAuth state validation reject tampering, expiry, cancellation, and replay', async () => {
    const masterDb = seedBaseDb();
    const init = await ShopifyService.initiateConnection({
      tenant: masterDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'acme-shop.myshopify.com',
      masterDb,
    });
    const state = new URL(init.authorization_url).searchParams.get('state');

    // User cancellation
    const cancelRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      { _masterDb: masterDb, query: { error: 'access_denied', error_description: 'User cancelled', state } },
      cancelRun.res
    );
    assert.strictEqual(cancelRun.result.statusCode, 400);
    assert.strictEqual(cancelRun.result.body.error.error_code, 'OAUTH_CANCELLED');

    // Tampered state
    const badStateRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      { _masterDb: masterDb, query: signShopifyQuery({ code: 'abc', shop: 'acme-shop.myshopify.com', state: state + '0' }, process.env.SHOPIFY_API_SECRET) },
      badStateRun.res
    );
    assert.strictEqual(badStateRun.result.statusCode, 400);
    assert.strictEqual(badStateRun.result.body.error.error_code, 'INVALID_STATE');

    // Invalid HMAC
    const badHmacRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        query: { code: 'abc', shop: 'acme-shop.myshopify.com', state, hmac: 'a'.repeat(64) },
      },
      badHmacRun.res
    );
    assert.strictEqual(badHmacRun.result.statusCode, 401);
    assert.strictEqual(badHmacRun.result.body.error.error_code, 'INVALID_HMAC');

    // Expired state
    masterDb.collections.whitelabel_shopify_oauth_states[0].expires_at = new Date(Date.now() - 1000);
    const expiredRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        query: signShopifyQuery({ code: 'abc', shop: 'acme-shop.myshopify.com', state }, process.env.SHOPIFY_API_SECRET),
      },
      expiredRun.res
    );
    assert.strictEqual(expiredRun.result.statusCode, 400);
    assert.strictEqual(expiredRun.result.body.error.error_code, 'EXPIRED_STATE');
  });

  test('Successful token exchange, encrypted storage, status redaction, and replay prevention', async () => {
    const masterDb = seedBaseDb();
    const init = await ShopifyService.initiateConnection({
      tenant: masterDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'acme-shop.myshopify.com',
      masterDb,
    });
    const state = new URL(init.authorization_url).searchParams.get('state');
    const mockPlainToken = 'shpat_secret_mock_token_987654321';

    const mockHttp = {
      async post(url) {
        assert.strictEqual(url, 'https://acme-shop.myshopify.com/admin/oauth/access_token');
        return { data: { access_token: mockPlainToken, scope: 'read_products,read_orders' } };
      },
      async get(url, opts) {
        assert.strictEqual(url, 'https://acme-shop.myshopify.com/admin/api/2025-01/shop.json');
        assert.strictEqual(opts.headers['X-Shopify-Access-Token'], mockPlainToken);
        return {
          data: {
            shop: {
              id: 5511223344,
              name: 'Acme Store',
              email: 'merchant@acme-shop.com',
              domain: 'shop.acme.com',
              currency: 'USD',
              country_code: 'US',
              plan_name: 'basic',
            },
          },
        };
      },
    };

    const cbRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        _httpClient: mockHttp,
        query: signShopifyQuery({ code: 'auth_code_123', shop: 'acme-shop.myshopify.com', state }, process.env.SHOPIFY_API_SECRET),
      },
      cbRun.res
    );

    assert.strictEqual(cbRun.result.statusCode, 200);
    assert.strictEqual(cbRun.result.body.data.shop_domain, 'acme-shop.myshopify.com');
    assert.strictEqual(cbRun.result.body.data.shopify_shop_id, '5511223344');

    // Verify stored token is encrypted (not plaintext) and decrypts properly internally
    const savedStore = masterDb.collections.whitelabel_shopify_stores[0];
    assert(savedStore.encrypted_access_token.startsWith('v1:'));
    assert(!savedStore.encrypted_access_token.includes(mockPlainToken));
    assert.strictEqual(ShopifyService.decryptAccessToken(savedStore.encrypted_access_token), mockPlainToken);

    // Tenant summary updated safely
    assert.strictEqual(masterDb.collections.tenants[0].shopify_connected, true);
    assert.strictEqual(masterDb.collections.tenants[0].shopify_shop_domain, 'acme-shop.myshopify.com');
    assert.strictEqual(masterDb.collections.tenants[0].encrypted_access_token, undefined);

    // Status response never leaks tokens
    const statusRun = createMockRes();
    await WhiteLabelShopifyController.status(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        tenant: masterDb.collections.tenants[0],
        query: {},
      },
      statusRun.res
    );
    assert.strictEqual(statusRun.result.statusCode, 200);
    assert.strictEqual(statusRun.result.body.data.connected, true);
    const serialized = JSON.stringify(statusRun.result.body);
    assert(!serialized.includes(mockPlainToken));
    assert(!serialized.includes('encrypted_access_token'));

    // Replaying same OAuth state fails
    const replayRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        _httpClient: mockHttp,
        query: signShopifyQuery({ code: 'auth_code_123', shop: 'acme-shop.myshopify.com', state }, process.env.SHOPIFY_API_SECRET),
      },
      replayRun.res
    );
    assert.strictEqual(replayRun.result.statusCode, 400);
    assert.strictEqual(replayRun.result.body.error.error_code, 'INVALID_OR_REUSED_STATE');
  });

  test('Duplicate connection & Cross-tenant hijack prevention + tenant isolation + role guard', async () => {
    const masterDb = seedBaseDb();
    masterDb.collections.whitelabel_shopify_stores.push({
      _id: new ObjectId(),
      tenant_id: String(TENANT_A_ID),
      shop_domain: 'acme-shop.myshopify.com',
      connection_status: 'connected',
      encrypted_access_token: ShopifyService.encryptAccessToken('shpat_tok'),
      isDeleted: false,
    });

    // Duplicate same tenant without reconnect flag
    const dupRun = createMockRes();
    await WhiteLabelShopifyController.connect(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        tenant: masterDb.collections.tenants[0],
        body: { shop_domain: 'acme-shop.myshopify.com' },
      },
      dupRun.res
    );
    assert.strictEqual(dupRun.result.statusCode, 409);
    assert.strictEqual(dupRun.result.body.error.error_code, 'DUPLICATE_STORE_CONNECTION');

    // Tenant B trying to connect Tenant A's store
    const hijackShopRun = createMockRes();
    await WhiteLabelShopifyController.connect(
      {
        _masterDb: masterDb,
        identity: { id: 'user_b', email: 'owner@beta.com', role: 'brand' },
        tenant: masterDb.collections.tenants[1],
        body: { shop_domain: 'acme-shop.myshopify.com' },
      },
      hijackShopRun.res
    );
    assert.strictEqual(hijackShopRun.result.statusCode, 409);
    assert.strictEqual(hijackShopRun.result.body.error.error_code, 'STORE_OWNED_BY_OTHER_TENANT');

    // Tenant B trying to disconnect or view Tenant A via tenant_id param
    const crossDisconnect = createMockRes();
    await WhiteLabelShopifyController.disconnect(
      {
        _masterDb: masterDb,
        identity: { id: 'user_b', email: 'owner@beta.com', role: 'brand' },
        tenant: masterDb.collections.tenants[1],
        body: { tenant_id: String(TENANT_A_ID) },
        query: {},
      },
      crossDisconnect.res
    );
    assert.strictEqual(crossDisconnect.result.statusCode, 403);
    assert.strictEqual(crossDisconnect.result.body.error.error_code, 'CROSS_TENANT_FORBIDDEN');

    // Affiliate user on Tenant A blocked from managing store
    const affiliateRun = createMockRes();
    await WhiteLabelShopifyController.connect(
      {
        _masterDb: masterDb,
        identity: { id: 'aff_1', email: 'aff@acme.com', role: 'affiliate' },
        tenant: masterDb.collections.tenants[0],
        body: { shop_domain: 'other.myshopify.com' },
      },
      affiliateRun.res
    );
    assert.strictEqual(affiliateRun.result.statusCode, 403);
    assert.strictEqual(affiliateRun.result.body.error.error_code, 'FORBIDDEN');
  });

  test('Disconnect revokes token cleanly and permits reconnecting afterwards', async () => {
    const masterDb = seedBaseDb();
    masterDb.collections.whitelabel_shopify_stores.push({
      _id: new ObjectId(),
      tenant_id: String(TENANT_A_ID),
      shop_domain: 'acme-shop.myshopify.com',
      connection_status: 'connected',
      encrypted_access_token: ShopifyService.encryptAccessToken('shpat_tok'),
      isDeleted: false,
    });

    const discRun = createMockRes();
    await WhiteLabelShopifyController.disconnect(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        tenant: masterDb.collections.tenants[0],
        body: {},
        query: {},
      },
      discRun.res
    );
    assert.strictEqual(discRun.result.statusCode, 200);
    assert.strictEqual(masterDb.collections.whitelabel_shopify_stores[0].connection_status, 'disconnected');
    assert.strictEqual(masterDb.collections.whitelabel_shopify_stores[0].encrypted_access_token, null);
    assert.strictEqual(masterDb.collections.tenants[0].shopify_connected, false);
    assert.strictEqual(masterDb.collections.tenants[0].shopify_status, 'disconnected');

    // Now Tenant A can initiate a fresh connection again
    const reconRun = createMockRes();
    await WhiteLabelShopifyController.connect(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        tenant: masterDb.collections.tenants[0],
        body: { shop_domain: 'acme-shop.myshopify.com' },
      },
      reconRun.res
    );
    assert.strictEqual(reconRun.result.statusCode, 200);
  });

  test('Handles Shopify insufficient scopes, rate limit (429), downtime (503), and retry recovery', async () => {
    const masterDb = seedBaseDb();

    // Retry connect supersedes older pending state
    const first = await ShopifyService.initiateConnection({
      tenant: masterDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'retry-shop.myshopify.com',
      masterDb,
    });
    const second = await ShopifyService.initiateConnection({
      tenant: masterDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'retry-shop.myshopify.com',
      masterDb,
    });
    assert.strictEqual(masterDb.collections.whitelabel_shopify_oauth_states[0].status, 'superseded');
    assert.strictEqual(masterDb.collections.whitelabel_shopify_oauth_states[1].status, 'pending');
    assert.notStrictEqual(first.authorization_url, second.authorization_url);

    // Insufficient scopes test
    const state2 = new URL(second.authorization_url).searchParams.get('state');
    const lowScopeRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        _httpClient: {
          async post() {
            return { data: { access_token: 'shpat_partial', scope: 'read_products' } };
          },
        },
        query: signShopifyQuery({ code: 'c1', shop: 'retry-shop.myshopify.com', state: state2 }, process.env.SHOPIFY_API_SECRET),
      },
      lowScopeRun.res
    );
    assert.strictEqual(lowScopeRun.result.statusCode, 403);
    assert.strictEqual(lowScopeRun.result.body.error.error_code, 'INSUFFICIENT_SCOPES');

    // 429 rate limiting test
    const third = await ShopifyService.initiateConnection({
      tenant: masterDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'retry-shop.myshopify.com',
      masterDb,
    });
    const state3 = new URL(third.authorization_url).searchParams.get('state');
    const rateLimitRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        _httpClient: {
          async post() {
            const e = new Error('Too Many Requests');
            e.response = { status: 429, headers: { 'retry-after': '4' } };
            throw e;
          },
        },
        query: signShopifyQuery({ code: 'c2', shop: 'retry-shop.myshopify.com', state: state3 }, process.env.SHOPIFY_API_SECRET),
      },
      rateLimitRun.res
    );
    assert.strictEqual(rateLimitRun.result.statusCode, 429);
    assert.strictEqual(rateLimitRun.result.body.error.error_code, 'SHOPIFY_RATE_LIMITED');

    // 503 network timeout test
    const fourth = await ShopifyService.initiateConnection({
      tenant: masterDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'retry-shop.myshopify.com',
      masterDb,
    });
    const state4 = new URL(fourth.authorization_url).searchParams.get('state');
    const downtimeRun = createMockRes();
    await WhiteLabelShopifyController.callback(
      {
        _masterDb: masterDb,
        _httpClient: {
          async post() {
            const e = new Error('connect ETIMEDOUT');
            e.code = 'ETIMEDOUT';
            throw e;
          },
        },
        query: signShopifyQuery({ code: 'c3', shop: 'retry-shop.myshopify.com', state: state4 }, process.env.SHOPIFY_API_SECRET),
      },
      downtimeRun.res
    );
    assert.strictEqual(downtimeRun.result.statusCode, 503);
    assert.strictEqual(downtimeRun.result.body.error.error_code, 'SHOPIFY_UNAVAILABLE');
  });

  test('Registration onboarding hook stays non-blocking when domain omitted or invalid or unconfigured', async () => {
    const masterDb = seedBaseDb();
    const withoutDomain = await ShopifyService.prepareOnboardingShopifyConnection({
      tenant: masterDb.collections.tenants[0],
      shopDomain: null,
      masterDb,
    });
    assert.strictEqual(withoutDomain.status, 'not_requested');
    assert.strictEqual(withoutDomain.connected, false);

    const invalidAtSignup = await ShopifyService.prepareOnboardingShopifyConnection({
      tenant: masterDb.collections.tenants[0],
      shopDomain: 'bad-domain.com',
      masterDb,
    });
    assert.strictEqual(invalidAtSignup.status, 'connection_deferred');
    assert.strictEqual(invalidAtSignup.error_code, 'INVALID_SHOP_DOMAIN');

    const validAtSignup = await ShopifyService.prepareOnboardingShopifyConnection({
      tenant: masterDb.collections.tenants[0],
      shopDomain: 'signup-store.myshopify.com',
      masterDb,
    });
    assert.strictEqual(validAtSignup.status, 'pending_authorization');
    assert(validAtSignup.authorization_url.startsWith('https://signup-store.myshopify.com/admin/oauth/authorize?'));
  });

  test('Standard /api/shopify/* route aliases and webhook policy match whitelabel routes', async () => {
    assert.strictEqual(policiesConfig.policies.WhiteLabelShopifyController.callback, true);
    assert.strictEqual(policiesConfig.policies.WhiteLabelShopifyController.webhook, true);
    assert.strictEqual(routesConfig.routes['post /api/shopify/connect'], 'WhiteLabelShopifyController.connect');
    assert.strictEqual(routesConfig.routes['get /api/shopify/callback'], 'WhiteLabelShopifyController.callback');
    assert.strictEqual(routesConfig.routes['get /api/shopify/status'], 'WhiteLabelShopifyController.status');
    assert.strictEqual(routesConfig.routes['delete /api/shopify/disconnect'], 'WhiteLabelShopifyController.disconnect');
    assert.strictEqual(routesConfig.routes['post /api/shopify/webhooks'], 'WhiteLabelShopifyController.webhook');
    assert.strictEqual(routesConfig.routes['post /api/shopify/sync/products'], 'WhiteLabelShopifyController.syncProducts');
    assert.strictEqual(routesConfig.routes['post /api/shopify/sync/orders'], 'WhiteLabelShopifyController.syncOrders');
  });

  test('Admin API sync handles pagination, 429 retry, idempotent upserts, and tenant isolation', async () => {
    const masterDb = seedBaseDb();
    const tenantA = masterDb.collections.tenants[0];
    const tenantB = masterDb.collections.tenants[1];

    // Connect Tenant A store
    const initA = await ShopifyService.initiateConnection({
      tenant: tenantA,
      userId: 'user_a',
      shopDomain: 'store-sync-a.myshopify.com',
      masterDb,
    });
    const stateA = new URL(initA.authorization_url).searchParams.get('state');
    await ShopifyService.handleOAuthCallback({
      query: signShopifyQuery(
        { code: 'code_sync_a', shop: 'store-sync-a.myshopify.com', state: stateA },
        process.env.SHOPIFY_API_SECRET
      ),
      masterDb,
      httpClient: createMockShopifyHttp({ access_token: 'shpat_sync_token_a', shopId: '991100' }),
    });

    let productCalls = 0;
    let retriedOnce = false;
    const paginatedHttp = {
      async get(url) {
        if (url.includes('/products.json')) {
          productCalls += 1;
          if (!url.includes('page_info=')) {
            return {
              data: {
                products: [
                  {
                    id: 101,
                    title: 'Canvas Tote',
                    handle: 'canvas-tote',
                    status: 'active',
                    variants: [{ id: 1001, title: 'Default', price: '29.00', sku: 'TOTE-1' }],
                    images: [{ id: 2001, src: 'https://cdn.shopify.com/tote.png' }],
                  },
                ],
              },
              headers: {
                'x-shopify-shop-api-call-limit': '10/40',
                link: '<https://store-sync-a.myshopify.com/admin/api/2025-01/products.json?limit=50&page_info=page2tok>; rel="next"',
              },
            };
          }
          if (!retriedOnce) {
            retriedOnce = true;
            const e = new Error('Too Many Requests');
            e.response = { status: 429, headers: { 'retry-after': '0.01' } };
            throw e;
          }
          return {
            data: {
              products: [
                {
                  id: 102,
                  title: 'Travel Bottle',
                  handle: 'travel-bottle',
                  status: 'active',
                  variants: [{ id: 1002, title: 'Blue', price: '19.50', sku: 'BTL-2' }],
                },
              ],
            },
            headers: { 'x-shopify-shop-api-call-limit': '11/40' },
          };
        }
        if (url.includes('/orders.json')) {
          return {
            data: {
              orders: [
                {
                  id: 5001,
                  order_number: 1001,
                  name: '#1001',
                  currency: 'USD',
                  total_price: '48.50',
                  financial_status: 'paid',
                  line_items: [{ id: 701, product_id: 101, quantity: 1, price: '29.00', title: 'Canvas Tote' }],
                },
              ],
            },
            headers: {},
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    };

    const syncProdRes = await ShopifyService.syncProducts({
      tenant: tenantA,
      masterDb,
      httpClient: paginatedHttp,
      retryBaseDelayMs: 5,
    });
    assert.strictEqual(syncProdRes.synced_count, 2);
    assert.strictEqual(syncProdRes.pages_fetched, 2);
    assert.strictEqual(retriedOnce, true);

    // Re-sync should upsert without creating duplicate records
    await ShopifyService.syncProducts({
      tenant: tenantA,
      masterDb,
      httpClient: paginatedHttp,
      retryBaseDelayMs: 5,
    });
    assert.strictEqual(masterDb.collections.whitelabel_shopify_products.length, 2);

    const syncOrderRes = await ShopifyService.syncOrders({
      tenant: tenantA,
      masterDb,
      httpClient: paginatedHttp,
    });
    assert.strictEqual(syncOrderRes.synced_count, 1);

    // Tenant A can list its synced products/orders; Tenant B sees zero records
    const prodListA = await ShopifyService.listSyncedProducts({ tenant: tenantA, masterDb });
    const prodListB = await ShopifyService.listSyncedProducts({ tenant: tenantB, masterDb });
    const orderListB = await ShopifyService.listSyncedOrders({ tenant: tenantB, masterDb });
    assert.strictEqual(prodListA.total, 2);
    assert.strictEqual(prodListB.total, 0);
    assert.strictEqual(orderListB.total, 0);
  });

  test('Webhook HMAC validation, duplicate idempotency, background queue, and app/uninstalled cleanup', async () => {
    const masterDb = seedBaseDb();
    const tenantA = masterDb.collections.tenants[0];
    const shopDomain = 'webhook-store.myshopify.com';

    const init = await ShopifyService.initiateConnection({
      tenant: tenantA,
      userId: 'user_a',
      shopDomain,
      masterDb,
    });
    const state = new URL(init.authorization_url).searchParams.get('state');
    await ShopifyService.handleOAuthCallback({
      query: signShopifyQuery(
        { code: 'code_wh', shop: shopDomain, state },
        process.env.SHOPIFY_API_SECRET
      ),
      masterDb,
      httpClient: createMockShopifyHttp({ access_token: 'shpat_webhook_secret', shopId: '882200' }),
    });

    function signWebhookBody(rawStr) {
      return crypto
        .createHmac('sha256', process.env.SHOPIFY_API_SECRET)
        .update(Buffer.from(rawStr, 'utf8'))
        .digest('base64');
    }

    // Invalid webhook HMAC rejected
    const badHmacRes = createMockRes();
    const productPayload = { id: 901, title: 'Synced via Webhook', variants: [{ id: 1, price: '42.00' }] };
    const rawProductBody = JSON.stringify(productPayload);
    await WhiteLabelShopifyController.webhook(
      {
        _masterDb: masterDb,
        headers: {
          'x-shopify-topic': 'products/create',
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-webhook-id': 'wh_evt_bad_1',
          'x-shopify-hmac-sha256': 'aW52YWxpZF9oYWNrX3NpZ25hdHVyZV90ZXN0',
        },
        rawBody: Buffer.from(rawProductBody, 'utf8'),
        body: productPayload,
      },
      badHmacRes.res
    );
    assert.strictEqual(badHmacRes.result.statusCode, 401);
    assert.strictEqual(badHmacRes.result.body.error.error_code, 'INVALID_WEBHOOK_HMAC');

    // Valid webhook queues background processing without blocking response
    const queuedTasks = [];
    const validProdRes = createMockRes();
    await WhiteLabelShopifyController.webhook(
      {
        _masterDb: masterDb,
        _backgroundDispatcher: (fn) => queuedTasks.push(fn()),
        headers: {
          'x-shopify-topic': 'products/create',
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-webhook-id': 'wh_evt_prod_1',
          'x-shopify-hmac-sha256': signWebhookBody(rawProductBody),
        },
        rawBody: Buffer.from(rawProductBody, 'utf8'),
        body: productPayload,
      },
      validProdRes.res
    );
    assert.strictEqual(validProdRes.result.statusCode, 200);
    assert.strictEqual(validProdRes.result.body.data.queued, true);
    await Promise.all(queuedTasks);
    assert.strictEqual(masterDb.collections.whitelabel_shopify_products.length, 1);

    // Duplicate webhook event ignored idempotently
    const dupRes = createMockRes();
    await WhiteLabelShopifyController.webhook(
      {
        _masterDb: masterDb,
        headers: {
          'x-shopify-topic': 'products/create',
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-webhook-id': 'wh_evt_prod_1',
          'x-shopify-hmac-sha256': signWebhookBody(rawProductBody),
        },
        rawBody: Buffer.from(rawProductBody, 'utf8'),
        body: productPayload,
      },
      dupRes.res
    );
    assert.strictEqual(dupRes.result.statusCode, 200);
    assert.strictEqual(dupRes.result.body.data.duplicate, true);
    assert.strictEqual(masterDb.collections.whitelabel_shopify_products.length, 1);

    // app/uninstalled disables connection & invalidates token immediately
    const uninstallPayload = { id: 882200, domain: shopDomain };
    const rawUninstallBody = JSON.stringify(uninstallPayload);
    const uninstallRes = createMockRes();
    await WhiteLabelShopifyController.webhook(
      {
        _masterDb: masterDb,
        headers: {
          'x-shopify-topic': 'app/uninstalled',
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-webhook-id': 'wh_evt_uninstall_1',
          'x-shopify-hmac-sha256': signWebhookBody(rawUninstallBody),
        },
        rawBody: Buffer.from(rawUninstallBody, 'utf8'),
        body: uninstallPayload,
      },
      uninstallRes.res
    );
    assert.strictEqual(uninstallRes.result.statusCode, 200);
    assert.strictEqual(uninstallRes.result.body.data.uninstalled, true);
    assert.strictEqual(masterDb.collections.whitelabel_shopify_stores[0].connection_status, 'disconnected');
    assert.strictEqual(masterDb.collections.whitelabel_shopify_stores[0].encrypted_access_token, null);
    assert.strictEqual(masterDb.collections.tenants[0].shopify_connected, false);
    assert.strictEqual(masterDb.collections.tenants[0].shopify_status, 'disconnected');

    // Reconnection after app/uninstalled succeeds cleanly
    const reconnectInit = await ShopifyService.initiateConnection({
      tenant: tenantA,
      userId: 'user_a',
      shopDomain,
      masterDb,
    });
    assert(reconnectInit.authorization_url.includes(shopDomain));

    // Webhook registration calls Shopify Admin API webhooks.json & handles 422 idempotently
    const regDb = seedBaseDb();
    const regInit = await ShopifyService.initiateConnection({
      tenant: regDb.collections.tenants[0],
      userId: 'user_a',
      shopDomain: 'reg-store.myshopify.com',
      masterDb: regDb,
    });
    const regState = new URL(regInit.authorization_url).searchParams.get('state');
    await ShopifyService.handleOAuthCallback({
      query: signShopifyQuery(
        { code: 'code_reg', shop: 'reg-store.myshopify.com', state: regState },
        process.env.SHOPIFY_API_SECRET
      ),
      masterDb: regDb,
      httpClient: createMockShopifyHttp({ access_token: 'shpat_reg_tok', shopId: '774411' }),
    });

    const regResult = await ShopifyService.registerWebhooks({
      tenant: regDb.collections.tenants[0],
      topics: ['app/uninstalled', 'products/create'],
      webhookAddress: 'https://api.test-upfilly.local/api/shopify/webhooks',
      masterDb: regDb,
      httpClient: {
        async post(url, payload) {
          assert(url.includes('/webhooks.json'));
          if (payload.webhook.topic === 'products/create') {
            const err = new Error('Unprocessable Entity');
            err.response = { status: 422 };
            throw err;
          }
          return { data: { webhook: { id: 999111 } }, headers: {} };
        },
      },
    });
    assert.strictEqual(regResult.registered.length, 1);
    assert.strictEqual(regResult.skipped.length, 1);
    assert.strictEqual(regResult.skipped[0].topic, 'products/create');
  });

  test('Unified sync & sync-status endpoints, rich product fields, and revoked-token reauthorization state', async () => {
    const masterDb = seedBaseDb();
    const tenantA = masterDb.collections.tenants[0];
    const shopDomain = 'sync-all-store.myshopify.com';

    const init = await ShopifyService.initiateConnection({
      tenant: tenantA,
      userId: 'user_a',
      shopDomain,
      masterDb,
    });
    const state = new URL(init.authorization_url).searchParams.get('state');
    await ShopifyService.handleOAuthCallback({
      query: signShopifyQuery(
        { code: 'code_syncall', shop: shopDomain, state },
        process.env.SHOPIFY_API_SECRET
      ),
      masterDb,
      httpClient: createMockShopifyHttp({ access_token: 'shpat_sync_all_tok', shopId: '665544' }),
    });

    const mockHttp = {
      async get(url) {
        if (url.includes('/products.json')) {
          return {
            data: {
              products: [
                {
                  id: 301,
                  title: 'Premium Tumbler',
                  body_html: '<p>Insulated <strong>steel</strong> cup.</p>',
                  tags: 'summer, drinkware',
                  status: 'active',
                  variants: [
                    { id: 3011, title: 'Default', sku: 'TUMB-1', price: '34.00', compare_at_price: '45.00', inventory_quantity: 12 },
                  ],
                },
              ],
            },
            headers: {},
          };
        }
        if (url.includes('/orders.json')) {
          return {
            data: {
              orders: [{ id: 801, order_number: 2001, currency: 'USD', total_price: '34.00', financial_status: 'paid' }],
            },
            headers: {},
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      },
    };

    // Background sync returns 202 with in_progress job and finishes via dispatcher
    const bgTasks = [];
    const bgRes = createMockRes();
    await WhiteLabelShopifyController.sync(
      {
        _masterDb: masterDb,
        _httpClient: mockHttp,
        _backgroundDispatcher: (fn) => bgTasks.push(fn()),
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        body: { background: true, scope: 'all' },
      },
      bgRes.res
    );
    assert.strictEqual(bgRes.result.statusCode, 202);
    assert.strictEqual(bgRes.result.body.data.status, 'in_progress');
    await Promise.all(bgTasks);

    const statusRes = createMockRes();
    await WhiteLabelShopifyController.syncStatus(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        query: {},
      },
      statusRes.res
    );
    assert.strictEqual(statusRes.result.statusCode, 200);
    assert.strictEqual(statusRes.result.body.data.sync_status, 'completed');
    assert.strictEqual(statusRes.result.body.data.product_count, 1);
    assert.strictEqual(statusRes.result.body.data.order_count, 1);
    assert.strictEqual(statusRes.result.body.data.recent_jobs[0].status, 'completed');

    const storedProd = masterDb.collections.whitelabel_shopify_products[0];
    assert.strictEqual(storedProd.description, 'Insulated steel cup.');
    assert.strictEqual(storedProd.sku, 'TUMB-1');
    assert.strictEqual(storedProd.compare_at_price, 45);
    assert.strictEqual(storedProd.inventory_quantity, 12);

    // Revoked token (401 from Shopify) marks connection as reauthorization_required
    const revokedRes = createMockRes();
    await WhiteLabelShopifyController.syncProducts(
      {
        _masterDb: masterDb,
        _httpClient: {
          async get() {
            const err = new Error('Unauthorized');
            err.response = { status: 401 };
            throw err;
          },
        },
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        body: {},
      },
      revokedRes.res
    );
    assert.strictEqual(revokedRes.result.statusCode, 401);

    const connStatus = await ShopifyService.getConnectionStatus({ tenant: tenantA, masterDb });
    assert.strictEqual(connStatus.reauthorization_required, true);
    assert.strictEqual(connStatus.ui_state, 'reauthorization_required');
  });

  test('Shopify tracking events deduplicate safely, link order webhooks, and respect tracking toggle', async () => {
    const masterDb = seedBaseDb();
    const tenantA = masterDb.collections.tenants[0];
    const tenantB = masterDb.collections.tenants[1];
    const shopDomain = 'tracking-store.myshopify.com';

    const init = await ShopifyService.initiateConnection({
      tenant: tenantA,
      userId: 'user_a',
      shopDomain,
      masterDb,
    });
    const state = new URL(init.authorization_url).searchParams.get('state');
    await ShopifyService.handleOAuthCallback({
      query: signShopifyQuery(
        { code: 'code_trk', shop: shopDomain, state },
        process.env.SHOPIFY_API_SECRET
      ),
      masterDb,
      httpClient: createMockShopifyHttp({ access_token: 'shpat_trk_tok', shopId: '112299' }),
    });

    // Public storefront event mapped by connected shop_domain
    const ev1 = createMockRes();
    await WhiteLabelShopifyController.trackEvent(
      {
        _masterDb: masterDb,
        body: {
          shop: shopDomain,
          event_type: 'add_to_cart',
          event_id: 'evt_atc_1',
          shopify_product_id: '301',
          quantity: 2,
          campaign_unique_id: 'camp_123',
        },
      },
      ev1.res
    );
    assert.strictEqual(ev1.result.statusCode, 200);
    assert.strictEqual(ev1.result.body.data.duplicate, false);

    // Duplicate tracking event ignored idempotently
    const evDup = createMockRes();
    await WhiteLabelShopifyController.trackEvent(
      {
        _masterDb: masterDb,
        body: {
          shop: shopDomain,
          event_type: 'add_to_cart',
          event_id: 'evt_atc_1',
          shopify_product_id: '301',
        },
      },
      evDup.res
    );
    assert.strictEqual(evDup.result.statusCode, 200);
    assert.strictEqual(evDup.result.body.data.duplicate, true);

    // Authenticated Tenant B cannot emit tracking events claiming Tenant A's shop_domain
    const crossTenantTrack = createMockRes();
    await WhiteLabelShopifyController.trackEvent(
      {
        _masterDb: masterDb,
        identity: { id: 'user_b', email: 'owner@beta.com', role: 'brand' },
        tenant: tenantB,
        body: {
          shop: shopDomain,
          event_type: 'product_viewed',
          event_id: 'evt_cross_1',
        },
      },
      crossTenantTrack.res
    );
    assert.strictEqual(crossTenantTrack.result.statusCode, 404);

    // Order webhook automatically records purchase_completed tracking event
    const orderPayload = {
      id: 9901,
      order_number: 3001,
      currency: 'USD',
      total_price: '120.00',
      landing_site: '/products/tumbler?ref=aff_99',
      discount_codes: [{ code: 'AFF10', amount: '10.00', type: 'fixed_amount' }],
      line_items: [{ id: 1, product_id: 301, quantity: 1, price: '120.00' }],
    };
    const rawOrder = JSON.stringify(orderPayload);
    const hmac = crypto.createHmac('sha256', process.env.SHOPIFY_API_SECRET).update(Buffer.from(rawOrder, 'utf8')).digest('base64');
    const bgTasks = [];
    await WhiteLabelShopifyController.webhook(
      {
        _masterDb: masterDb,
        _backgroundDispatcher: (fn) => bgTasks.push(fn()),
        headers: {
          'x-shopify-topic': 'orders/create',
          'x-shopify-shop-domain': shopDomain,
          'x-shopify-webhook-id': 'wh_ord_9901',
          'x-shopify-hmac-sha256': hmac,
        },
        rawBody: Buffer.from(rawOrder, 'utf8'),
        body: orderPayload,
      },
      createMockRes().res
    );
    await Promise.all(bgTasks);

    const summaryRes = createMockRes();
    await WhiteLabelShopifyController.trackingStatus(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        query: {},
      },
      summaryRes.res
    );
    assert.strictEqual(summaryRes.result.statusCode, 200);
    assert.strictEqual(summaryRes.result.body.data.event_counts.add_to_cart, 1);
    assert.strictEqual(summaryRes.result.body.data.event_counts.purchase_completed, 1);

    // Disable tracking via settings endpoint
    const toggleRes = createMockRes();
    await WhiteLabelShopifyController.updateTrackingSettings(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        body: { tracking_enabled: false },
      },
      toggleRes.res
    );
    assert.strictEqual(toggleRes.result.statusCode, 200);
    assert.strictEqual(toggleRes.result.body.data.tracking_enabled, false);
  });

  test('Super Admin monitoring endpoints enforce RBAC and redact all Shopify credentials', async () => {
    const masterDb = seedBaseDb();
    const tenantA = masterDb.collections.tenants[0];
    const shopDomain = 'admin-monitored.myshopify.com';

    const init = await ShopifyService.initiateConnection({
      tenant: tenantA,
      userId: 'user_a',
      shopDomain,
      masterDb,
    });
    const state = new URL(init.authorization_url).searchParams.get('state');
    await ShopifyService.handleOAuthCallback({
      query: signShopifyQuery(
        { code: 'code_adm', shop: shopDomain, state },
        process.env.SHOPIFY_API_SECRET
      ),
      masterDb,
      httpClient: createMockShopifyHttp({ access_token: 'shpat_super_secret_admin_test', shopId: '445566' }),
    });

    // Non-super-admin (brand / tenant user) rejected with 403
    const forbiddenRes = createMockRes();
    await WhiteLabelAdminController.listShopifyIntegrations(
      {
        _masterDb: masterDb,
        identity: { id: 'user_a', email: 'owner@acme.com', role: 'brand' },
        query: {},
      },
      forbiddenRes.res
    );
    assert.strictEqual(forbiddenRes.result.statusCode, 403);

    // Tenant-scoped super admin spoof blocked with 403
    const tenantScopedRes = createMockRes();
    await WhiteLabelAdminController.listShopifyIntegrations(
      {
        _masterDb: masterDb,
        identity: { id: 'admin_1', email: 'admin@upfilly.com', role: 'super_admin' },
        tenant: tenantA,
        query: {},
      },
      tenantScopedRes.res
    );
    assert.strictEqual(tenantScopedRes.result.statusCode, 403);

    // Authorized Super Admin lists all integrations without secrets
    const listRes = createMockRes();
    await WhiteLabelAdminController.listShopifyIntegrations(
      {
        _masterDb: masterDb,
        identity: { id: 'admin_1', email: 'admin@upfilly.com', role: 'super_admin' },
        query: { search: 'admin-monitored' },
      },
      listRes.res
    );
    assert.strictEqual(listRes.result.statusCode, 200);
    assert.strictEqual(listRes.result.body.data.items.length, 1);
    assert.strictEqual(listRes.result.body.data.kpis.connected, 1);
    assert(!JSON.stringify(listRes.result.body).includes('shpat_super_secret_admin_test'));
    assert(!JSON.stringify(listRes.result.body).includes('encrypted_access_token'));

    // Authorized Super Admin fetches tenant integration details without secrets
    const detailRes = createMockRes();
    await WhiteLabelAdminController.getShopifyIntegrationDetails(
      {
        _masterDb: masterDb,
        identity: { id: 'admin_1', email: 'admin@upfilly.com', role: 'super_admin' },
        params: { tenantId: String(TENANT_A_ID) },
      },
      detailRes.res
    );
    assert.strictEqual(detailRes.result.statusCode, 200);
    assert.strictEqual(detailRes.result.body.data.integration.store.shop_domain, shopDomain);
    assert(!JSON.stringify(detailRes.result.body).includes('shpat_super_secret_admin_test'));
    assert(!JSON.stringify(detailRes.result.body).includes('encrypted_access_token'));
  });

  let passed = 0;
  for (const t of tests) {
    await t.fn();
    passed++;
    console.log(`PASS: ${t.name}`);
  }
  console.log(`\nALL ${passed}/${tests.length} SHOPIFY INTEGRATION TESTS PASSED.`);
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
