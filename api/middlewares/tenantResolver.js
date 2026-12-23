/**
 * api/middlewares/tenantResolver.js
 *
 * @description :: Multi-tenant request resolution middleware.
 *                 Executes before routes are dispatched:
 *                 - Drops spoofed x-tenant headers
 *                 - Bypasses tenant-agnostic/platform paths
 *                 - Resolves tenant from hostname (subdomain or custom CNAME domain)
 *                 - Enforces subscription plan billing gating (allowing only billing paths if unpaid)
 *                 - Connects to dedicated tenant database and binds to AsyncLocalStorage (ALS)
 */

const { ObjectId } = require('mongodb');
const multiTenant = require('../utils/multiTenant');
const tenantHost = require('../services/tenantHost.service');
const jwtService = require('../services/jwt');

function extractBearerToken(req) {
  if (req.headers && req.headers.authorization) {
    const parts = String(req.headers.authorization).split(' ');
    if (parts.length === 2 && /^Bearer$/i.test(parts[0])) {
      return parts[1];
    }
  }
  if (req.query && req.query.access_token) {
    return String(req.query.access_token);
  }
  return null;
}

function verifyJwtPayload(token) {
  if (!token) return Promise.resolve(null);
  const verifier = (typeof jwt !== 'undefined' && jwt.decode && jwt.verify) ? jwt : jwtService;
  const decoded = verifier.decode(token);
  if (!decoded) return Promise.resolve(null);
  return new Promise((resolve) => {
    verifier.verify(token, decoded, (err, payload) => {
      if (err || !payload) return resolve(null);
      return resolve(payload);
    });
  });
}

async function findTenantByUserToken(req, rawHost) {
  const token = extractBearerToken(req);
  if (!token) return null;

  const payload = await verifyJwtPayload(token);
  if (!payload) return null;

  const masterDb = await multiTenant.getMasterDb();
  if (!masterDb) return null;

  if (payload.subdomain) {
    const slug = String(payload.subdomain).toLowerCase().trim();
    const bySub = await masterDb.collection('tenants').findOne({ subdomain: slug, isDeleted: { $ne: true } });
    if (bySub) {
      return { hostInfo: { kind: 'tenant', subdomain: bySub.subdomain, host: rawHost }, tenant: bySub };
    }
  }

  if (!payload.user_id) return null;

  const userQuery = ObjectId.isValid(payload.user_id)
    ? { $or: [{ _id: new ObjectId(payload.user_id) }, { id: payload.user_id }] }
    : { id: payload.user_id };

  // Keep master/super-admin tokens operating on Master DB
  const masterUser = await masterDb.collection('users').findOne(userQuery, { projection: { _id: 1 } });
  if (masterUser) return null;

  const tenants = await masterDb
    .collection('tenants')
    .find({
      db_name: { $exists: true, $nin: [null, ''] },
      isDeleted: { $ne: true }
    })
    .toArray();

  for (const tenant of tenants) {
    try {
      const tenantDb = await multiTenant.ensureTenantConnection(tenant.db_name, tenant.db_connection_uri);
      const found = await tenantDb.collection('users').findOne(userQuery, { projection: { _id: 1 } });
      if (found) {
        return { hostInfo: { kind: 'tenant', subdomain: tenant.subdomain, host: rawHost }, tenant };
      }
    } catch (err) {
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.warn(`tenantResolver: skipped token lookup in '${tenant.db_name}':`, err.message);
      }
    }
  }

  return null;
}

// Paths that are globally agnostic of tenant context (master platform operations)
const TENANT_AGNOSTIC_PATH_PREFIXES = [
  '/platform/',
  '/admin/whitelabel/',
  '/api/admin/shopify/',
  '/api/whitelabel/shopify/callback',
  '/api/whitelabel/shopify/webhooks',
  '/api/whitelabel/shopify/tracking/events',
  '/api/shopify/callback',
  '/api/shopify/webhooks',
  '/api/shopify/tracking/events',
  '/health',
  '/favicon.ico',
  '/assets/',
  '/images/',
  '/documents/',
  '/uploads/',
  '/styles/',
  '/js/',
  '/fonts/',
  '/homepage'
];

// Billing & authentication allowlist accessible even when plan status is pending_payment/suspended
const BILLING_ALLOWLIST_PATH_PREFIXES = [
  '/platform/checkout',
  '/platform/subscribe',
  '/billing',
  '/user/signin',
  '/admin/signin',
  '/logout',
  '/change/password',
  '/reset/password',
  '/forgot/password'
];

