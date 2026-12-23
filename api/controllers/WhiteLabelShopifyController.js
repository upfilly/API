/**
 * api/controllers/WhiteLabelShopifyController.js
 *
 * @description :: Multi-tenant white-label Shopify OAuth connection controller:
 *                 - POST   /api/whitelabel/shopify/connect
 *                 - GET    /api/whitelabel/shopify/callback
 *                 - GET    /api/whitelabel/shopify/status
 *                 - DELETE /api/whitelabel/shopify/disconnect
 */

const { ObjectId } = require('mongodb');
const multiTenant = require('../utils/multiTenant');
const ShopifyService = require('../services/ShopifyService');

const ALLOWED_STORE_MANAGER_ROLES = new Set([
  'admin',
  'super_admin',
  'brand',
  'white_lable',
  'white_label',
  'merchant',
]);

function sendErrorResponse(res, statusCode, code, message, extra = null) {
  return res.status(statusCode).json({
    success: false,
    error: {
      code: statusCode,
      error_code: code || 'SHOPIFY_ERROR',
      message: message || 'Shopify integration request failed.',
      data: extra || {},
    },
  });
}

async function resolveMasterDb(req) {
  if (req && req._masterDb) return req._masterDb;
  const masterDb = await multiTenant.getMasterDb();
  if (!masterDb) {
    throw new ShopifyService.ShopifyIntegrationError(
      'Database service unavailable.',
      503,
      'DATABASE_UNAVAILABLE'
    );
  }
  return masterDb;
}

async function findTenantRecord(masterDb, { tenantId, subdomain, adminEmail, masterUserId }) {
  const col = masterDb.collection('tenants');
  if (tenantId) {
    if (ObjectId.isValid(String(tenantId))) {
      const byObjId = await col.findOne({ _id: new ObjectId(String(tenantId)), isDeleted: { $ne: true } });
      if (byObjId) return byObjId;
    }
    const byId = await col.findOne({ id: String(tenantId), isDeleted: { $ne: true } });
    if (byId) return byId;
  }
  if (subdomain) {
    const bySub = await col.findOne({
      subdomain: String(subdomain).toLowerCase().trim(),
      isDeleted: { $ne: true },
    });
    if (bySub) return bySub;
  }
  if (masterUserId) {
    const byMasterUser = await col.findOne({
      master_user_id: String(masterUserId),
      isDeleted: { $ne: true },
    });
    if (byMasterUser) return byMasterUser;
  }
  if (adminEmail) {
    const byEmail = await col.findOne({
      admin_email: String(adminEmail).toLowerCase().trim(),
      isDeleted: { $ne: true },
    });
    if (byEmail) return byEmail;
  }
  return null;
}

function isPlatformSuperAdmin(identity, reqTenant) {
  if (!identity) return false;
  const role = String(identity.role || '').toLowerCase().trim();
  return !reqTenant && (role === 'admin' || role === 'super_admin');
}

function userOwnsOrBelongsToTenant(identity, tenant, reqTenant) {
  if (!identity || !tenant) return false;
  const tenantId = String(tenant.id || tenant._id);

  if (reqTenant) {
    const resolvedTenantId = String(reqTenant.id || reqTenant._id);
    return resolvedTenantId === tenantId;
  }

  if (isPlatformSuperAdmin(identity, reqTenant)) {
    return true;
  }

  const userId = String(identity.id || identity._id || '');
  const userEmail = String(identity.email || '').toLowerCase().trim();
  const tenantAdminEmail = String(tenant.admin_email || '').toLowerCase().trim();
  const tenantMasterUserId = tenant.master_user_id ? String(tenant.master_user_id) : '';
  const userTenantId = identity.tenant_id ? String(identity.tenant_id) : '';
  const userSubdomain = String(identity.sub_domain || identity.subdomain || '').toLowerCase().trim();
  const tenantSubdomain = String(tenant.subdomain || '').toLowerCase().trim();

  return (
    (userTenantId && userTenantId === tenantId) ||
    (tenantMasterUserId && userId && tenantMasterUserId === userId) ||
    (tenantAdminEmail && userEmail && tenantAdminEmail === userEmail) ||
    (userSubdomain && tenantSubdomain && userSubdomain === tenantSubdomain)
  );
}

