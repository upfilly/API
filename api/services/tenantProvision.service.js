/**
 * api/services/tenantProvision.service.js
 *
 * @description :: Provisions a brand-new dedicated database for a newly registered tenant business.
 *                 Follows the reference architecture:
 *                 - Creates dedicated database connection
 *                 - Sets up collections and performance indexes
 *                 - Seeds initial admin account, default email templates, and roles
 *                 - Updates Master Tenant record with db_name and provisioned_at
 *                 - Idempotent: safe to run multiple times without duplicating data
 */

const bcrypt = require('bcrypt-nodejs');
const multiTenant = require('../utils/multiTenant');

function logInfo(...args) {
  if (typeof sails !== 'undefined' && sails.log && sails.log.info) {
    sails.log.info(...args);
  } else {
    console.log(...args);
  }
}

function logError(...args) {
  if (typeof sails !== 'undefined' && sails.log && sails.log.error) {
    sails.log.error(...args);
  } else {
    console.error(...args);
  }
}

function buildDefaultTenantSettings(tenant, masterSettings) {
  const base = masterSettings || {};
  const businessName = (tenant && (tenant.business_name || tenant.trading_name || tenant.legal_company_name)) || base.company_name || 'Upfilly';
  const contactEmail = (tenant && (tenant.admin_email || tenant.billing_email)) || base.company_email || '';
  const supportEmail = (tenant && (tenant.billing_email || tenant.admin_email)) || base.support_email || contactEmail;
  const siteName = (tenant && tenant.brand_name) || businessName;
  const year = new Date().getFullYear();

  return {
    logo: (tenant && tenant.logo_url) || base.logo || '',
    fav_icon: (tenant && tenant.favicon_url) || base.fav_icon || '',
    website_email: contactEmail || base.website_email || '',
    company_name: businessName,
    company_email: contactEmail,
    company_address: (tenant && tenant.registered_address && tenant.registered_address.line1) || base.company_address || '',
    company_country_code: (tenant && tenant.registered_address && tenant.registered_address.country_code) || base.company_country_code || 'US',
    company_dial_code: base.company_dial_code || '+1',
    company_mobile_no: (tenant && tenant.phone) || base.company_mobile_no || '',
    support_email: supportEmail,
    sales_tax: typeof base.sales_tax === 'number' ? base.sales_tax : 0,
    brand_fee: typeof base.brand_fee === 'number' ? base.brand_fee : 0,
    earning_fee: typeof base.earning_fee === 'number' ? base.earning_fee : 0,
    site_name: siteName,
    meta_title: siteName,
    meta_description: base.meta_description || `${siteName} Affiliate Portal`,
    google_api_key: base.google_api_key || '',
    copy_right: `${siteName} © Copyright ${year}`,
    isDeleted: false
  };
}

function formatTenantAddress(addr) {
  if (!addr || typeof addr !== 'object') return '';
  return [addr.line1, addr.line2, addr.city, addr.postal_code, addr.country_code]
    .map((v) => (v ? String(v).trim() : ''))
    .filter(Boolean)
    .join(', ');
}

function resolveProvisionedPassword(options, tenant) {
  if (options && options.hashedPassword) {
    return { hashedPassword: options.hashedPassword, hasExplicitPassword: true };
  }
  if (options && options.password) {
    return {
      hashedPassword: bcrypt.hashSync(options.password, bcrypt.genSaltSync(10)),
      hasExplicitPassword: true
    };
  }
  if (tenant && tenant.draft_password) {
    return { hashedPassword: tenant.draft_password, hasExplicitPassword: true };
  }
  return {
    hashedPassword: bcrypt.hashSync('Upfilly@2026!', bcrypt.genSaltSync(10)),
    hasExplicitPassword: false
  };
}