module.exports = async function tenantResolver(req, res, next) {
  // 1. Drop internal sensitive override headers (db name / internal IDs)
  if (process.env.NODE_ENV === 'production') {
    delete req.headers['x-tenant-id'];
    delete req.headers['x-tenant-db'];
  }

  const reqPath = req.path || req.url || '/';

  // 2. Check if request path is tenant-agnostic (platform admin / master signup / health)
  const isAgnostic = TENANT_AGNOSTIC_PATH_PREFIXES.some(prefix => reqPath.startsWith(prefix));
  if (isAgnostic) {
    req.tenant = null;
    req.isMaster = true;
    return multiTenant.runWithTenant({ tenant: null, isMaster: true }, next);
  }

  // 3. Parse Host header
  let rawHost = req.headers['x-forwarded-host'] || req.headers.host || '';
  let hostInfo = tenantHost.parseTenantHost(rawHost);

  // If host is API root / platform root / dev host, check Origin/Referer (from SPA frontends) or custom tenant header
  if (hostInfo.kind === 'root' || hostInfo.kind === 'platform-admin') {
    const originHeader = req.headers.origin || '';
    const refererHeader = req.headers.referer || '';
    if (originHeader) {
      const originHost = originHeader.replace(/^https?:\/\//, '').split('/')[0];
      const originInfo = tenantHost.parseTenantHost(originHost);
      if (originInfo.kind === 'tenant' || originInfo.kind === 'custom_domain') {
        hostInfo = originInfo;
        rawHost = originHost;
      }
    } else if (refererHeader) {
      // Only honor Referer fallback for known platform tenant subdomains, so external referers
      // (e.g. yopmail.com, mail.google.com) are never misread as unregistered custom domains.
      const refererHost = refererHeader.replace(/^https?:\/\//, '').split('/')[0];
      const refererInfo = tenantHost.parseTenantHost(refererHost);
      if (refererInfo.kind === 'tenant') {
        hostInfo = refererInfo;
        rawHost = refererHost;
      }
    }

    // Support explicit tenant header or query param (for Mobile Apps, Postman, or local testing)
    const explicitSubdomain = req.headers['x-tenant-subdomain'] || req.query.subdomain;
    const explicitDomain = req.headers['x-tenant-domain'];
    if (explicitSubdomain && (hostInfo.kind === 'root' || hostInfo.kind === 'platform-admin')) {
      hostInfo = {
        kind: 'tenant',
        subdomain: String(explicitSubdomain).toLowerCase().trim(),
        host: rawHost
      };
    } else if (explicitDomain && (hostInfo.kind === 'root' || hostInfo.kind === 'platform-admin')) {
      const domainStr = String(explicitDomain).toLowerCase().trim();
      const parsedExplicit = domainStr.includes('.')
        ? tenantHost.parseTenantHost(domainStr)
        : { kind: 'tenant', subdomain: domainStr, host: rawHost };
      if (parsedExplicit.kind === 'tenant' || parsedExplicit.kind === 'custom_domain') {
        hostInfo = parsedExplicit;
      }
    }
  }

  // 3b. If still on root/platform host without tenant headers, infer tenant from verified Bearer JWT
  let tokenResolvedTenant = null;
  if (hostInfo.kind === 'root' || hostInfo.kind === 'platform-admin') {
    try {
      const tokenMatch = await findTenantByUserToken(req, rawHost);
      if (tokenMatch) {
        hostInfo = tokenMatch.hostInfo;
        tokenResolvedTenant = tokenMatch.tenant;
      }
    } catch (tokenErr) {
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.warn('tenantResolver: Error resolving tenant from token:', tokenErr.message);
      }
    }
  }

  // 4. If platform root or admin portal without tenant origin/header, execute in master platform context
  if (hostInfo.kind === 'root' || hostInfo.kind === 'platform-admin') {
    req.tenant = null;
    req.isMaster = true;
    return multiTenant.runWithTenant({ tenant: null, isMaster: true }, next);
  }

  // 5. Lookup Tenant record from Master Database (upfilly_master)
  let tenant = tokenResolvedTenant;
  if (!tenant) {
    try {
      const queryObj = hostInfo.kind === 'tenant'
        ? { subdomain: hostInfo.subdomain, isDeleted: false }
        : { custom_domain: hostInfo.customDomain, isDeleted: false };

      if (typeof Tenants !== 'undefined' && Tenants.findOne) {
        tenant = await Tenants.findOne(queryObj);
      }

      if (!tenant) {
        const masterDb = await multiTenant.getMasterDb();
        if (masterDb) {
          const mongoQuery = hostInfo.kind === 'tenant'
            ? { subdomain: hostInfo.subdomain, isDeleted: { $ne: true } }
            : { custom_domain: hostInfo.customDomain, isDeleted: { $ne: true } };
          tenant = await masterDb.collection('tenants').findOne(mongoQuery);

          // Fallback: Check if an existing brand user registered this sub_domain in users collection
          if (!tenant && hostInfo.kind === 'tenant') {
            const legacyUser = await masterDb.collection('users').findOne({
              sub_domain: hostInfo.subdomain,
              isDeleted: { $ne: true }
            });
            if (legacyUser) {
              const tenantSlug = hostInfo.subdomain;
              const dedicatedDbName = multiTenant.buildTenantDbName(tenantSlug);
              const newTenantDoc = {
                business_name: legacyUser.company_name || legacyUser.brand_name || `${legacyUser.firstName || 'Brand'} Organization`,
                subdomain: tenantSlug,
                db_name: dedicatedDbName,
                admin_email: (legacyUser.email || '').toLowerCase().trim(),
                admin_name: legacyUser.fullName || `${legacyUser.firstName || ''} ${legacyUser.lastName || ''}`.trim(),
                whitelabel_type: 'merchant',
                onboarding_step: 'completed',
                plan_status: 'active',
                status: 'active',
                master_user_id: String(legacyUser._id || legacyUser.id),
                is_existing_brand_upgrade: true,
                isDeleted: false,
                createdAt: new Date(),
                updatedAt: new Date()
              };
              const ins = await masterDb.collection('tenants').insertOne(newTenantDoc);
              newTenantDoc._id = ins.insertedId;
              newTenantDoc.id = ins.insertedId.toString();
              tenant = newTenantDoc;
            }
          }
        }
      }
    } catch (err) {
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('tenantResolver: Error querying tenant:', err.message);
      }
    }
  }

  // 6. Tenant not found -> Return 404 Site Not Found
  if (!tenant) {
    return res.status(404).json({
      success: false,
      code: 404,
      message: 'Site not found. No tenant business registered for this domain.',
      domain: rawHost
    });
  }

  // 7. Status & Plan Billing Gating
  const planStatus = tenant.plan_status || 'pending_payment';
  const isInactivePlan = (planStatus === 'pending_payment' || planStatus === 'suspended' || planStatus === 'canceled' || planStatus === 'past_due');

  if (isInactivePlan) {
    // Check if current route is in the billing/auth allowlist
    const isAllowed = BILLING_ALLOWLIST_PATH_PREFIXES.some(prefix => reqPath.startsWith(prefix));

    if (!isAllowed) {
      return res.status(402).json({
        success: false,
        code: 402,
        message: 'Subscription plan is inactive. Please complete your subscription plan payment to unlock platform features.',
        plan_status: planStatus,
        checkout_url: `https://${tenantHost.getPrimaryBaseDomain()}/billing/checkout?tenant_id=${tenant.id || tenant._id}`
      });
    }
  }

  // 8. Attach tenant to request and resolve dedicated database connection
  req.tenant = tenant;

  // Coexistence rule: If tenant has a dedicated db_name, route through dedicated DB connection
  if (tenant.db_name) {
    try {
      const tenantDb = await multiTenant.ensureTenantConnection(tenant.db_name, tenant.db_connection_uri);
      req.tenantDb = tenantDb;
      req.tenantDbName = tenant.db_name;

      // Run entire request lifecycle inside ALS tenant context
      return multiTenant.runWithTenant({
        tenant,
        dbName: tenant.db_name,
        db: tenantDb
      }, next);
    } catch (dbErr) {
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error(`tenantResolver: Failed to connect to tenant database '${tenant.db_name}':`, dbErr.message);
      }
      return res.status(503).json({
        success: false,
        code: 503,
        message: 'Tenant database service is temporarily unavailable. Please try again shortly.'
      });
    }
  }

  // Legacy fallback: Tenant without dedicated db_name operates on master/default DB
  return multiTenant.runWithTenant({ tenant, dbName: null, db: null }, next);
};