async function resolveAuthorizedTenant(req, masterDb, requestedTenantId = null) {
  const identity = req.identity;
  if (!identity) {
    throw new ShopifyService.ShopifyIntegrationError(
      'Authentication required.',
      401,
      'UNAUTHORIZED'
    );
  }

  const role = String(identity.role || '').toLowerCase().trim();
  if (!ALLOWED_STORE_MANAGER_ROLES.has(role)) {
    throw new ShopifyService.ShopifyIntegrationError(
      'You do not have permission to manage white-label Shopify connections.',
      403,
      'FORBIDDEN'
    );
  }

  // Enforce strict tenant isolation if request was already bound to a tenant context
  if (req.tenant) {
    const resolvedId = String(req.tenant.id || req.tenant._id);
    if (requestedTenantId && String(requestedTenantId) !== resolvedId) {
      throw new ShopifyService.ShopifyIntegrationError(
        'Cross-tenant Shopify access is forbidden.',
        403,
        'CROSS_TENANT_FORBIDDEN'
      );
    }
    return req.tenant;
  }

  let tenant = null;
  if (requestedTenantId) {
    tenant = await findTenantRecord(masterDb, { tenantId: requestedTenantId });
    if (!tenant) {
      throw new ShopifyService.ShopifyIntegrationError(
        'White-label tenant not found.',
        404,
        'TENANT_NOT_FOUND'
      );
    }
    if (!userOwnsOrBelongsToTenant(identity, tenant, req.tenant)) {
      throw new ShopifyService.ShopifyIntegrationError(
        'Cross-tenant Shopify access is forbidden.',
        403,
        'CROSS_TENANT_FORBIDDEN'
      );
    }
    return tenant;
  }

  tenant = await findTenantRecord(masterDb, {
    tenantId: identity.tenant_id || null,
    subdomain: identity.sub_domain || identity.subdomain || null,
    masterUserId: identity.id || identity._id || null,
    adminEmail: identity.email || null,
  });

  if (!tenant) {
    throw new ShopifyService.ShopifyIntegrationError(
      'No white-label tenant is associated with this account.',
      404,
      'TENANT_NOT_FOUND'
    );
  }

  return tenant;
}