module.exports = {
  buildDefaultTenantSettings,

  /**
   * Provision dedicated MongoDB database for a tenant business
   * @param {Object} tenant - Tenant master record from Tenants collection
   * @param {Object} [options] - Initial setup options (initial admin password, branding, etc.)
   * @returns {Promise<Object>} { success: true, dbName: string }
   */
  provisionTenantDatabase: async function (tenant, options = {}) {
    if (!tenant || !tenant.subdomain) {
      throw new Error('tenantProvision.provisionTenantDatabase: Invalid tenant record');
    }

    const tenantId = tenant.id || tenant._id;
    const dbName = tenant.db_name || multiTenant.buildTenantDbName(tenant.subdomain, tenantId);

    logInfo(`tenantProvision: Starting provisioning for tenant '${tenant.subdomain}' -> DB: '${dbName}'`);

    // Ensure connection to the new dedicated tenant database
    const tenantDb = await multiTenant.ensureTenantConnection(dbName, tenant.db_connection_uri);

    try {
      // 1. Build performance and constraint indexes in dedicated database
      await Promise.all([
        tenantDb.collection('users').createIndex({ email: 1 }, { unique: true, background: true }),
        tenantDb.collection('users').createIndex({ role: 1, status: 1 }, { background: true }),
        tenantDb.collection('users').createIndex({ brand_name: 1 }, { background: true }),
        tenantDb.collection('campaign').createIndex({ brand_id: 1, status: 1 }, { background: true }),
        tenantDb.collection('affiliatelink').createIndex({ affilaite_unique_id: 1 }, { unique: true, background: true }),
        tenantDb.collection('affiliatelink').createIndex({ brand_id: 1, affiliate_id: 1 }, { background: true }),
        tenantDb.collection('commission').createIndex({ brand_id: 1, affiliate_id: 1 }, { background: true }),
        tenantDb.collection('commission').createIndex({ status: 1 }, { background: true }),
        tenantDb.collection('cookies').createIndex({ click_id: 1 }, { background: true }),
        tenantDb.collection('banner').createIndex({ brand_id: 1 }, { background: true }),
        tenantDb.collection('coupon').createIndex({ brand_id: 1, coupon_code: 1 }, { background: true }),
        tenantDb.collection('transactions').createIndex({ user_id: 1 }, { background: true }),
      ]);

      // 2. Seed initial Business Admin user in dedicated database (Idempotent)
      const adminEmail = (tenant.admin_email || '').toLowerCase().trim();
      const existingUser = await tenantDb.collection('users').findOne({ email: adminEmail });

      const resolvedFirstName = tenant.first_name || (tenant.admin_name ? tenant.admin_name.split(' ')[0] : 'Admin');
      const resolvedLastName = tenant.last_name || (tenant.admin_name ? tenant.admin_name.split(' ').slice(1).join(' ') : 'Manager') || 'Manager';
      const resolvedFullName = tenant.admin_name || `${resolvedFirstName} ${resolvedLastName}`.trim();

      if (!existingUser && adminEmail) {
        const { hashedPassword } = resolveProvisionedPassword(options, tenant);
        const regAddr = (tenant && tenant.registered_address && typeof tenant.registered_address === 'object')
          ? tenant.registered_address
          : null;

        await tenantDb.collection('users').insertOne({
          firstName: resolvedFirstName,
          lastName: resolvedLastName,
          fullName: resolvedFullName,
          brand_name: tenant.business_name,
          company_name: tenant.legal_company_name || tenant.business_name || '',
          company_registration_number: tenant.company_registration_number || '',
          taxId: tenant.vat_tax_id || '',
          billing_email: tenant.billing_email || adminEmail,
          website: tenant.company_website || tenant.website || '',
          company_url: tenant.company_website || tenant.website || '',
          industry: tenant.industry || '',
          tracking_hostname: tenant.tracking_domain || '',
          white_label_address: regAddr,
          address: formatTenantAddress(regAddr),
          city: (regAddr && regAddr.city) || '',
          pincode: (regAddr && regAddr.postal_code) || '',
          country: (regAddr && regAddr.country_code) || '',
          mobileNo: tenant.mobileNo || tenant.phone || '',
          phone: tenant.phone || tenant.mobileNo || '',
          dialCode: tenant.dialCode || '',
          email: adminEmail,
          password: hashedPassword,
          encryptedPassword: hashedPassword,
          role: 'admin',
          isVerified: 'Y',
          status: 'active',
          request_status: tenant.request_status || 'pending',
          terms_and_conditions: true,
          sub_domain: tenant.subdomain,
          paymentMethodType: options.paymentMethodType !== undefined ? options.paymentMethodType : (tenant.paymentMethodType || null),
          createdAt: new Date(),
          updatedAt: new Date(),
          isDeleted: false
        });
        logInfo(`tenantProvision: Created initial brand admin for '${adminEmail}' in '${dbName}'`);
      } else if (existingUser && options.syncPassword) {
        const { hashedPassword, hasExplicitPassword } = resolveProvisionedPassword(options, tenant);
        const tenantWebsite = tenant.company_website || tenant.website || '';
        const existingUserUpdates = {};
        if (hasExplicitPassword) {
          existingUserUpdates.password = hashedPassword;
          existingUserUpdates.encryptedPassword = hashedPassword;
        }
        if (tenantWebsite && !existingUser.website) {
          existingUserUpdates.website = tenantWebsite;
        }
        if (tenantWebsite && !existingUser.company_url) {
          existingUserUpdates.company_url = tenantWebsite;
        }
        if (Object.keys(existingUserUpdates).length > 0) {
          existingUserUpdates.updatedAt = new Date();
          await tenantDb.collection('users').updateOne(
            { _id: existingUser._id },
            { $set: existingUserUpdates }
          );
          if (hasExplicitPassword) {
            logInfo(`tenantProvision: Synced onboarding password for '${adminEmail}' in '${dbName}'`);
          }
        }
      }

      // 2b. Seed Stripe BYOK Gateway Settings if provided
      if (tenant.tenant_stripe_publishable_key || options.stripe_publishable_key) {
        const pubKey = tenant.tenant_stripe_publishable_key || options.stripe_publishable_key;
        const secKey = tenant.tenant_stripe_secret_key || options.stripe_secret_key;
        const env = tenant.tenant_stripe_environment || options.environment || 'test';
        const cur = tenant.tenant_stripe_currency || options.currency || 'USD';
        const descriptor = tenant.statement_descriptor || options.statement_descriptor || tenant.business_name;

        await tenantDb.collection('settings').updateOne(
          { type: 'payment_gateway' },
          {
            $set: {
              type: 'payment_gateway',
              gateway: 'stripe',
              environment: env,
              publishable_key: pubKey,
              secret_key: secKey,
              currency: cur,
              statement_descriptor: descriptor,
              updatedAt: new Date()
            }
          },
          { upsert: true }
        );
        logInfo(`tenantProvision: Configured payment_gateway settings in '${dbName}'`);
      }

      // 2c. Seed default site/branding settings document (isDeleted: false) if missing
      const existingSiteSettings = await tenantDb.collection('settings').findOne({ isDeleted: false });
      const masterDbForSettings = await multiTenant.getMasterDb();
      if (!existingSiteSettings) {
        const masterSettings = masterDbForSettings
          ? await masterDbForSettings.collection('settings').findOne({ isDeleted: { $ne: true } })
          : null;
        const defaultSettings = buildDefaultTenantSettings(tenant, masterSettings);
        defaultSettings.createdAt = new Date();
        defaultSettings.updatedAt = new Date();
        await tenantDb.collection('settings').insertOne(defaultSettings);
        logInfo(`tenantProvision: Seeded default site settings in '${dbName}'`);
      }

      // 3. Seed default Email Templates for the tenant
      const templateCount = await tenantDb.collection('emailtemplate').countDocuments();
      if (templateCount === 0) {
        await tenantDb.collection('emailtemplate').insertMany([
          {
            template_name: 'Affiliate Welcome Email',
            subject: `Welcome to ${tenant.business_name} Affiliate Program!`,
            body: '<p>Hi {{affiliate_name}},</p><p>Welcome to our partner program! Access your referral links and assets inside your partner dashboard.</p>',
            status: 'active',
            createdAt: new Date(),
            updatedAt: new Date()
          },
          {
            template_name: 'Commission Earned Notification',
            subject: `New Commission Earned with ${tenant.business_name}!`,
            body: '<p>Congratulations {{affiliate_name}},</p><p>You just earned a new commission of {{commission_amount}} for order #{{order_id}}.</p>',
            status: 'active',
            createdAt: new Date(),
            updatedAt: new Date()
          }
        ]);
      }

      // 4. Seed default Brand Subscription Plans for this tenant
      const planCount = await tenantDb.collection('subscriptionplans').countDocuments();
      if (planCount === 0) {
        await tenantDb.collection('subscriptionplans').insertMany([
          {
            name: 'Free Trial',
            amount: 0,
            plan_type: 'free',
            payment_type: 'trial',
            status: 'active',
            interval: 'month',
            interval_count: 1,
            trial_period_days: 14,
            category: 'normal',
            currency: 'USD',
            features: ['Up to 5 Campaigns', 'Unlimited Referral Links', 'Real-time Analytics'],
            isDeleted: false,
            createdAt: new Date(),
            updatedAt: new Date()
          },
          {
            name: 'Starter Plan',
            amount: 29,
            plan_type: 'paid',
            payment_type: 'recurring',
            status: 'active',
            interval: 'month',
            interval_count: 1,
            trial_period_days: 0,
            category: 'normal',
            currency: 'USD',
            features: ['Up to 20 Campaigns', 'Custom Commission Rules', 'Email Automation'],
            isDeleted: false,
            createdAt: new Date(),
            updatedAt: new Date()
          },
          {
            name: 'Growth Plan',
            amount: 79,
            plan_type: 'paid',
            payment_type: 'recurring',
            status: 'active',
            interval: 'month',
            interval_count: 1,
            trial_period_days: 0,
            category: 'normal',
            currency: 'USD',
            features: ['Unlimited Campaigns', 'Multi-tier Affiliates', 'Priority Support'],
            isDeleted: false,
            createdAt: new Date(),
            updatedAt: new Date()
          }
        ]);
        logInfo(`tenantProvision: Seeded default Brand Subscription Plans in '${dbName}'`);
      }

      // 5. Update Master Tenant record with db_name and provisioned timestamp
      const masterDb = masterDbForSettings || await multiTenant.getMasterDb();
      if (masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          await masterDb.collection('tenants').updateOne(
            { _id: new ObjectId(String(tenantId)) },
            { $set: { db_name: dbName, provisioned_at: new Date(), request_status: tenant.request_status || 'pending' } }
          );
        } catch (e) {
          await masterDb.collection('tenants').updateOne(
            { id: String(tenantId) },
            { $set: { db_name: dbName, provisioned_at: new Date(), request_status: tenant.request_status || 'pending' } }
          );
        }
      }

      if (typeof Tenants !== 'undefined' && Tenants.updateOne) {
        try {
          await Tenants.updateOne({ id: tenantId }).set({
            db_name: dbName,
            provisioned_at: new Date()
          });
        } catch (e) {}
      }

      logInfo(`tenantProvision: Provisioning complete for '${tenant.subdomain}' -> '${dbName}'`);
      return { success: true, dbName };
    } catch (err) {
      logError(`tenantProvision: Error provisioning database '${dbName}':`, err.message);
      throw err;
    }
  }
};

