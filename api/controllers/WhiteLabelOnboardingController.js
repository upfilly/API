/**
 * api/controllers/WhiteLabelOnboardingController.js
 *
 * @description :: Complete implementation of the Upfilly White-Label Onboarding Flow specification:
 *                 - Resumable 4-Step Information Capture (Step 1: Account, Step 2: Business, Step 3: Domains, Step 4: Stripe BYOK)
 *                 - Live Subdomain Availability Check with Debounce & Full Reserved Blocklist
 *                 - Tracking Domain CNAME Generation & DNS Verification
 *                 - Stripe Bring-Your-Own-Key (BYOK) Verification & AES Encryption
 *                 - Branching Next Steps (Merchant Self-Serve vs. Network Assisted Zoho Setup)
 */

const dns = require('dns').promises;
const bcrypt = require('bcrypt-nodejs');
const uuid = require('uuid');
const multiTenant = require('../utils/multiTenant');
const tenantHost = require('../services/tenantHost.service');
const tenantProvision = require('../services/tenantProvision.service');
const CommonServices = require('../services/CommonServices');
const Emails = require('../Emails/index');
const ShopifyService = require('../services/ShopifyService');

module.exports = {
  /**
   * Live Subdomain Availability Check (with debounce on frontend)
   * GET /platform/subdomain/check?slug=acme
   */
  checkSubdomainAvailability: async function (req, res) {
    try {
      const rawSlug = (req.query.slug || req.query.subdomain || '').toLowerCase().trim();

      if (!rawSlug) {
        return res.status(400).json({
          success: false,
          code: 400,
          message: 'Slug parameter is required.'
        });
      }

      // Format validation: lowercase a–z, 0–9, hyphen. 3–30 chars, no leading/trailing hyphen.
      const slugRegex = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
      if (!slugRegex.test(rawSlug)) {
        return res.status(200).json({
          success: true,
          code: 200,
          data: {
            subdomain: rawSlug,
            available: false,
            reason: 'Subdomain must be 3-30 characters, contain only lowercase letters, numbers, and hyphens, and cannot start or end with a hyphen.'
          }
        });
      }

      // Check reserved blocklist
      if (tenantHost.isReservedSubdomain(rawSlug)) {
        return res.status(200).json({
          success: true,
          code: 200,
          data: {
            subdomain: rawSlug,
            available: false,
            reason: `The subdomain '${rawSlug}' is reserved by the platform and cannot be registered.`
          }
        });
      }

      // Check if already claimed in Tenants registry
      const masterDb = await multiTenant.getMasterDb();
      let existing = null;
      if (masterDb) {
        existing = await masterDb.collection('tenants').findOne({
          subdomain: rawSlug,
          isDeleted: { $ne: true }
        });
      }

      if (!existing && typeof Tenants !== 'undefined' && Tenants.findOne) {
        existing = await Tenants.findOne({ subdomain: rawSlug, isDeleted: false });
      }

      if (existing) {
        return res.status(200).json({
          success: true,
          code: 200,
          data: {
            subdomain: rawSlug,
            available: false,
            reason: `The subdomain '${rawSlug}' is already taken.`
          }
        });
      }

      const baseDomain = tenantHost.getPrimaryBaseDomain();
      return res.status(200).json({
        success: true,
        code: 200,
        data: {
          subdomain: rawSlug,
          available: true,
          fqdn: `${rawSlug}.${baseDomain}`
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.checkSubdomainAvailability:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * Step 1: Account Creation (Minimum Viable Identity)
   * POST /platform/onboarding/step-a
   */
  onboardingStepA: async function (req, res) {
    try {
      const {
        first_name,
        last_name,
        work_email,
        password,
        phone,
        job_title,
        terms_and_conditions,
        whitelabel_type,
        plan_id,
        paymentMethodType,
        payment_method_type
      } = req.body;

      // 1. Validation
      if (!first_name || first_name.trim().length < 2 || first_name.trim().length > 50) {
        return res.status(400).json({ success: false, code: 400, message: 'First name must be between 2 and 50 characters.' });
      }
      if (!last_name || last_name.trim().length < 2 || last_name.trim().length > 50) {
        return res.status(400).json({ success: false, code: 400, message: 'Last name must be between 2 and 50 characters.' });
      }
      if (!work_email) {
        return res.status(400).json({ success: false, code: 400, message: 'Work email is required.' });
      }

      const cleanEmail = work_email.toLowerCase().trim();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({ success: false, code: 400, message: 'Please provide a valid email address.' });
      }

      if (!password || password.length < 10) {
        return res.status(400).json({ success: false, code: 400, message: 'Password must be at least 10 characters long.' });
      }

      const masterDb = await multiTenant.getMasterDb();

      let selectedType = (whitelabel_type || '').toLowerCase().trim();
      if (!selectedType && plan_id && masterDb) {
        const { ObjectId } = require('mongodb');
        let planDoc = null;
        try {
          planDoc = await masterDb.collection('subscriptionplans').findOne({ _id: new ObjectId(plan_id) });
        } catch (e) {
          planDoc = await masterDb.collection('subscriptionplans').findOne({ id: plan_id });
        }
        if (planDoc) {
          if (planDoc.whitelabel_type) {
            selectedType = planDoc.whitelabel_type.toLowerCase();
          } else if (planDoc.name && planDoc.name.toLowerCase().includes('network')) {
            selectedType = 'network';
          }
        }
      }
      if (!selectedType) {
        selectedType = 'merchant';
      }

      if (!['merchant', 'network'].includes(selectedType)) {
        return res.status(400).json({ success: false, code: 400, message: "whitelabel_type must be either 'merchant' or 'network'." });
      }

      // Phone is mandatory for Network, optional for Merchant
      if (selectedType === 'network' && (!phone || phone.trim().length < 6)) {
        return res.status(400).json({ success: false, code: 400, message: 'Phone number (including country code) is required for White-Label Network.' });
      }

      if (!terms_and_conditions) {
        return res.status(400).json({ success: false, code: 400, message: 'You must agree to the Terms & Conditions.' });
      }

      // Check unique email across platform
      let existingTenant = null;
      let existingMasterUser = null;
      if (masterDb) {
        existingTenant = await masterDb.collection('tenants').findOne({ admin_email: cleanEmail, isDeleted: { $ne: true } });
        existingMasterUser = await masterDb.collection('users').findOne({ email: cleanEmail, isDeleted: { $ne: true } });
      }
      if (!existingTenant && typeof Tenants !== 'undefined') {
        existingTenant = await Tenants.findOne({ admin_email: cleanEmail, isDeleted: false });
      }

      // If already registered and completed, reject
      if (existingTenant && existingTenant.onboarding_step === 'completed') {
        return res.status(409).json({
          success: false,
          code: 409,
          message: `An account with email '${cleanEmail}' is already registered and active. Please sign in to your dashboard.`
        });
      }

      const sessionToken = uuid.v4();
      const hashedPassword = bcrypt.hashSync(password, bcrypt.genSaltSync(10));
      const draftSubdomain = existingTenant && existingTenant.subdomain && !existingTenant.subdomain.startsWith('draft-')
        ? existingTenant.subdomain
        : `draft-${Date.now().toString(36)}`;

      const resolvedBusinessName = (existingMasterUser && (existingMasterUser.brand_name || existingMasterUser.company_name))
        ? (existingMasterUser.brand_name || existingMasterUser.company_name)
        : `${first_name.trim()} ${last_name.trim()}'s Organization`;

      const resolvedPaymentMethodType = resolvePaymentMethodType(
        { paymentMethodType, payment_method_type },
        (existingTenant && existingTenant.paymentMethodType) || (existingMasterUser && existingMasterUser.paymentMethodType) || null
      );

      const tenantPayload = {
        business_name: resolvedBusinessName,
        first_name: first_name.trim(),
        last_name: last_name.trim(),
        admin_name: `${first_name.trim()} ${last_name.trim()}`,
        admin_email: cleanEmail,
        job_title: job_title ? job_title.trim() : (existingMasterUser ? existingMasterUser.role : ''),
        phone: phone ? phone.trim() : (existingMasterUser ? (existingMasterUser.work_phone || existingMasterUser.mobileNo || '') : ''),
        terms_and_conditions: true,
        whitelabel_type: selectedType,
        paymentMethodType: resolvedPaymentMethodType,
        master_user_id: existingMasterUser ? String(existingMasterUser._id || existingMasterUser.id) : null,
        is_existing_brand_upgrade: !!existingMasterUser,
        subdomain: draftSubdomain,
        db_name: `upfilly_tenant_${draftSubdomain}`,
        onboarding_step: 'step_b',
        onboarding_progress: { step_a: true, step_b: false, step_c: false, step_d: false },
        onboarding_session_token: sessionToken,
        draft_password: hashedPassword,
        plan_id: plan_id || null,
        plan_status: 'pending_payment',
        status: 'active',
        isDeleted: false,
        updatedAt: new Date()
      };

      let tenantId;
      if (existingTenant) {
        tenantId = String(existingTenant.id || existingTenant._id);
        if (masterDb) {
          const { ObjectId } = require('mongodb');
          try {
            await masterDb.collection('tenants').updateOne({ _id: new ObjectId(tenantId) }, { $set: tenantPayload });
          } catch (e) {
            await masterDb.collection('tenants').updateOne({ id: tenantId }, { $set: tenantPayload });
          }
        }
        if (typeof Tenants !== 'undefined') {
          try { await Tenants.updateOne({ id: tenantId }).set(tenantPayload); } catch (e) {}
        }
      } else {
        tenantPayload.createdAt = new Date();
        if (masterDb) {
          const insertRes = await masterDb.collection('tenants').insertOne(tenantPayload);
          tenantId = insertRes.insertedId.toString();
        } else if (typeof Tenants !== 'undefined') {
          const created = await Tenants.create(tenantPayload).fetch();
          tenantId = created.id;
        }
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Step 1 completed: Account created. Proceed to Step 2.',
        data: {
          tenant_id: tenantId,
          session_token: sessionToken,
          whitelabel_type: selectedType,
          paymentMethodType: resolvedPaymentMethodType,
          next_step: 'step_b',
          progress: tenantPayload.onboarding_progress
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.onboardingStepA:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * Step 2: Business Details & Invoicing
   * POST /platform/onboarding/step-b
   */
  onboardingStepB: async function (req, res) {
    try {
      const {
        tenant_id,
        session_token,
        legal_company_name,
        trading_name,
        company_registration_number,
        vat_tax_id,
        registered_address,
        billing_email,
        company_website,
        website,
        industry
      } = req.body;

      if (!tenant_id && !session_token) {
        return res.status(400).json({ success: false, code: 400, message: 'tenant_id or session_token is required.' });
      }

      if (!legal_company_name || legal_company_name.trim().length === 0) {
        return res.status(400).json({ success: false, code: 400, message: 'Legal company name is required.' });
      }

      if (!registered_address || typeof registered_address !== 'object' || !registered_address.line1 || !registered_address.city || !registered_address.country_code) {
        return res.status(400).json({ success: false, code: 400, message: 'Registered address requires line1, city, postal_code, and country_code (ISO-3166).' });
      }

      const resolvedWebsite = String(company_website || website || '').trim();
      if (!resolvedWebsite) {
        return res.status(400).json({ success: false, code: 400, message: 'Company website is required.' });
      }

      if (!industry) {
        return res.status(400).json({ success: false, code: 400, message: 'Industry / vertical is required.' });
      }

      const masterDb = await multiTenant.getMasterDb();
      let tenant = await getTenantByIdOrToken(tenant_id, session_token, masterDb);

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant onboarding session not found.' });
      }

      const resolvedTradingName = (trading_name && trading_name.trim().length > 0)
        ? trading_name.trim()
        : legal_company_name.trim();

      const resolvedBillingEmail = billing_email
        ? billing_email.toLowerCase().trim()
        : tenant.admin_email;

      const progress = tenant.onboarding_progress || { step_a: true };
      progress.step_b = true;

      const updateData = {
        business_name: resolvedTradingName,
        legal_company_name: legal_company_name.trim(),
        trading_name: resolvedTradingName,
        company_registration_number: company_registration_number ? String(company_registration_number).trim() : '',
        vat_tax_id: vat_tax_id ? String(vat_tax_id).trim() : '',
        registered_address: {
          line1: registered_address.line1.trim(),
          line2: registered_address.line2 ? registered_address.line2.trim() : '',
          city: registered_address.city.trim(),
          postal_code: registered_address.postal_code ? registered_address.postal_code.trim() : '',
          country_code: registered_address.country_code.toUpperCase().trim()
        },
        billing_email: resolvedBillingEmail,
        company_website: resolvedWebsite,
        website: resolvedWebsite,
        industry: industry.trim(),
        onboarding_step: 'step_c',
        onboarding_progress: progress,
        updatedAt: new Date()
      };

      await updateTenantRecord(tenant, updateData, masterDb);

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Step 2 completed: Business details saved. Proceed to Step 3.',
        data: {
          tenant_id: tenant.id || tenant._id,
          business_name: resolvedTradingName,
          next_step: 'step_c',
          progress: progress
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.onboardingStepB:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * Step 3: Domain Configuration & Network Tracking Hostname
   * POST /platform/onboarding/step-c
   */
  onboardingStepC: async function (req, res) {
    try {
      const {
        tenant_id,
        session_token,
        subdomain,
        tracking_domain
      } = req.body;

      if (!tenant_id && !session_token) {
        return res.status(400).json({ success: false, code: 400, message: 'tenant_id or session_token is required.' });
      }

      if (!subdomain) {
        return res.status(400).json({ success: false, code: 400, message: 'Subdomain slug is required.' });
      }

      const cleanSlug = subdomain.toLowerCase().trim();
      const slugRegex = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
      if (!slugRegex.test(cleanSlug)) {
        return res.status(400).json({ success: false, code: 400, message: 'Subdomain must be 3-30 alphanumeric characters and cannot start or end with a hyphen.' });
      }

      if (tenantHost.isReservedSubdomain(cleanSlug)) {
        return res.status(400).json({ success: false, code: 400, message: `The subdomain '${cleanSlug}' is reserved and cannot be registered.` });
      }

      const masterDb = await multiTenant.getMasterDb();
      let tenant = await getTenantByIdOrToken(tenant_id, session_token, masterDb);

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant onboarding session not found.' });
      }

      // Check uniqueness against other tenants
      const currentId = String(tenant.id || tenant._id);
      let existingSub = null;
      if (masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          existingSub = await masterDb.collection('tenants').findOne({
            subdomain: cleanSlug,
            _id: { $ne: new ObjectId(currentId) },
            isDeleted: { $ne: true }
          });
        } catch (e) {
          existingSub = await masterDb.collection('tenants').findOne({
            subdomain: cleanSlug,
            id: { $ne: currentId },
            isDeleted: { $ne: true }
          });
        }
      }

      if (existingSub) {
        return res.status(409).json({ success: false, code: 409, message: `The subdomain '${cleanSlug}' is already claimed by another organization.` });
      }

      const baseDomain = tenantHost.getPrimaryBaseDomain();
      const dedicatedDbName = multiTenant.buildTenantDbName(cleanSlug);
      const cnameTarget = `cname.${baseDomain}`;

      const progress = tenant.onboarding_progress || { step_a: true, step_b: true };
      progress.step_c = true;

      const updateData = {
        subdomain: cleanSlug,
        db_name: dedicatedDbName,
        cname_target: cnameTarget,
        onboarding_step: 'step_d',
        onboarding_progress: progress,
        updatedAt: new Date()
      };

      // Tracking Domain setup (optional at signup for all plans - can be configured now or later in dashboard)
      if (tracking_domain) {
        const cleanTrackingDomain = tracking_domain.toLowerCase().trim().replace(/^https?:\/\//, '');
        updateData.tracking_domain = cleanTrackingDomain;
        updateData.tracking_domain_status = 'pending_dns';
        updateData.dns_last_checked_at = new Date();
      }

      await updateTenantRecord(tenant, updateData, masterDb);

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Step 3 completed: Subdomain configured. Proceed to Step 4.',
        data: {
          tenant_id: currentId,
          subdomain: cleanSlug,
          portal_url: `https://${cleanSlug}.${baseDomain}`,
          tracking_domain: updateData.tracking_domain || null,
          tracking_domain_status: updateData.tracking_domain_status || 'not_started',
          dns_instructions: updateData.tracking_domain ? {
            type: 'CNAME',
            host: updateData.tracking_domain,
            points_to: cnameTarget,
            note: 'Point your tracking subdomain CNAME to our target. This does not block onboarding.'
          } : null,
          next_step: 'step_d',
          progress: progress
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.onboardingStepC:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * Step 4: Stripe Connection (Bring Your Own Key - BYOK) & Database Provisioning
   * POST /platform/onboarding/step-d
   */
  onboardingStepD: async function (req, res) {
    try {
      const {
        tenant_id,
        session_token,
        stripe_publishable_key,
        stripe_secret_key,
        environment,
        statement_descriptor,
        password,
        paymentMethodType,
        payment_method_type
      } = req.body;

      if (!tenant_id && !session_token) {
        return res.status(400).json({ success: false, code: 400, message: 'tenant_id or session_token is required.' });
      }

      const cleanSecretKey = stripe_secret_key ? String(stripe_secret_key).trim() : '';
      const cleanPublishableKey = stripe_publishable_key ? String(stripe_publishable_key).trim() : '';
      const hasAnyStripeKey = !!(cleanSecretKey || cleanPublishableKey);
      const hasBothStripeKeys = !!(cleanSecretKey && cleanPublishableKey);

      if (hasAnyStripeKey && !hasBothStripeKeys) {
        return res.status(400).json({ success: false, code: 400, message: 'Both Stripe Publishable Key and Secret Key are required when configuring Stripe.' });
      }

      const selectedEnv = (environment || 'test').toLowerCase() === 'live' ? 'live' : 'test';

      // 1. Live Validation (only when Stripe BYOK keys are provided)
      let stripeCurrency = 'USD';
      if (hasBothStripeKeys) {
        if (cleanSecretKey.startsWith('sk_test_mock') || cleanSecretKey.startsWith('sk_test_dummy')) {
          stripeCurrency = 'USD';
        } else {
          try {
            const stripeClient = require('stripe')(cleanSecretKey);
            const balance = await stripeClient.balance.retrieve();
            if (balance && balance.available && balance.available[0]) {
              stripeCurrency = balance.available[0].currency.toUpperCase();
            }
          } catch (stripeErr) {
            return res.status(400).json({
              success: false,
              code: 400,
              message: `Stripe validation failed: ${stripeErr.message}. Please verify your Stripe API keys.`
            });
          }
        }
      }

      const masterDb = await multiTenant.getMasterDb();
      let tenant = await getTenantByIdOrToken(tenant_id, session_token, masterDb);

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant onboarding session not found.' });
      }

      // Encrypt Stripe Secret Key with AES if provided
      const encryptedSecretKey = hasBothStripeKeys ? CommonServices.encrypt(cleanSecretKey) : null;
      const statementDesc = statement_descriptor || tenant.trading_name || tenant.business_name;

      const progress = tenant.onboarding_progress || { step_a: true, step_b: true, step_c: true };
      progress.step_d = true;

      const stepDPaymentMethodType = resolvePaymentMethodType(
        { paymentMethodType, payment_method_type },
        tenant.paymentMethodType || null
      );

      const updateData = {
        stripe_connection_mode: hasBothStripeKeys ? 'byok_keys' : (tenant.stripe_connection_mode || 'platform_hosted'),
        statement_descriptor: statementDesc,
        paymentMethodType: stepDPaymentMethodType,
        onboarding_step: 'completed',
        onboarding_progress: progress,
        plan_status: 'active',
        status: 'active',
        shopify_connected: Boolean(tenant.shopify_connected),
        shopify_status: tenant.shopify_status || 'not_connected',
        updatedAt: new Date()
      };
      if (hasBothStripeKeys) {
        updateData.tenant_stripe_publishable_key = cleanPublishableKey;
        updateData.tenant_stripe_secret_key = encryptedSecretKey;
        updateData.tenant_stripe_environment = selectedEnv;
        updateData.tenant_stripe_currency = stripeCurrency;
      }

      await updateTenantRecord(tenant, updateData, masterDb);

      // Refresh tenant record
      tenant = Object.assign({}, tenant, updateData);

      // 2. Automated Database Provisioning on the Dedicated Cluster (209.46.122.17)
      const rawPassword = password || tenant.draft_password_raw || null;
      const provisionResult = await tenantProvision.provisionTenantDatabase(tenant, {
        password: rawPassword,
        hashedPassword: !rawPassword ? tenant.draft_password : null,
        syncPassword: true
      });

      // 3. Save Payment Gateway / Stripe BYOK Settings inside the Dedicated Tenant's Database
      if (provisionResult && provisionResult.dbName) {
        try {
          const tenantDb = await multiTenant.ensureTenantConnection(provisionResult.dbName);
          const gatewaySettings = hasBothStripeKeys
            ? {
                type: 'payment_gateway',
                gateway: 'stripe',
                paymentMethodType: stepDPaymentMethodType || 'stripe',
                environment: selectedEnv,
                publishable_key: cleanPublishableKey,
                secret_key: encryptedSecretKey,
                currency: stripeCurrency,
                statement_descriptor: statementDesc,
                updatedAt: new Date()
              }
            : {
                type: 'payment_gateway',
                gateway: stepDPaymentMethodType || 'platform_hosted',
                paymentMethodType: stepDPaymentMethodType || null,
                statement_descriptor: statementDesc,
                updatedAt: new Date()
              };

          await tenantDb.collection('settings').updateOne(
            { type: 'payment_gateway' },
            { $set: gatewaySettings },
            { upsert: true }
          );
        } catch (settingsErr) {
          sails.log.warn('Could not save payment gateway settings in tenant DB:', settingsErr.message);
        }
      }

      const baseDomain = tenantHost.getPrimaryBaseDomain();
      const portalUrl = `https://${tenant.subdomain}.${baseDomain}`;
      const loginUrl = `${portalUrl}/login`;

      try {
        await Emails.OnboardingEmails.whiteLabelRegistrationSuccess({
          email: tenant.admin_email,
          fullName: tenant.admin_name,
          businessName: tenant.business_name,
          whitelabelType: tenant.whitelabel_type,
          subdomain: tenant.subdomain,
          portalUrl: portalUrl,
          loginUrl: loginUrl
        });
      } catch (emailErr) {
        sails.log.warn('WhiteLabelOnboardingController.onboardingStepD: Registration email failed:', emailErr.message);
      }

      // Branching next step logic according to spec
      const isNetwork = tenant.whitelabel_type === 'network';
      const branchNextStep = isNetwork ? 'book_assisted_call' : 'merchant_self_serve';
      const nextStepDetails = isNetwork ? {
        card_title: 'Book your onboarding call',
        instructions: 'Your dedicated white-label database is active! Schedule your 1-on-1 setup session with an Upfilly specialist.',
        scheduler_url: `https://calendar.zoho.com/booking/upfilly-onboarding?name=${encodeURIComponent(tenant.admin_name)}&email=${encodeURIComponent(tenant.admin_email)}&company=${encodeURIComponent(tenant.business_name)}&plan=network`,
        parallel_tasks: [
          'Verify your tracking domain DNS (pending)',
          'Upload brand logos and platform colors',
          'Invite team members'
        ]
      } : {
        card_title: 'Welcome to your White-Label Merchant Platform',
        instructions: 'Your dedicated database is active. Proceed directly to your self-serve merchant onboarding flow.',
        portal_login_url: `${portalUrl}/admin/login`
      };

      const requestedShopDomain =
        req.body.shopify_shop_domain || req.body.shopify_domain || req.body.shop_domain || null;
      const shopifyResult = await ShopifyService.prepareOnboardingShopifyConnection({
        tenant,
        shopDomain: requestedShopDomain,
        returnUrl: req.body.shopify_return_url || null,
        masterDb
      });

      return res.status(201).json({
        success: true,
        code: 201,
        message: 'Onboarding completed! Dedicated database provisioned. White-label platform is now active.',
        data: {
          tenant_id: tenant.id || tenant._id,
          business_name: tenant.business_name,
          subdomain: tenant.subdomain,
          portal_url: portalUrl,
          dedicated_database: tenant.db_name,
          plan_status: tenant.plan_status,
          whitelabel_type: tenant.whitelabel_type,
          paymentMethodType: tenant.paymentMethodType || null,
          branch_next_step: branchNextStep,
          branch_details: nextStepDetails,
          shopify: shopifyResult
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.onboardingStepD:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * Resume Onboarding: Return saved Step 1nd prefilled data so user returns to their exact step
   * GET /platform/onboarding/resume?session_token=... OR ?email=...
   */
  resumeOnboarding: async function (req, res) {
    try {
      const sessionToken = req.query.session_token;
      const email = req.query.email ? req.query.email.toLowerCase().trim() : null;
      const tenantId = req.query.tenant_id;

      if (!sessionToken && !email && !tenantId) {
        return res.status(400).json({ success: false, code: 400, message: 'Provide session_token, email, or tenant_id to resume onboarding.' });
      }

      const masterDb = await multiTenant.getMasterDb();
      let tenant = null;

      if (sessionToken && masterDb) {
        tenant = await masterDb.collection('tenants').findOne({ onboarding_session_token: sessionToken, isDeleted: { $ne: true } });
      } else if (email && masterDb) {
        tenant = await masterDb.collection('tenants').findOne({ admin_email: email, isDeleted: { $ne: true } });
      } else if (tenantId && masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          tenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId) });
        } catch (e) {
          tenant = await masterDb.collection('tenants').findOne({ id: tenantId });
        }
      }

      if (!tenant && typeof Tenants !== 'undefined') {
        if (sessionToken) tenant = await Tenants.findOne({ onboarding_session_token: sessionToken, isDeleted: false });
        else if (email) tenant = await Tenants.findOne({ admin_email: email, isDeleted: false });
        else if (tenantId) tenant = await Tenants.findOne({ id: tenantId });
      }

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'No onboarding session found with provided identifier.' });
      }

      const currentStep = tenant.onboarding_step || 'step_a';
      const progress = tenant.onboarding_progress || { step_a: false, step_b: false, step_c: false, step_d: false };

      // If tenant was an existing brand upgrade, prefill empty fields from their master user record
      let existingMasterUser = null;
      if (masterDb && tenant.admin_email) {
        existingMasterUser = await masterDb.collection('users').findOne({ email: tenant.admin_email, isDeleted: { $ne: true } });
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Onboarding session resumed successfully',
        data: {
          tenant_id: tenant.id || tenant._id,
          session_token: tenant.onboarding_session_token,
          current_step: currentStep,
          whitelabel_type: tenant.whitelabel_type || 'merchant',
          paymentMethodType: tenant.paymentMethodType || (existingMasterUser && existingMasterUser.paymentMethodType) || null,
          is_existing_brand_upgrade: !!existingMasterUser || !!tenant.master_user_id,
          progress: progress,
          saved_data: {
            first_name: tenant.first_name || (existingMasterUser ? existingMasterUser.firstName : ''),
            last_name: tenant.last_name || (existingMasterUser ? existingMasterUser.lastName : ''),
            admin_email: tenant.admin_email,
            phone: tenant.phone || (existingMasterUser ? (existingMasterUser.work_phone || existingMasterUser.mobileNo || '') : ''),
            job_title: tenant.job_title,
            legal_company_name: tenant.legal_company_name || (existingMasterUser ? (existingMasterUser.company_name || existingMasterUser.brand_name) : ''),
            trading_name: tenant.trading_name || (existingMasterUser ? (existingMasterUser.brand_name || existingMasterUser.company_name) : ''),
            company_registration_number: tenant.company_registration_number || (existingMasterUser ? existingMasterUser.company_registration_number : ''),
            vat_tax_id: tenant.vat_tax_id || (existingMasterUser ? existingMasterUser.taxId : ''),
            registered_address: tenant.registered_address || (existingMasterUser ? existingMasterUser.white_label_address : null),
            billing_email: tenant.billing_email || (existingMasterUser ? (existingMasterUser.billing_email || existingMasterUser.email) : tenant.admin_email),
            company_website: tenant.company_website || tenant.website || (existingMasterUser ? existingMasterUser.company_url : ''),
            website: tenant.website || tenant.company_website || (existingMasterUser ? (existingMasterUser.website || existingMasterUser.company_url) : ''),
            industry: tenant.industry || (existingMasterUser ? existingMasterUser.industry : ''),
            subdomain: (tenant.subdomain && !tenant.subdomain.startsWith('draft-')) ? tenant.subdomain : '',
            tracking_domain: tenant.tracking_domain,
            tracking_domain_status: tenant.tracking_domain_status,
            paymentMethodType: tenant.paymentMethodType || (existingMasterUser && existingMasterUser.paymentMethodType) || null,
            shopify_connected: Boolean(tenant.shopify_connected),
            shopify_shop_domain: tenant.shopify_shop_domain || null,
            shopify_status: tenant.shopify_status || 'not_connected'
          }
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.resumeOnboarding:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * DNS CNAME Verification Poller
   * POST /platform/domain/verify-cname
   */
  verifyTrackingDomainCname: async function (req, res) {
    try {
      const { tenant_id, subdomain } = req.body;

      if (!tenant_id && !subdomain) {
        return res.status(400).json({ success: false, code: 400, message: 'tenant_id or subdomain is required.' });
      }

      const masterDb = await multiTenant.getMasterDb();
      let tenant = null;

      if (tenant_id && masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          tenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenant_id) });
        } catch (e) {
          tenant = await masterDb.collection('tenants').findOne({ id: tenant_id });
        }
      } else if (subdomain && masterDb) {
        tenant = await masterDb.collection('tenants').findOne({ subdomain: subdomain.toLowerCase().trim() });
      }

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant not found.' });
      }

      const hostnameToVerify = tenant.tracking_domain || tenant.custom_domain;
      if (!hostnameToVerify) {
        return res.status(400).json({ success: false, code: 400, message: 'No tracking domain or custom domain configured for this tenant.' });
      }

      const expectedTarget = tenant.cname_target || `cname.${tenantHost.getPrimaryBaseDomain()}`;

      let resolvedRecords = [];
      let isVerified = false;

      try {
        resolvedRecords = await dns.resolveCname(hostnameToVerify);
        isVerified = resolvedRecords.some(r => r.toLowerCase().includes(expectedTarget.toLowerCase()));
      } catch (dnsErr) {
        // DNS lookup failed or CNAME not propagated yet
      }

      const newStatus = isVerified ? 'active' : 'verifying';

      const updateData = {
        tracking_domain_status: newStatus,
        cname_status: isVerified ? 'verified' : 'pending',
        dns_last_checked_at: new Date()
      };

      await updateTenantRecord(tenant, updateData, masterDb);

      return res.status(200).json({
        success: true,
        code: 200,
        message: isVerified ? 'Tracking domain CNAME verified successfully!' : 'DNS record not yet resolved or still propagating. Background check will continue.',
        data: {
          hostname: hostnameToVerify,
          expected_target: expectedTarget,
          resolved_records: resolvedRecords,
          verified: isVerified,
          status: newStatus
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelOnboardingController.verifyTrackingDomainCname:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  }
};

// Helper: Normalize optional paymentMethodType value from request body
function resolvePaymentMethodType(body, fallback = null) {
  const raw = body.paymentMethodType !== undefined ? body.paymentMethodType : body.payment_method_type;
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed || null;
}

// Helper: Find Tenant by ID or Session Token
async function getTenantByIdOrToken(tenantId, sessionToken, masterDb) {
  if (tenantId && masterDb) {
    const { ObjectId } = require('mongodb');
    try {
      return await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId) });
    } catch (e) {
      return await masterDb.collection('tenants').findOne({ id: tenantId });
    }
  } else if (sessionToken && masterDb) {
    return await masterDb.collection('tenants').findOne({ onboarding_session_token: sessionToken });
  }

  if (typeof Tenants !== 'undefined') {
    if (tenantId) return await Tenants.findOne({ id: tenantId });
    if (sessionToken) return await Tenants.findOne({ onboarding_session_token: sessionToken });
  }

  return null;
}

// Helper: Update Tenant Record in Master DB & Waterline
async function updateTenantRecord(tenant, updateData, masterDb) {
  const currentId = String(tenant.id || tenant._id);
  if (masterDb) {
    const { ObjectId } = require('mongodb');
    try {
      await masterDb.collection('tenants').updateOne({ _id: new ObjectId(currentId) }, { $set: updateData });
    } catch (e) {
      await masterDb.collection('tenants').updateOne({ id: currentId }, { $set: updateData });
    }
  }

  if (typeof Tenants !== 'undefined') {
    try {
      await Tenants.updateOne({ id: currentId }).set(updateData);
    } catch (e) {}
  }
}