module.exports = {
  /**
   * Initiate Shopify OAuth connection for the authenticated white-label tenant
   * POST /api/whitelabel/shopify/connect
   */
  connect: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedTenantId = body.tenant_id || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const shopDomain = body.shop_domain || body.shop || body.shopify_domain;
      const returnUrl = body.return_url || null;
      const reconnect = body.reconnect === true || body.reconnect === 'true';

      const data = await ShopifyService.initiateConnection({
        tenant,
        userId: req.identity.id || req.identity._id,
        shopDomain,
        returnUrl,
        reconnect,
        masterDb,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify authorization URL generated successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.connect error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_CONNECT_ERROR', 'Failed to initiate Shopify connection.');
    }
  },

  /**
   * Handle Shopify OAuth callback
   * GET /api/whitelabel/shopify/callback
   */
  callback: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const httpClient = req._httpClient || undefined;
      const result = await ShopifyService.handleOAuthCallback({
        query: req.query,
        masterDb,
        httpClient,
      });

      if (result.return_url && req.query && req.query.format !== 'json') {
        const redirectTarget = new URL(result.return_url);
        redirectTarget.searchParams.set('shopify_status', 'connected');
        redirectTarget.searchParams.set('shop_domain', result.store.shop_domain || '');
        if (result.store.shopify_shop_id) {
          redirectTarget.searchParams.set('shopify_shop_id', String(result.store.shopify_shop_id));
        }
        return res.redirect(redirectTarget.toString());
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify store connected and verified successfully.',
        data: result.store,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.callback error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_CALLBACK_ERROR', 'Failed to complete Shopify OAuth callback.');
    }
  },

  /**
   * Get Shopify connection status and safe store metadata for authenticated tenant
   * GET /api/whitelabel/shopify/status
   */
  status: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const requestedTenantId = (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.getConnectionStatus({ tenant, masterDb });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify connection status fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.status error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_STATUS_ERROR', 'Failed to fetch Shopify connection status.');
    }
  },

  /**
   * Disconnect the authenticated tenant's Shopify store and delete stored token
   * DELETE /api/whitelabel/shopify/disconnect
   */
  disconnect: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const requestedTenantId =
        (req.body && req.body.tenant_id) || (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.disconnectStore({
        tenant,
        userId: req.identity.id || req.identity._id,
        masterDb,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify store disconnected successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.disconnect error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_DISCONNECT_ERROR', 'Failed to disconnect Shopify store.');
    }
  },

  /**
   * Sync Shopify products (with variants, pricing, images) for authenticated tenant
   * POST /api/shopify/sync/products | POST /api/whitelabel/shopify/sync/products
   */
  syncProducts: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedTenantId = body.tenant_id || (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.syncProducts({
        tenant,
        masterDb,
        httpClient: req._httpClient || undefined,
        limit: body.limit || (req.query && req.query.limit),
        maxPages: body.max_pages || (req.query && req.query.max_pages),
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify products synchronized successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.syncProducts error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_SYNC_PRODUCTS_ERROR', 'Failed to synchronize Shopify products.');
    }
  },

  /**
   * Sync Shopify orders for authenticated tenant
   * POST /api/shopify/sync/orders | POST /api/whitelabel/shopify/sync/orders
   */
  syncOrders: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedTenantId = body.tenant_id || (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.syncOrders({
        tenant,
        masterDb,
        httpClient: req._httpClient || undefined,
        status: body.status || (req.query && req.query.status) || 'any',
        limit: body.limit || (req.query && req.query.limit),
        maxPages: body.max_pages || (req.query && req.query.max_pages),
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify orders synchronized successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.syncOrders error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_SYNC_ORDERS_ERROR', 'Failed to synchronize Shopify orders.');
    }
  },

  /**
   * List synchronized Shopify products scoped strictly to authenticated tenant
   * GET /api/shopify/products | GET /api/whitelabel/shopify/products
   */
  listProducts: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const requestedTenantId = (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.listSyncedProducts({
        tenant,
        masterDb,
        page: req.query && req.query.page,
        count: req.query && req.query.count,
        search: req.query && req.query.search,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Synced Shopify products fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.listProducts error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_LIST_PRODUCTS_ERROR', 'Failed to fetch synced Shopify products.');
    }
  },

  /**
   * List synchronized Shopify orders scoped strictly to authenticated tenant
   * GET /api/shopify/orders | GET /api/whitelabel/shopify/orders
   */
  listOrders: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const requestedTenantId = (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.listSyncedOrders({
        tenant,
        masterDb,
        page: req.query && req.query.page,
        count: req.query && req.query.count,
        financialStatus: req.query && req.query.financial_status,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Synced Shopify orders fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.listOrders error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_LIST_ORDERS_ERROR', 'Failed to fetch synced Shopify orders.');
    }
  },

  /**
   * Register required Shopify webhooks for authenticated tenant's store
   * POST /api/shopify/webhooks/register | POST /api/whitelabel/shopify/webhooks/register
   */
  registerWebhooks: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedTenantId = body.tenant_id || (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.registerWebhooks({
        tenant,
        topics: Array.isArray(body.topics) && body.topics.length > 0 ? body.topics : undefined,
        webhookAddress: body.webhook_address || undefined,
        masterDb,
        httpClient: req._httpClient || undefined,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify webhooks registered successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.registerWebhooks error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_WEBHOOK_REGISTER_ERROR', 'Failed to register Shopify webhooks.');
    }
  },

  /**
   * Receive and verify incoming Shopify webhook deliveries (HMAC-SHA256 + idempotency)
   * POST /api/shopify/webhooks | POST /api/whitelabel/shopify/webhooks
   */
  webhook: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const data = await ShopifyService.handleWebhook({
        headers: req.headers || {},
        rawBody: req.rawBody !== undefined ? req.rawBody : null,
        body: req.body || {},
        masterDb,
        backgroundDispatcher: req._backgroundDispatcher || undefined,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: data.duplicate ? 'Duplicate Shopify webhook ignored.' : 'Shopify webhook processed.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.webhook error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_WEBHOOK_ERROR', 'Failed to process Shopify webhook.');
    }
  },

  /**
   * Unified manual/background Shopify sync endpoint (products, orders, or all)
   * POST /api/shopify/sync | POST /api/whitelabel/shopify/sync
   */
  sync: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedTenantId = body.tenant_id || (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const background = body.background === true || body.background === 'true';
      const data = await ShopifyService.syncAll({
        tenant,
        scope: body.scope || (req.query && req.query.scope) || 'all',
        background,
        limit: body.limit || (req.query && req.query.limit),
        maxPages: body.max_pages || (req.query && req.query.max_pages),
        masterDb,
        httpClient: req._httpClient || undefined,
        backgroundDispatcher: req._backgroundDispatcher || undefined,
      });

      return res.status(background ? 202 : 200).json({
        success: true,
        code: background ? 202 : 200,
        message: background ? 'Shopify synchronization queued.' : 'Shopify synchronization completed.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.sync error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_SYNC_ERROR', 'Failed to synchronize Shopify store.');
    }
  },

  /**
   * Get Shopify sync status & recent sync job history
   * GET /api/shopify/sync-status | GET /api/whitelabel/shopify/sync-status
   */
  syncStatus: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const requestedTenantId = (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.getSyncStatus({ tenant, masterDb });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify sync status fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.syncStatus error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_SYNC_STATUS_ERROR', 'Failed to fetch Shopify sync status.');
    }
  },

  /**
   * Record Shopify storefront or conversion tracking event idempotently
   * POST /api/shopify/tracking/events | POST /api/whitelabel/shopify/tracking/events
   */
  trackEvent: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      let tenant = null;

      if (req.identity) {
        const requestedTenantId = body.tenant_id || (req.query && req.query.tenant_id) || null;
        tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);
      } else if (req.tenant) {
        tenant = req.tenant;
      }

      const data = await ShopifyService.trackStorefrontEvent({
        tenant,
        shopDomain: body.shop_domain || body.shop || null,
        eventType: body.event_type || body.event,
        eventId: body.event_id || body.idempotency_key || null,
        payload: body.payload || body,
        masterDb,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: data.duplicate ? 'Duplicate Shopify tracking event ignored.' : 'Shopify tracking event recorded.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.trackEvent error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_TRACKING_ERROR', 'Failed to record Shopify tracking event.');
    }
  },

  /**
   * Get Shopify tracking integration summary for authenticated tenant
   * GET /api/shopify/tracking/status | GET /api/whitelabel/shopify/tracking/status
   */
  trackingStatus: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const requestedTenantId = (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.getTrackingSummary({ tenant, masterDb });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify tracking status fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.trackingStatus error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_TRACKING_STATUS_ERROR', 'Failed to fetch Shopify tracking status.');
    }
  },

  /**
   * Update Shopify tracking settings for authenticated tenant
   * PUT /api/shopify/tracking/settings | PUT /api/whitelabel/shopify/tracking/settings
   */
  updateTrackingSettings: async function (req, res) {
    try {
      const masterDb = await resolveMasterDb(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedTenantId = body.tenant_id || (req.query && req.query.tenant_id) || null;
      const tenant = await resolveAuthorizedTenant(req, masterDb, requestedTenantId);

      const data = await ShopifyService.updateTrackingSettings({
        tenant,
        trackingEnabled: body.tracking_enabled !== undefined ? body.tracking_enabled : body.enabled,
        masterDb,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify tracking settings updated successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return sendErrorResponse(res, err.statusCode, err.code, err.message, err.details);
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelShopifyController.updateTrackingSettings error:', err.message);
      }
      return sendErrorResponse(res, 500, 'SHOPIFY_TRACKING_SETTINGS_ERROR', 'Failed to update Shopify tracking settings.');
    }
  },
};
