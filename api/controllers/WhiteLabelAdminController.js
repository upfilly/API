/**
 * api/controllers/WhiteLabelAdminController.js
 *
 * @description :: Super Admin Controller for the "White-Label" tab in the Main Admin Dashboard.
 *                 Provides complete management of:
 *                 1. Dashboard (KPIs, active tenants, revenue, statistics)
 *                 2. Tenants (Registry, provisioning, status toggle, custom domain)
 *                 3. Plans (White-label subscription tiers from SubscriptionPlans where category: 'white_label')
 *                 4. Subscriptions (Active tenant subscriptions from Subscriptions collection)
 *                 5. Transactions (Payment history from Transactions collection)
 */

const multiTenant = require('../utils/multiTenant');
const tenantProvision = require('../services/tenantProvision.service');
const tenantHost = require('../services/tenantHost.service');
const tenantProfileSync = require('../services/tenantProfileSync.service');
const ShopifyService = require('../services/ShopifyService');
const response = require('../services/Response');
const Emails = require('../Emails/index');

module.exports = {
  /**
   * 1. Dashboard: Overall KPIs and summary stats for White-Label operations
   * GET /admin/whitelabel/dashboard (also aliased at GET /admin/dashboard)
   */
  getDashboardStats: async function (req, res) {
    try {
      const masterDb = await multiTenant.getMasterDb();
      const { ObjectId } = require('mongodb');
      const recentLimit = Math.min(
        50,
        Math.max(1, parseInt(req.query.limit || req.query.recent_limit, 10) || 10)
      );

      // 1. Tenant metrics & latest registrations
      let totalTenants = 0;
      let activeTenants = 0;
      let suspendedTenants = 0;
      let pendingPaymentTenants = 0;
      let acceptedTenants = 0;
      let pendingApprovalTenants = 0;
      let rejectedTenants = 0;
      let recentTenants = [];

      if (masterDb) {
        const baseTenantFilter = { isDeleted: { $ne: true } };
        [
          totalTenants,
          activeTenants,
          suspendedTenants,
          pendingPaymentTenants,
          acceptedTenants,
          pendingApprovalTenants,
          rejectedTenants,
          recentTenants
        ] = await Promise.all([
          masterDb.collection('tenants').countDocuments(baseTenantFilter),
          masterDb.collection('tenants').countDocuments({ ...baseTenantFilter, status: 'active' }),
          masterDb.collection('tenants').countDocuments({ ...baseTenantFilter, status: 'suspended' }),
          masterDb.collection('tenants').countDocuments({ ...baseTenantFilter, plan_status: 'pending_payment' }),
          masterDb.collection('tenants').countDocuments({ ...baseTenantFilter, request_status: 'accepted' }),
          masterDb.collection('tenants').countDocuments({
            ...baseTenantFilter,
            $or: [{ request_status: 'pending' }, { request_status: { $exists: false } }, { request_status: null }]
          }),
          masterDb.collection('tenants').countDocuments({ ...baseTenantFilter, request_status: 'rejected' }),
          masterDb.collection('tenants')
            .find(baseTenantFilter)
            .sort({ createdAt: -1 })
            .limit(recentLimit)
            .toArray()
        ]);
      } else if (typeof Tenants !== 'undefined') {
        totalTenants = await Tenants.count({ isDeleted: false });
        activeTenants = await Tenants.count({ status: 'active', isDeleted: false });
        suspendedTenants = await Tenants.count({ status: 'suspended', isDeleted: false });
        pendingPaymentTenants = await Tenants.count({ plan_status: 'pending_payment', isDeleted: false });
        acceptedTenants = await Tenants.count({ request_status: 'accepted', isDeleted: false });
        pendingApprovalTenants = await Tenants.count({ request_status: 'pending', isDeleted: false });
        rejectedTenants = await Tenants.count({ request_status: 'rejected', isDeleted: false });
        recentTenants = await Tenants.find({ isDeleted: false }).sort('createdAt DESC').limit(recentLimit);
      }

      // 2. Plans, Subscriptions, and Revenue metrics (matching listWhiteLabelSubscriptions/Transactions)
      const { planMap, planIdCandidates } = await getWhiteLabelPlanLookup(masterDb, ObjectId);
      const whiteLabelPlansCount = planMap.size;

      const wlRecordOr = [];
      if (planIdCandidates.length > 0) {
        wlRecordOr.push({ subscription_plan_id: { $in: planIdCandidates } });
      }
      wlRecordOr.push({ tenant_id: { $exists: true, $ne: null } });

      let totalSubscriptionsCount = 0;
      let activeSubscriptionsCount = 0;
      let totalRevenue = 0;
      let recentTransactions = [];

      if (masterDb) {
        const wlBaseFilter = {
          $or: wlRecordOr,
          isDeleted: { $ne: true }
        };
        const successfulStatuses = ['successful', 'succeeded', 'paid', 'SUCCESSFUL', 'SUCCEEDED', 'PAID'];
        const wlSuccessfulTxnFilter = {
          $and: [
            wlBaseFilter,
            {
              $or: [
                { transaction_status: { $in: successfulStatuses } },
                { status: { $in: successfulStatuses } }
              ]
            }
          ]
        };

        const [
          subsCount,
          activeSubsCount,
          revenueAgg,
          rawRecentTxns
        ] = await Promise.all([
          masterDb.collection('subscriptions').countDocuments(wlBaseFilter),
          masterDb.collection('subscriptions').countDocuments({
            ...wlBaseFilter,
            status: { $in: ['active', 'trialing', 'ACTIVE', 'TRIALING'] }
          }),
          masterDb.collection('transactions').aggregate([
            { $match: wlSuccessfulTxnFilter },
            {
              $group: {
                _id: null,
                totalAmount: { $sum: { $toDouble: { $ifNull: ['$amount', 0] } } }
              }
            }
          ]).toArray(),
          masterDb.collection('transactions')
            .find(wlSuccessfulTxnFilter)
            .sort({ createdAt: -1 })
            .limit(5)
            .toArray()
        ]);

        totalSubscriptionsCount = subsCount;
        activeSubscriptionsCount = activeSubsCount;
        totalRevenue = revenueAgg.length > 0
          ? Math.round((Number(revenueAgg[0].totalAmount) || 0) * 100) / 100
          : 0;

        const { userMap, tenantMap } = await resolveUsersAndTenants(masterDb, rawRecentTxns, ObjectId);
        recentTransactions = rawRecentTxns.map(t => {
          const userObj = (t.user_id && typeof t.user_id === 'object' && t.user_id.email)
            ? t.user_id
            : (t.user_id ? userMap.get(String(t.user_id)) : null);
          const tenantObj = t.tenant_id ? tenantMap.get(String(t.tenant_id)) : null;

          return {
            id: String(t.id || t._id),
            transaction_id: t.transaction_id || t.stripe_charge_id || t.stripe_checkout_session_id || null,
            amount: Number(t.amount) || 0,
            currency: (t.currency || 'USD').toUpperCase(),
            status: t.transaction_status || t.status || null,
            user_email: userObj ? userObj.email : (tenantObj ? tenantObj.admin_email : null),
            user_name: userObj
              ? (userObj.fullName || userObj.firstName || null)
              : (tenantObj ? (tenantObj.admin_name || tenantObj.business_name) : null),
            tenant_subdomain: tenantObj ? tenantObj.subdomain : null,
            createdAt: t.createdAt
          };
        });
      } else {
        const planIds = Array.from(planMap.keys());
        if (typeof Subscriptions !== 'undefined' && planIds.length > 0) {
          totalSubscriptionsCount = await Subscriptions.count({ subscription_plan_id: { in: planIds } });
          activeSubscriptionsCount = await Subscriptions.count({
            subscription_plan_id: { in: planIds },
            status: 'active'
          });
        }
        if (typeof Transactions !== 'undefined' && planIds.length > 0) {
          const allTransactions = await Transactions.find({
            subscription_plan_id: { in: planIds },
            transaction_status: 'successful'
          });
          totalRevenue = allTransactions.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
          const recentTxns = await Transactions.find({
            subscription_plan_id: { in: planIds },
            transaction_status: 'successful'
          })
            .populate('user_id')
            .sort('createdAt DESC')
            .limit(5);
          recentTransactions = recentTxns.map(t => ({
            id: String(t.id || t._id),
            transaction_id: t.transaction_id || t.stripe_charge_id,
            amount: Number(t.amount) || 0,
            currency: (t.currency || 'USD').toUpperCase(),
            status: t.transaction_status,
            user_email: t.user_id ? t.user_id.email : null,
            user_name: t.user_id ? (t.user_id.fullName || t.user_id.firstName) : null,
            createdAt: t.createdAt
          }));
        }
      }

      const baseDomain = tenantHost.getPrimaryBaseDomain();
      const formattedRecentTenants = recentTenants.map(t => {
        const portalUrl = tenantHost.buildPortalUrl(t, '').replace(/\/$/, '');
        return {
          id: String(t.id || t._id),
          business_name: t.business_name,
          admin_name: t.admin_name || `${t.first_name || ''} ${t.last_name || ''}`.trim() || null,
          admin_email: t.admin_email,
          subdomain: t.subdomain,
          domain: `${t.subdomain}.${baseDomain}`,
          portal_url: portalUrl,
          whitelabel_type: t.whitelabel_type || t.role || 'merchant',
          role: t.whitelabel_type || t.role || 'merchant',
          plan_status: t.plan_status || 'pending_payment',
          status: t.status || 'active',
          request_status: t.request_status || 'pending',
          onboarding_step: t.onboarding_step || 'step_a',
          paymentMethodType: t.paymentMethodType || null,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt
        };
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'White-Label dashboard statistics fetched successfully',
        data: {
          total_tenants: totalTenants,
          active_tenants: activeTenants,
          suspended_tenants: suspendedTenants,
          pending_payment_tenants: pendingPaymentTenants,
          accepted_tenants: acceptedTenants,
          pending_approval_tenants: pendingApprovalTenants,
          rejected_tenants: rejectedTenants,
          total_subscriptions: totalSubscriptionsCount,
          active_subscriptions: activeSubscriptionsCount,
          total_revenue: totalRevenue,
          currency: 'USD',
          latest_registrations: formattedRecentTenants,
          recent_registrations: formattedRecentTenants,
          tenants: {
            total: totalTenants,
            active: activeTenants,
            suspended: suspendedTenants,
            pending_payment: pendingPaymentTenants,
            accepted: acceptedTenants,
            pending_approval: pendingApprovalTenants,
            rejected: rejectedTenants,
            recent: formattedRecentTenants
          },
          subscriptions: {
            total: totalSubscriptionsCount,
            active_count: activeSubscriptionsCount,
            plans_count: whiteLabelPlansCount
          },
          revenue: {
            total_revenue: totalRevenue,
            currency: 'USD',
            recent_transactions: recentTransactions
          }
        }
      });
    } catch (err) {
      sails.log.error('WhiteLabelAdminController.getDashboardStats:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2. Tenants: List all white-label tenants with pagination, search, and status filter
   * GET /admin/whitelabel/tenants
   */
  listTenants: async function (req, res) {
    try {
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
      const skip = (page - 1) * limit;
      const search = (req.query.search || '').trim();
      const statusFilter = req.query.status;
      const planStatusFilter = req.query.plan_status;
      const requestStatusFilter = (req.query.request_status || '').toLowerCase().trim();

      const masterDb = await multiTenant.getMasterDb();

      let query = { isDeleted: { $ne: true } };

      if (statusFilter) {
        if(statusFilter === 'deactive'){
          query.status ='suspended'
        }else{
          query.status = statusFilter;
        }
      }
      if (planStatusFilter) {
        query.plan_status = planStatusFilter;
      }
      if (requestStatusFilter && requestStatusFilter !== 'all') {
        if (requestStatusFilter === 'pending') {
          query.request_status = { $in: ['pending', null] };
        } else {
          query.request_status = requestStatusFilter;
        }
      }
      if (search) {
        query.$or = [
          { business_name: { $regex: search, $options: 'i' } },
          { subdomain: { $regex: search, $options: 'i' } },
          { admin_email: { $regex: search, $options: 'i' } }
        ];
      }

      let total = 0;
      let tenants = [];

      if (masterDb) {
        total = await masterDb.collection('tenants').countDocuments(query);
        tenants = await masterDb.collection('tenants')
          .find(query)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .toArray();
      } else if (typeof Tenants !== 'undefined') {
        const waterlineQuery = { isDeleted: false };
        if (statusFilter) waterlineQuery.status = statusFilter;
        if (planStatusFilter) waterlineQuery.plan_status = planStatusFilter;
        total = await Tenants.count(waterlineQuery);
        tenants = await Tenants.find(waterlineQuery).skip(skip).limit(limit).sort('createdAt DESC');
      }

      const formatted = tenants.map(t => {
        const fn = t.first_name || t.firstName || '';
        const ln = t.last_name || t.lastName || '';
        const ph = t.phone || t.mobileNo || '';
        const roleType = t.whitelabel_type || t.role || 'merchant';
        return {
          id: t.id || t._id,
          business_name: t.business_name,
          subdomain: t.subdomain,
          portal_url: `https://${t.subdomain}.${tenantHost.getPrimaryBaseDomain()}`,
          custom_domain: t.custom_domain || null,
          cname_status: t.cname_status || 'pending',
          admin_email: t.admin_email || t.email,
          email: t.admin_email || t.email,
          admin_name: t.admin_name || t.fullName || `${fn} ${ln}`.trim(),
          fullName: t.admin_name || t.fullName || `${fn} ${ln}`.trim(),
          first_name: fn,
          firstName: fn,
          last_name: ln,
          lastName: ln,
          phone: ph,
          mobileNo: ph,
          whitelabel_type: roleType,
          role: roleType,
          paymentMethodType: t.paymentMethodType || null,
          dedicated_database: t.db_name,
          plan_status: t.plan_status,
          status: t.status,
          request_status: t.request_status || 'pending',
          reason: t.reason || null,
          profile_completed: !!t.profile_completed,
          image: t.image || (t.branding && t.branding.logo_url) || '',
          createdAt: t.createdAt,
          updatedAt: t.updatedAt
        };
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Tenants fetched successfully',
        data:formatted,
        total:total
      });
    } catch (err) {
      sails.log.error('WhiteLabelAdminController.listTenants:', err);
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2b. Tenant Details: Get specific tenant info + live counts from their dedicated database
   * GET /admin/whitelabel/tenant/:id
   */
  getTenantDetails: async function (req, res) {
    try {
      const tenantId = req.params.id;
      const masterDb = await multiTenant.getMasterDb();

      let tenant = null;
      if (masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          tenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId) });
        } catch (e) {
          tenant = await masterDb.collection('tenants').findOne({ id: tenantId });
        }
      }

      if (!tenant && typeof Tenants !== 'undefined') {
        tenant = await Tenants.findOne({ id: tenantId });
      }

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant not found' });
      }

      // Query tenant's dedicated database for operational stats and admin user details
      let operationalStats = {
        brands_count: 0,
        affiliates_count: 0,
        campaigns_count: 0
      };
      let tenantAdminUser = null;

      if (tenant.db_name) {
        try {
          const tenantDb = await multiTenant.ensureTenantConnection(tenant.db_name, tenant.db_connection_uri);
          if (tenantDb) {
            operationalStats.brands_count = await tenantDb.collection('users').countDocuments({ role: 'brand', isDeleted: { $ne: true } });
            operationalStats.affiliates_count = await tenantDb.collection('users').countDocuments({ role: 'affiliate', isDeleted: { $ne: true },request_status: { $ne: "rejected" },status:"active" });
            operationalStats.campaigns_count = await tenantDb.collection('campaign').countDocuments({ isDeleted: { $ne: true } });
            tenantAdminUser = await tenantProfileSync.findTenantOwnerInDb(tenantDb, tenant);
          }
        } catch (dbErr) {
          sails.log.warn(`Could not connect to tenant DB '${tenant.db_name}' for operational stats:`, dbErr.message);
        }
      }

      const tenantIdStr = String(tenant.id || tenant._id);
      const portalUrl = `https://${tenant.subdomain}.${tenantHost.getPrimaryBaseDomain()}`;

      const fName = tenant.first_name || tenant.firstName || (tenantAdminUser && tenantAdminUser.firstName) || '';
      const lName = tenant.last_name || tenant.lastName || (tenantAdminUser && tenantAdminUser.lastName) || '';
      const admName = tenant.admin_name || tenant.fullName || (tenantAdminUser && tenantAdminUser.fullName) || `${fName} ${lName}`.trim();
      const admEmail = tenant.admin_email || tenant.email || (tenantAdminUser && tenantAdminUser.email) || '';
      const admPhone = tenant.phone || tenant.mobileNo || (tenantAdminUser && (tenantAdminUser.phone || tenantAdminUser.mobileNo)) || '';

      const fullTenantObj = {
        ...tenant,
        id: tenantIdStr,
        portal_url: portalUrl,
        dedicated_database: tenant.db_name,
        // Canonical & Alias Fields
        first_name: fName,
        firstName: fName,
        last_name: lName,
        lastName: lName,
        admin_name: admName,
        fullName: admName,
        admin_email: admEmail,
        email: admEmail,
        phone: admPhone,
        mobileNo: admPhone,
        role: tenant.whitelabel_type || tenant.role || 'merchant',
        whitelabel_type: tenant.whitelabel_type || tenant.role || 'merchant',
        paymentMethodType: tenant.paymentMethodType || (tenantAdminUser && tenantAdminUser.paymentMethodType) || null,
        request_status: (tenantAdminUser && tenantAdminUser.request_status) || tenant.request_status || 'pending',
        reason: (tenantAdminUser && tenantAdminUser.reason) || tenant.reason || null,
        profile_completed: !!tenant.profile_completed,
        gender: tenant.gender || (tenantAdminUser && tenantAdminUser.gender) || '',
        userName: tenant.userName || tenant.subdomain || '',
        image: tenant.image || (tenantAdminUser && tenantAdminUser.image) || (tenant.branding && tenant.branding.logo_url) || '',
        description: tenant.description || (tenantAdminUser && tenantAdminUser.description) || '',
        tags: tenant.tags || (tenantAdminUser && tenantAdminUser.tags) || [],
        address: tenant.address || (tenantAdminUser && tenantAdminUser.address) || '',
        city: tenant.city || (tenantAdminUser && tenantAdminUser.city) || '',
        country: tenant.country || (tenantAdminUser && tenantAdminUser.country) || '',
        dialCode: tenant.dialCode || (tenantAdminUser && tenantAdminUser.dialCode) || '+1',
        pincode: tenant.pincode || (tenantAdminUser && tenantAdminUser.pincode) || '',
        website: tenant.company_website || tenant.website || (tenantAdminUser && tenantAdminUser.website) || '',
        social_media_platforms: tenant.social_media_platforms || (tenantAdminUser && tenantAdminUser.social_media_platforms) || [],
        timezone: tenant.timezone || (tenantAdminUser && tenantAdminUser.timezone) || '',
        currencies: tenant.currencies || (tenantAdminUser && tenantAdminUser.currencies) || [],
        logo1: tenant.logo1 || (tenantAdminUser && tenantAdminUser.logo1) || '',
        affiliateSignupText: tenant.affiliateSignupText || (tenantAdminUser && tenantAdminUser.affiliateSignupText) || '',
        payout_amount: tenant.payout_amount !== undefined ? tenant.payout_amount : (tenantAdminUser && tenantAdminUser.payout_amount) || '',
        propertyType: tenant.propertyType || (tenantAdminUser && tenantAdminUser.propertyType) || [],
        affiliate_website: tenant.affiliate_website || (tenantAdminUser && tenantAdminUser.affiliate_website) || [],
        sub_category_id: tenant.sub_category_id || (tenantAdminUser && tenantAdminUser.sub_category_id) || [],
        sub_child_category_id: tenant.sub_child_category_id || (tenantAdminUser && tenantAdminUser.sub_child_category_id) || []
      };

      return res.status(200).json({
        success: true,
        code: 200,
        data: {
          tenant: fullTenantObj,
          ...fullTenantObj,
          operational_stats: operationalStats
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2b-2. Update Complete Tenant Profile (Business, Identity, Domains & Branding Information)
   * PUT /admin/whitelabel/tenant/:id
   */
  updateTenant: async function (req, res) {
    try {
      const tenantId = req.params.id;
      const masterDb = await multiTenant.getMasterDb();

      let tenant = null;
      const { ObjectId } = require('mongodb');
      if (masterDb) {
        try {
          tenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId) });
        } catch (e) {
          tenant = await masterDb.collection('tenants').findOne({ id: tenantId });
        }
      }
      if (!tenant && typeof Tenants !== 'undefined') {
        tenant = await Tenants.findOne({ id: tenantId });
      }

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant not found' });
      }

      const updatePayload = { updatedAt: new Date() };

      // 1. Name Mapping (supports snake_case and camelCase)
      const firstName = req.body.first_name !== undefined ? req.body.first_name : req.body.firstName;
      if (firstName !== undefined) {
        updatePayload.first_name = firstName;
        updatePayload.firstName = firstName;
      }
      const lastName = req.body.last_name !== undefined ? req.body.last_name : req.body.lastName;
      if (lastName !== undefined) {
        updatePayload.last_name = lastName;
        updatePayload.lastName = lastName;
      }

      const fName = updatePayload.first_name !== undefined ? updatePayload.first_name : (tenant.first_name || tenant.firstName || '');
      const lName = updatePayload.last_name !== undefined ? updatePayload.last_name : (tenant.last_name || tenant.lastName || '');
      const computedAdminName = `${fName} ${lName}`.trim();
      const adminName = req.body.admin_name || req.body.fullName || (computedAdminName ? computedAdminName : tenant.admin_name);
      if (adminName) {
        updatePayload.admin_name = adminName;
        updatePayload.fullName = adminName;
      }

      // 2. Email Mapping
      const email = req.body.admin_email || req.body.email;
      if (email !== undefined) {
        const cleanEmail = String(email).toLowerCase().trim();
        updatePayload.admin_email = cleanEmail;
        updatePayload.email = cleanEmail;
      }

      // 3. Phone Mapping (keep mobileNo clean if phone has redundant prefix)
      if (req.body.mobileNo !== undefined) {
        updatePayload.mobileNo = req.body.mobileNo;
      }
      if (req.body.phone !== undefined) {
        updatePayload.phone = req.body.phone;
        if (updatePayload.mobileNo === undefined) {
          updatePayload.mobileNo = req.body.phone;
        }
      } else if (updatePayload.mobileNo !== undefined) {
        updatePayload.phone = updatePayload.mobileNo;
      }
      if (req.body.dialCode !== undefined) updatePayload.dialCode = req.body.dialCode;

      // 4. Role / Whitelabel Type Mapping
      const roleOrType = (req.body.role || req.body.whitelabel_type || '').toLowerCase().trim();
      if (roleOrType && ['merchant', 'network'].includes(roleOrType)) {
        updatePayload.whitelabel_type = roleOrType;
        updatePayload.role = roleOrType;
      }

      // 5. Business / Company Information
      if (req.body.business_name !== undefined) updatePayload.business_name = req.body.business_name;
      if (req.body.legal_company_name !== undefined) updatePayload.legal_company_name = req.body.legal_company_name;
      if (req.body.trading_name !== undefined) updatePayload.trading_name = req.body.trading_name;
      if (req.body.company_registration_number !== undefined) updatePayload.company_registration_number = req.body.company_registration_number;
      if (req.body.vat_tax_id !== undefined) updatePayload.vat_tax_id = req.body.vat_tax_id;
      if (req.body.registered_address !== undefined) updatePayload.registered_address = req.body.registered_address;
      if (req.body.billing_email !== undefined) updatePayload.billing_email = req.body.billing_email;
      const hasCompanyWebsite = req.body.company_website !== undefined;
      const hasWebsite = req.body.website !== undefined;
      if (hasCompanyWebsite || hasWebsite) {
        const compWebStr = hasCompanyWebsite && req.body.company_website ? String(req.body.company_website).trim() : '';
        const webStr = hasWebsite && req.body.website ? String(req.body.website).trim() : '';
        const resolvedWebsite = webStr || compWebStr || '';
        updatePayload.company_website = resolvedWebsite;
        updatePayload.website = resolvedWebsite;
      }
      if (req.body.industry !== undefined) updatePayload.industry = req.body.industry;
      if (req.body.job_title !== undefined) updatePayload.job_title = req.body.job_title;
      if (req.body.statement_descriptor !== undefined) updatePayload.statement_descriptor = req.body.statement_descriptor;

      // 6. User Profile / Social / Form Fields
      const profileFields = [
        'gender', 'userName', 'image', 'logo1', 'description', 'tags', 'address', 'city', 'country',
        'pincode', 'category_id', 'sub_category_id', 'sub_child_category_id', 'social_media_platforms',
        'instagram_username', 'instagram_profile_link', 'youtube_username', 'youtube_profile_link',
        'twitter_username', 'twitter_profile_link', 'linkedin_username', 'linkedin_profile_link',
        'timezone', 'currencies', 'defaultCurrency', 'affiliateSignupText', 'payout_amount',
        'propertyType', 'affiliate_website'
      ];
      for (const pf of profileFields) {
        if (req.body[pf] !== undefined) {
          updatePayload[pf] = req.body[pf];
        }
      }

      // 7. Status, Plan Status & Request Approval Status
      if (req.body.status !== undefined) updatePayload.status = req.body.status;
      if (req.body.plan_status !== undefined) updatePayload.plan_status = req.body.plan_status;
      if (req.body.branding !== undefined) updatePayload.branding = req.body.branding;
      if (req.body.request_status !== undefined) {
        const normReq = normalizeRequestStatus(req.body.request_status);
        if (normReq) updatePayload.request_status = normReq;
      }
      if (req.body.reason !== undefined) {
        updatePayload.reason = req.body.reason ? String(req.body.reason).trim() : null;
      }
      const incomingPaymentMethodType = req.body.paymentMethodType !== undefined ? req.body.paymentMethodType : req.body.payment_method_type;
      if (incomingPaymentMethodType !== undefined) {
        updatePayload.paymentMethodType = incomingPaymentMethodType !== null
          ? (String(incomingPaymentMethodType).trim() || null)
          : null;
      }

      // 8. Custom Domain
      if (req.body.custom_domain !== undefined) {
        if (req.body.custom_domain) {
          const cleanCustomDomain = req.body.custom_domain.toLowerCase().trim().replace(/^https?:\/\//, '');
          updatePayload.custom_domain = cleanCustomDomain;
          updatePayload.cname_status = 'pending';
        } else {
          updatePayload.custom_domain = null;
          updatePayload.cname_status = 'pending';
        }
      }

      // 9. Tracking Domain
      if (req.body.tracking_domain !== undefined) {
        if (req.body.tracking_domain) {
          const cleanTrackingDomain = req.body.tracking_domain.toLowerCase().trim().replace(/^https?:\/\//, '');
          updatePayload.tracking_domain = cleanTrackingDomain;
          updatePayload.tracking_domain_status = 'pending_dns';
          updatePayload.dns_last_checked_at = new Date();
        } else {
          updatePayload.tracking_domain = null;
          updatePayload.tracking_domain_status = 'not_started';
        }
      }

      // 10. Subdomain validation
      if (req.body.subdomain && req.body.subdomain !== tenant.subdomain) {
        const cleanSlug = req.body.subdomain.toLowerCase().trim();
        const slugRegex = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
        if (!slugRegex.test(cleanSlug)) {
          return res.status(400).json({
            success: false,
            code: 400,
            message: 'Subdomain must be 3-30 alphanumeric characters and cannot start or end with a hyphen.'
          });
        }
        if (tenantHost.isReservedSubdomain(cleanSlug)) {
          return res.status(400).json({
            success: false,
            code: 400,
            message: `The subdomain '${cleanSlug}' is reserved and cannot be registered.`
          });
        }
        if (masterDb) {
          const existingSub = await masterDb.collection('tenants').findOne({
            subdomain: cleanSlug,
            _id: { $ne: tenant._id || new ObjectId(tenantId) },
            isDeleted: { $ne: true }
          });
          if (existingSub) {
            return res.status(409).json({
              success: false,
              code: 409,
              message: `The subdomain '${cleanSlug}' is already claimed by another organization.`
            });
          }
        }
        updatePayload.subdomain = cleanSlug;
      }

      // 11. Save to Master DB Tenants collection
      if (masterDb) {
        try {
          await masterDb.collection('tenants').updateOne({ _id: new ObjectId(tenantId) }, { $set: updatePayload });
        } catch (e) {
          await masterDb.collection('tenants').updateOne({ id: tenantId }, { $set: updatePayload });
        }
      }

      if (typeof Tenants !== 'undefined') {
        try {
          await Tenants.updateOne({ id: tenantId }).set({ ...updatePayload });
        } catch (e) {}
      }

      // 12 & 13. Synchronize Admin User in Dedicated Tenant DB and Master Users collection
      let tenantDb = null;
      if (tenant.db_name) {
        try {
          tenantDb = await multiTenant.ensureTenantConnection(tenant.db_name, tenant.db_connection_uri);
        } catch (dbSyncErr) {
          sails.log.warn('Could not connect to tenant DB for sync:', dbSyncErr.message);
        }
      }
      try {
        await tenantProfileSync.syncTenantToOwnerRecords({
          tenant,
          updatePayload,
          previousEmail: tenant.admin_email,
          masterDb,
          tenantDb
        });
      } catch (syncErr) {
        sails.log.warn('Could not sync tenant profile to owner records:', syncErr.message);
      }

      // Fetch refreshed tenant
      let updatedTenant = null;
      if (masterDb) {
        try {
          updatedTenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId) });
        } catch (e) {
          updatedTenant = await masterDb.collection('tenants').findOne({ id: tenantId });
        }
      }

      const responseTenant = {
        ...(updatedTenant || tenant),
        ...updatePayload,
        id: tenantId,
        portal_url: `https://${(updatedTenant || tenant).subdomain}.${tenantHost.getPrimaryBaseDomain()}`
      };

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Tenant details successfully updated',
        data: {
          tenant: responseTenant,
          ...responseTenant
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2c. Update Tenant Status (Suspend / Activate / Cancel Plan, plus optional request_status approval)
   * PUT /admin/whitelabel/tenant/:id/status
   */
  updateTenantStatus: async function (req, res) {
    try {
      const tenantId = req.params.id;
      const { status, plan_status, request_status, reason } = req.body;

      if (!status && !plan_status && !request_status) {
        return res.status(400).json({
          success: false,
          code: 400,
          message: 'Provide at least status, plan_status, or request_status to update.'
        });
      }

      const masterDb = await multiTenant.getMasterDb();
      const result = await applyTenantStatusAndApproval({
        tenantId,
        status,
        planStatus: plan_status,
        requestStatus: request_status,
        reason,
        masterDb
      });

      if (result.error) {
        return res.status(result.code || 400).json({
          success: false,
          code: result.code || 400,
          message: result.error
        });
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: result.request_status
          ? `Tenant request ${result.request_status} successfully`
          : 'Tenant status successfully updated',
        data: result
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2c-1. Super Admin Approve or Reject White-Label Tenant Account
   * PUT /admin/whitelabel/tenant/:id/approval (alias: PUT /admin/whitelabel/tenant/:id/request-status)
   * Body: { request_status: "accepted" | "rejected" | "pending", reason?: "..." } (also accepts `status`)
   */
  updateTenantApproval: async function (req, res) {
    try {
      const tenantId = req.params.id;
      const rawApproval = req.body.request_status !== undefined ? req.body.request_status : req.body.status;
      const reason = req.body.reason;

      const normalizedStatus = normalizeRequestStatus(rawApproval);
      if (!normalizedStatus) {
        return res.status(400).json({
          success: false,
          code: 400,
          message: "request_status must be 'accepted', 'rejected', or 'pending'."
        });
      }

      const masterDb = await multiTenant.getMasterDb();
      const result = await applyTenantStatusAndApproval({
        tenantId,
        requestStatus: normalizedStatus,
        reason,
        masterDb
      });

      if (result.error) {
        return res.status(result.code || 400).json({
          success: false,
          code: result.code || 400,
          message: result.error
        });
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: `White-label account ${normalizedStatus} successfully`,
        data: result
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2c-2. Soft Delete Tenant (Marks isDeleted: true, status: 'deleted', deletedAt)
   * DELETE /admin/whitelabel/tenant/:id
   */
  softDeleteTenant: async function (req, res) {
    try {
      const tenantId = req.params.id;
      const masterDb = await multiTenant.getMasterDb();

      let tenant = null;
      const { ObjectId } = require('mongodb');
      if (masterDb) {
        try {
          tenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId), isDeleted: { $ne: true } });
        } catch (e) {
          tenant = await masterDb.collection('tenants').findOne({ id: tenantId, isDeleted: { $ne: true } });
        }
      }
      if (!tenant && typeof Tenants !== 'undefined') {
        tenant = await Tenants.findOne({ id: tenantId, isDeleted: false });
      }

      if (!tenant) {
        return res.status(404).json({ success: false, code: 404, message: 'Tenant not found or already deleted' });
      }

      const updatePayload = {
        isDeleted: true,
        status: 'deleted',
        deletedAt: new Date(),
        updatedAt: new Date()
      };

      if (masterDb) {
        try {
          await masterDb.collection('tenants').updateOne({ _id: new ObjectId(tenantId) }, { $set: updatePayload });
        } catch (e) {
          await masterDb.collection('tenants').updateOne({ id: tenantId }, { $set: updatePayload });
        }
      }

      if (typeof Tenants !== 'undefined') {
        try {
          await Tenants.updateOne({ id: tenantId }).set({ ...updatePayload });
        } catch (e) {}
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Tenant soft deleted successfully',
        data: {
          tenant_id: tenantId,
          business_name: tenant.business_name,
          subdomain: tenant.subdomain,
          isDeleted: true,
          status: 'deleted',
          deletedAt: updatePayload.deletedAt
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 2d. Super Admin Manual Provisioning: Provision dedicated database for a tenant on demand
   * POST /admin/whitelabel/tenant/provision
   */
  provisionTenant: async function (req, res) {
    try {
      const { tenant_id, subdomain, password, paymentMethodType, payment_method_type } = req.body;

      let tenant = null;
      const masterDb = await multiTenant.getMasterDb();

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
        return res.status(404).json({ success: false, code: 404, message: 'Tenant record not found in master catalog' });
      }

      const provisionResult = await tenantProvision.provisionTenantDatabase(tenant, {
        password: password || null,
        hashedPassword: !password ? (tenant.draft_password || null) : null,
        syncPassword: !!password,
        paymentMethodType: paymentMethodType !== undefined ? paymentMethodType : payment_method_type
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: `Dedicated database '${provisionResult.dbName}' successfully provisioned.`,
        data: {
          tenant_id: tenant.id || tenant._id,
          subdomain: tenant.subdomain,
          dedicated_database: provisionResult.dbName
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 3. Plans: List existing white-label plans (from SubscriptionPlans where category: 'white_label')
   * GET /admin/whitelabel/plans
   */
  listWhiteLabelPlans: async function (req, res) {
    try {
      const masterDb = await multiTenant.getMasterDb();
      const search = (req.query.search || req.query.q || req.query.keyword || '').toLowerCase().trim();
      const rawStatus = (req.query.status || req.query.account_status || '').toLowerCase().trim();
      const statusFilter = rawStatus === 'all' ? '' : rawStatus;
      const rawPlanType = (req.query.plan_type || '').toLowerCase().trim();
      const planTypeFilter = rawPlanType === 'all' ? '' : rawPlanType;
      const rawWlType = (req.query.whitelabelType || req.query.whitelabel_type || '').toLowerCase().trim();
      const wlTypeFilter = rawWlType === 'all' ? '' : rawWlType;
      const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy.trim() : '';

      let plans = [];

      if (masterDb) {
        plans = await masterDb.collection('subscriptionplans')
          .find({ category: 'white_label', isDeleted: { $ne: true } })
          .sort({ createdAt: -1 })
          .toArray();
      } else if (typeof SubscriptionPlans !== 'undefined') {
        plans = await SubscriptionPlans.find({
          category: 'white_label',
          isDeleted: false
        }).sort('createdAt DESC');
      }

      if (statusFilter) {
        plans = plans.filter(plan => {
          const st = (plan.status || '').toLowerCase().trim();
          if (statusFilter === 'inactive' || statusFilter === 'deactive') {
            return st === 'inactive' || st === 'deactive';
          }
          return st === statusFilter;
        });
      }

      if (planTypeFilter) {
        plans = plans.filter(plan => (plan.plan_type || '').toLowerCase().trim() === planTypeFilter);
      }

      if (wlTypeFilter) {
        plans = plans.filter(plan => {
          const wt = (plan.whitelabelType || plan.whitelabel_type || 'merchant').toLowerCase().trim();
          return wt === wlTypeFilter;
        });
      }

      let enrichedPlans = await Promise.all(
        plans.map(plan => enrichWhiteLabelPlan(plan, masterDb, { includeCatalog: false, includeStats: false }))
      );

      if (search) {
        enrichedPlans = enrichedPlans.filter(plan => {
          const featureNames = Array.isArray(plan.features)
            ? plan.features.map(f => (f && f.name) ? f.name : (typeof f === 'string' ? f : '')).filter(Boolean)
            : [];
          const haystack = [
            plan.id,
            plan.name,
            plan.status,
            plan.plan_type,
            plan.payment_type,
            plan.whitelabelType || plan.whitelabel_type,
            plan.currency,
            plan.interval,
            plan.amount !== undefined && plan.amount !== null ? String(plan.amount) : null,
            ...featureNames
          ].filter(val => val !== null && val !== undefined && val !== '').join(' ').toLowerCase();
          return haystack.includes(search);
        });
      }

      if (sortBy) {
        const [fieldRaw, orderRaw] = sortBy.split(/\s+/);
        const field = fieldRaw || 'createdAt';
        const dir = (orderRaw || 'desc').toLowerCase() === 'asc' ? 1 : -1;
        enrichedPlans.sort((a, b) => {
          const av = a[field];
          const bv = b[field];
          if (av === bv) return 0;
          if (av === undefined || av === null) return 1;
          if (bv === undefined || bv === null) return -1;
          if (av instanceof Date && bv instanceof Date) return (av.getTime() - bv.getTime()) * dir;
          if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
          return String(av).localeCompare(String(bv)) * dir;
        });
      }

      const total = enrichedPlans.length;
      const hasPagination = req.query.page !== undefined || req.query.limit !== undefined || req.query.count !== undefined;
      let resultData = enrichedPlans;
      let page = 1;
      let limit = total;
      if (hasPagination) {
        page = Math.max(1, parseInt(req.query.page, 10) || 1);
        limit = Math.max(1, parseInt(req.query.limit || req.query.count, 10) || 10);
        const start = (page - 1) * limit;
        resultData = enrichedPlans.slice(start, start + limit);
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'White-Label subscription plans fetched successfully',
        total,
        ...(hasPagination ? { page, limit } : {}),
        data: resultData
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 3a. Plan Details: Get complete white-label plan information including populated features, discount, creator & usage stats
   * GET /admin/whitelabel/plans/:id (also aliased at GET /admin/whitelabel/plan/:id)
   */
  getWhiteLabelPlanDetails: async function (req, res) {
    try {
      const planId = req.params.id || req.query.id;
      if (!planId) {
        return res.status(400).json({
          success: false,
          code: 400,
          message: 'Plan id is required'
        });
      }

      const masterDb = await multiTenant.getMasterDb();
      let plan = null;

      if (masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          plan = await masterDb.collection('subscriptionplans').findOne({
            _id: new ObjectId(planId),
            isDeleted: { $ne: true }
          });
        } catch (e) {
          plan = await masterDb.collection('subscriptionplans').findOne({
            id: planId,
            isDeleted: { $ne: true }
          });
        }
      }

      if (!plan && typeof SubscriptionPlans !== 'undefined') {
        plan = await SubscriptionPlans.findOne({ id: planId, isDeleted: false });
      }

      if (!plan) {
        return res.status(404).json({
          success: false,
          code: 404,
          message: 'White-Label plan not found'
        });
      }

      const enriched = await enrichWhiteLabelPlan(plan, masterDb, {
        includeCatalog: true,
        includeStats: true
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'White-Label plan details fetched successfully',
        data: enriched
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 3b. Create new White-Label plan in SubscriptionPlans
   * POST /admin/whitelabel/plans
   */
  createWhiteLabelPlan: async function (req, res) {
    try {
      const {
        name,
        amount,
        plan_type,
        payment_type,
        interval,
        interval_count,
        trial_period_days,
        whitelabelType,
        features,
        currency
      } = req.body;

      if (!name || amount === undefined) {
        return res.status(400).json({
          success: false,
          code: 400,
          message: 'name and amount are required'
        });
      }

      const planDoc = {
        name: name.trim(),
        amount: Number(amount) || 0,
        plan_type: plan_type || 'paid',
        payment_type: payment_type || 'recurring',
        category: 'white_label',
        whitelabelType: whitelabelType || 'network',
        interval: interval || 'month',
        interval_count: interval_count || 1,
        trial_period_days: trial_period_days || 0,
        features: features || [],
        currency: currency || 'USD',
        status: 'active',
        isDeleted: false,
        addedBy: req.user ? req.user.id : null
      };

      const newPlan = await SubscriptionPlans.create(planDoc).fetch();

      return res.status(201).json({
        success: true,
        code: 201,
        message: 'White-Label plan created successfully',
        data: newPlan
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 3c. Update White-Label plan
   * PUT /admin/whitelabel/plans/:id
   */
  updateWhiteLabelPlan: async function (req, res) {
    try {
      const planId = req.params.id;
      const updateData = { ...req.body, updatedAt: new Date() };
      delete updateData.id;
      delete updateData._id;

      const updated = await SubscriptionPlans.updateOne({ id: planId }).set(updateData);
      if (!updated) {
        return res.status(404).json({ success: false, code: 404, message: 'Plan not found' });
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'White-Label plan updated successfully',
        data: updated
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 4. Subscriptions: List all white-label subscriptions
   * GET /admin/whitelabel/subscriptions
   */
  listWhiteLabelSubscriptions: async function (req, res) {
    try {
      const masterDb = await multiTenant.getMasterDb();
      const { ObjectId } = require('mongodb');

      const { planMap, planIdCandidates } = await getWhiteLabelPlanLookup(masterDb, ObjectId);

      if (planIdCandidates.length === 0) {
        return res.status(200).json({
          success: true,
          code: 200,
          message: 'White-Label subscriptions fetched successfully',
          data: [],
          total: 0
        });
      }

      let rawSubs = [];
      if (masterDb) {
        rawSubs = await masterDb.collection('subscriptions')
          .find({
            $or: [
              { subscription_plan_id: { $in: planIdCandidates } },
              { tenant_id: { $exists: true, $ne: null } }
            ],
            isDeleted: { $ne: true }
          })
          .sort({ createdAt: -1 })
          .toArray();
      } else {
        const planIds = Array.from(planMap.keys());
        rawSubs = await Subscriptions.find({
          subscription_plan_id: { in: planIds }
        }).sort('createdAt DESC');
      }

      const { userMap, tenantMap } = await resolveUsersAndTenants(masterDb, rawSubs, ObjectId);

      const formatted = rawSubs.map(s => {
        const planDoc = s.subscription_plan_id ? planMap.get(String(s.subscription_plan_id)) : null;
        const userDoc = s.user_id ? userMap.get(String(s.user_id)) : null;
        const tenantDoc = s.tenant_id ? tenantMap.get(String(s.tenant_id)) : null;

        return {
          id: String(s.id || s._id),
          user: userDoc ? {
            id: String(userDoc.id || userDoc._id),
            name: userDoc.fullName || `${userDoc.firstName || ''} ${userDoc.lastName || ''}`.trim() || userDoc.firstName,
            email: userDoc.email,
            brand_name: userDoc.brand_name,
            sub_domain: userDoc.sub_domain
          } : (tenantDoc ? {
            id: String(tenantDoc.id || tenantDoc._id),
            name: tenantDoc.admin_name || `${tenantDoc.first_name || ''} ${tenantDoc.last_name || ''}`.trim(),
            email: tenantDoc.admin_email,
            brand_name: tenantDoc.business_name,
            sub_domain: tenantDoc.subdomain
          } : null),
          tenant: tenantDoc ? {
            id: String(tenantDoc.id || tenantDoc._id),
            business_name: tenantDoc.business_name,
            subdomain: tenantDoc.subdomain,
            admin_email: tenantDoc.admin_email
          } : null,
          plan: planDoc ? {
            id: String(planDoc.id || planDoc._id),
            name: planDoc.name,
            amount: planDoc.amount,
            interval: planDoc.interval
          } : null,
          status: s.status,
          valid_upto: s.valid_upto || null,
          stripe_subscription_id: s.stripe_subscription_id || null,
          createdAt: s.createdAt
        };
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'White-Label subscriptions fetched successfully',
        data: formatted,
        total: formatted.length
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 5. Transactions: List all payment transactions for white-label subscriptions
   * GET /admin/whitelabel/transactions
   */
  listWhiteLabelTransactions: async function (req, res) {
    try {
      const masterDb = await multiTenant.getMasterDb();
      const { ObjectId } = require('mongodb');
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.max(1, parseInt(req.query.limit || req.query.count, 10) || 10);
      const search = (req.query.search || req.query.q || req.query.keyword || '').toLowerCase().trim();
      const statusFilter = (req.query.status || '').toLowerCase().trim();
      const transactionStatusFilter = (req.query.transaction_status || '').toLowerCase().trim();
      const transactionTypeFilter = (req.query.transaction_type || '').toLowerCase().trim();

      const { planMap, planIdCandidates } = await getWhiteLabelPlanLookup(masterDb, ObjectId);

      let rawTxns = [];
      if (masterDb) {
        const orClauses = [];
        if (planIdCandidates.length > 0) {
          orClauses.push({ subscription_plan_id: { $in: planIdCandidates } });
        }
        orClauses.push({ tenant_id: { $exists: true, $ne: null } });

        rawTxns = await masterDb.collection('transactions')
          .find({
            $or: orClauses,
            isDeleted: { $ne: true }
          })
          .sort({ createdAt: -1 })
          .toArray();
      } else {
        const planIds = Array.from(planMap.keys());
        let query = {};
        if (planIds.length > 0) {
          query.subscription_plan_id = { in: planIds };
        }
        rawTxns = await Transactions.find(query)
          .populate('user_id')
          .populate('subscription_plan_id')
          .sort('createdAt DESC')
          .limit(200);
      }

      const { userMap, tenantMap } = await resolveUsersAndTenants(masterDb, rawTxns, ObjectId);

      let formatted = rawTxns.map(t => {
        const planObj = (t.subscription_plan_id && typeof t.subscription_plan_id === 'object' && t.subscription_plan_id.name)
          ? t.subscription_plan_id
          : (t.subscription_plan_id ? planMap.get(String(t.subscription_plan_id)) : null);
        const userObj = (t.user_id && typeof t.user_id === 'object' && t.user_id.email)
          ? t.user_id
          : (t.user_id ? userMap.get(String(t.user_id)) : null);
        const tenantObj = t.tenant_id ? tenantMap.get(String(t.tenant_id)) : null;

        const normalizedStatus = t.transaction_status || t.status || null;
        return {
          id: String(t.id || t._id),
          transaction_id: t.transaction_id || t.stripe_charge_id || t.stripe_checkout_session_id || null,
          amount: t.amount,
          currency: (t.currency || 'USD').toUpperCase(),
          status: normalizedStatus,
          transaction_status: normalizedStatus,
          transaction_type: t.transaction_type || 'buy_subscription',
          payment_gateway: t.payment_gateway || 'stripe',
          plan: planObj ? {
            id: String(planObj.id || planObj._id),
            name: planObj.name
          } : null,
          user: userObj ? {
            id: String(userObj.id || userObj._id),
            name: userObj.fullName || `${userObj.firstName || ''} ${userObj.lastName || ''}`.trim() || userObj.firstName,
            email: userObj.email,
            brand_name: userObj.brand_name
          } : (tenantObj ? {
            id: String(tenantObj.id || tenantObj._id),
            name: tenantObj.admin_name || `${tenantObj.first_name || ''} ${tenantObj.last_name || ''}`.trim(),
            email: tenantObj.admin_email,
            brand_name: tenantObj.business_name
          } : null),
          tenant: tenantObj ? {
            id: String(tenantObj.id || tenantObj._id),
            business_name: tenantObj.business_name,
            subdomain: tenantObj.subdomain,
            admin_email: tenantObj.admin_email
          } : null,
          createdAt: t.createdAt
        };
      });

      const knownPaymentStatuses = new Set([
        'successful', 'succeeded', 'paid', 'pending', 'failed', 'unpaid', 'refunded', 'cancelled', 'canceled'
      ]);
      const matchesPaymentStatus = (actual, expected) => {
        const st = (actual || '').toLowerCase();
        if (expected === 'successful' || expected === 'succeeded') {
          return st === 'successful' || st === 'succeeded';
        }
        if (expected === 'cancelled' || expected === 'canceled') {
          return st === 'cancelled' || st === 'canceled';
        }
        return st === expected;
      };

      if (transactionTypeFilter && transactionTypeFilter !== 'all') {
        formatted = formatted.filter(item =>
          (item.transaction_type || '').toLowerCase() === transactionTypeFilter
        );
      }

      if (transactionStatusFilter && transactionStatusFilter !== 'all') {
        formatted = formatted.filter(item =>
          matchesPaymentStatus(item.status, transactionStatusFilter)
        );
      }

      if (statusFilter && statusFilter !== 'all') {
        if (knownPaymentStatuses.has(statusFilter)) {
          formatted = formatted.filter(item => matchesPaymentStatus(item.status, statusFilter));
        } else {
          // Support UI dropdowns passing transaction_type (e.g. "buy_subscription") in `status`
          formatted = formatted.filter(item =>
            (item.transaction_type || '').toLowerCase() === statusFilter ||
            (item.status || '').toLowerCase() === statusFilter
          );
        }
      }

      if (search) {
        formatted = formatted.filter(item => {
          const haystack = [
            item.id,
            item.transaction_id,
            item.amount !== undefined && item.amount !== null ? String(item.amount) : null,
            item.currency,
            item.status,
            item.transaction_type,
            item.payment_gateway,
            item.plan && item.plan.name,
            item.user && item.user.name,
            item.user && item.user.email,
            item.user && item.user.brand_name,
            item.tenant && item.tenant.business_name,
            item.tenant && item.tenant.subdomain,
            item.tenant && item.tenant.admin_email
          ].filter(val => val !== null && val !== undefined && val !== '').join(' ').toLowerCase();
          return haystack.includes(search);
        });
      }

      const exportToXls = (req.query.export_to_xls || '').toLowerCase().trim();
      if (exportToXls === 'yes' || exportToXls === 'true') {
        if (formatted.length === 0) {
          return res.status(400).json({
            success: false,
            code: 400,
            message: 'No data found to export'
          });
        }

        const excel = require('exceljs');
        const workbook = new excel.Workbook();
        const worksheet = workbook.addWorksheet('Transactions');
        worksheet.columns = [
          { header: 'S.No', key: 'serial_number', width: 10 },
          { header: 'Client Name', key: 'client_name', width: 28 },
          { header: 'Email', key: 'email', width: 30 },
          { header: 'Subdomain', key: 'subdomain', width: 20 },
          { header: 'Subscription Plan', key: 'plan_name', width: 24 },
          { header: 'Transaction Type', key: 'transaction_type', width: 20 },
          { header: 'Amount', key: 'amount', width: 12 },
          { header: 'Currency', key: 'currency', width: 12 },
          { header: 'Transaction ID', key: 'transaction_id', width: 38 },
          { header: 'Transaction Status', key: 'transaction_status', width: 20 },
          { header: 'Created At', key: 'createdAt', width: 24 }
        ];

        formatted.forEach((item, index) => {
          worksheet.addRow({
            serial_number: index + 1,
            client_name: (item.user && item.user.name) || (item.tenant && item.tenant.business_name) || '',
            email: (item.user && item.user.email) || (item.tenant && item.tenant.admin_email) || '',
            subdomain: (item.tenant && item.tenant.subdomain) || '',
            plan_name: (item.plan && item.plan.name) || '',
            transaction_type: item.transaction_type || '',
            amount: item.amount !== undefined && item.amount !== null ? `$${item.amount}` : '',
            currency: item.currency || 'USD',
            transaction_id: item.transaction_id || '',
            transaction_status: item.transaction_status || item.status || '',
            createdAt: item.createdAt ? new Date(item.createdAt).toISOString() : ''
          });
        });

        const buffer = await workbook.xlsx.writeBuffer();
        res.setHeader(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
          'Content-Disposition',
          'attachment; filename=transactions.xlsx'
        );
        return res.status(200).end(buffer);
      }

      const total = formatted.length;
      const start = (page - 1) * limit;
      const paginated = formatted.slice(start, start + limit);

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'White-Label transactions fetched successfully',
        total,
        page,
        limit,
        data: paginated
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 6. Assisted Onboarding Call Sign-Off (for Network branch)
   * PUT /admin/whitelabel/tenant/:id/complete-call
   */
  completeAssistedCall: async function (req, res) {
    try {
      const tenantId = req.params.id;
      const { notes } = req.body;

      const masterDb = await multiTenant.getMasterDb();
      const updateData = {
        onboarding_call_booked: true,
        onboarding_completed: true,
        onboarding_call_completed_at: new Date(),
        onboarding_call_notes: notes || '',
        updatedAt: new Date()
      };

      if (masterDb) {
        const { ObjectId } = require('mongodb');
        try {
          await masterDb.collection('tenants').updateOne({ _id: new ObjectId(tenantId) }, { $set: updateData });
        } catch (e) {
          await masterDb.collection('tenants').updateOne({ id: tenantId }, { $set: updateData });
        }
      }

      if (typeof Tenants !== 'undefined') {
        try { await Tenants.updateOne({ id: tenantId }).set(updateData); } catch (e) {}
      }

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Assisted onboarding call marked as complete for tenant.',
        data: { tenant_id: tenantId, ...updateData }
      });
    } catch (err) {
      return res.status(500).json({ success: false, code: 500, message: err.message });
    }
  },

  /**
   * 7. Super Admin Shopify Monitoring: List tenant Shopify integrations
   * GET /admin/whitelabel/shopify/integrations | GET /api/admin/shopify/integrations
   */
  listShopifyIntegrations: async function (req, res) {
    try {
      const role = String((req.identity && req.identity.role) || '').toLowerCase().trim();
      if (!req.identity || req.tenant || !['admin', 'super_admin'].includes(role)) {
        return res.status(403).json({
          success: false,
          code: 403,
          error_code: 'SUPER_ADMIN_FORBIDDEN',
          message: 'Only authorized Super Admin users can view cross-tenant Shopify integrations.',
        });
      }

      const masterDb = req._masterDb || (await multiTenant.getMasterDb());
      const data = await ShopifyService.listAdminIntegrations({
        masterDb,
        page: req.query && req.query.page,
        limit: req.query && req.query.limit,
        search: req.query && req.query.search,
        connectionStatus: req.query && req.query.connection_status,
        syncStatus: req.query && req.query.sync_status,
      });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Shopify integrations monitoring data fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return res.status(err.statusCode).json({
          success: false,
          code: err.statusCode,
          error_code: err.code,
          message: err.message,
        });
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelAdminController.listShopifyIntegrations:', err.message);
      }
      return res.status(500).json({ success: false, code: 500, message: 'Failed to fetch Shopify integrations.' });
    }
  },

  /**
   * 8. Super Admin Shopify Monitoring: Inspect detailed tenant Shopify health
   * GET /admin/whitelabel/shopify/integrations/:tenantId | GET /api/admin/shopify/integrations/:tenantId
   */
  getShopifyIntegrationDetails: async function (req, res) {
    try {
      const role = String((req.identity && req.identity.role) || '').toLowerCase().trim();
      if (!req.identity || req.tenant || !['admin', 'super_admin'].includes(role)) {
        return res.status(403).json({
          success: false,
          code: 403,
          error_code: 'SUPER_ADMIN_FORBIDDEN',
          message: 'Only authorized Super Admin users can inspect tenant Shopify integration details.',
        });
      }

      const tenantId = req.params && (req.params.tenantId || req.params.id);
      if (!tenantId) {
        return res.status(400).json({
          success: false,
          code: 400,
          error_code: 'TENANT_ID_REQUIRED',
          message: 'Tenant ID is required.',
        });
      }

      const masterDb = req._masterDb || (await multiTenant.getMasterDb());
      const data = await ShopifyService.getAdminIntegrationDetails({ tenantId, masterDb });

      return res.status(200).json({
        success: true,
        code: 200,
        message: 'Tenant Shopify integration details fetched successfully.',
        data,
      });
    } catch (err) {
      if (err instanceof ShopifyService.ShopifyIntegrationError) {
        return res.status(err.statusCode).json({
          success: false,
          code: err.statusCode,
          error_code: err.code,
          message: err.message,
        });
      }
      if (typeof sails !== 'undefined' && sails.log) {
        sails.log.error('WhiteLabelAdminController.getShopifyIntegrationDetails:', err.message);
      }
      return res.status(500).json({ success: false, code: 500, message: 'Failed to fetch tenant Shopify integration details.' });
    }
  }
};

/**
 * Helper: Find a document by string/ObjectId id using masterDb or Waterline fallback
 */
async function findMasterDocById(masterDb, collectionName, waterlineModel, docId) {
  if (!docId) return null;
  const idStr = String(docId);
  if (masterDb) {
    const { ObjectId } = require('mongodb');
    try {
      return await masterDb.collection(collectionName).findOne({ _id: new ObjectId(idStr) });
    } catch (e) {
      return await masterDb.collection(collectionName).findOne({ id: idStr });
    }
  }
  if (typeof waterlineModel !== 'undefined' && waterlineModel && waterlineModel.findOne) {
    try {
      return await waterlineModel.findOne({ id: idStr });
    } catch (e) {
      return null;
    }
  }
  return null;
}

/**
 * Helper: Enrich a SubscriptionPlans record with full feature details, creator, discount, and usage metrics
 */
async function enrichWhiteLabelPlan(plan, masterDb, options = {}) {
  const { ObjectId } = require('mongodb');
  const planIdStr = String(plan.id || plan._id || '');
  const rawFeatures = Array.isArray(plan.features) ? plan.features : [];

  // Collect feature IDs from [{ id, isChecked }] or string entries
  const featureIdStrings = [];
  for (const item of rawFeatures) {
    const fId = (item && typeof item === 'object') ? (item.id || item._id) : item;
    if (fId && /^[a-fA-F0-9]{24}$/.test(String(fId))) {
      featureIdStrings.push(String(fId));
    }
  }

  // Batch fetch referenced features (plus full white-label catalog when requested)
  const featureById = new Map();
  let allWhiteLabelFeatures = [];

  if (masterDb) {
    if (options.includeCatalog) {
      allWhiteLabelFeatures = await masterDb.collection('features')
        .find({ type: 'white_label', isDeleted: { $ne: true } })
        .sort({ createdAt: 1 })
        .toArray();
      for (const f of allWhiteLabelFeatures) {
        featureById.set(String(f._id || f.id), f);
      }
    }

    const missingIds = featureIdStrings.filter(id => !featureById.has(id));
    if (missingIds.length > 0) {
      const objectIds = missingIds.map(id => new ObjectId(id));
      const fetched = await masterDb.collection('features')
        .find({ _id: { $in: objectIds }, isDeleted: { $ne: true } })
        .toArray();
      for (const f of fetched) {
        featureById.set(String(f._id || f.id), f);
      }
    }
  } else if (typeof Features !== 'undefined') {
    if (options.includeCatalog) {
      allWhiteLabelFeatures = await Features.find({ type: 'white_label', isDeleted: false });
      for (const f of allWhiteLabelFeatures) {
        featureById.set(String(f.id || f._id), f);
      }
    }
    const missingIds = featureIdStrings.filter(id => !featureById.has(id));
    if (missingIds.length > 0) {
      const fetched = await Features.find({ id: { in: missingIds }, isDeleted: false });
      for (const f of fetched) {
        featureById.set(String(f.id || f._id), f);
      }
    }
  }

  // Build enriched features and featureDetails arrays while preserving legacy fields
  const checkedFeatureIds = new Set();
  const enrichedFeatures = [];
  const featureDetails = [];

  for (const item of rawFeatures) {
    if (item && typeof item === 'object') {
      const fId = item.id || item._id ? String(item.id || item._id) : null;
      const isChecked = item.isChecked !== undefined ? Boolean(item.isChecked) : true;
      const doc = fId ? featureById.get(fId) : null;
      if (fId && isChecked) {
        checkedFeatureIds.add(fId);
      }
      enrichedFeatures.push({
        ...item,
        id: fId || item.id,
        isChecked,
        name: (doc && doc.name) || item.name || null,
        type: (doc && doc.type) || item.type || null,
        status: (doc && doc.status) || item.status || null
      });
      if (doc) {
        featureDetails.push({
          ...doc,
          id: String(doc.id || doc._id),
          isChecked
        });
      }
    } else if (item) {
      const rawStr = String(item);
      const doc = featureById.get(rawStr);
      if (doc) {
        checkedFeatureIds.add(rawStr);
        enrichedFeatures.push({
          id: rawStr,
          isChecked: true,
          name: doc.name,
          type: doc.type,
          status: doc.status
        });
        featureDetails.push({
          ...doc,
          id: String(doc.id || doc._id),
          isChecked: true
        });
      } else {
        enrichedFeatures.push({ name: rawStr, isChecked: true });
        featureDetails.push({ name: rawStr, isChecked: true });
      }
    }
  }

  const baseResult = {
    ...plan,
    id: planIdStr,
    features: enrichedFeatures,
    featureDetails
  };

  if (!options.includeStats && !options.includeCatalog) {
    return baseResult;
  }

  // Resolve discount, creator/updater, and usage counts for full details view
  const [discountDoc, addedByDoc, updatedByDoc] = await Promise.all([
    findMasterDocById(masterDb, 'discount', typeof Discount !== 'undefined' ? Discount : null, plan.discount_id),
    findMasterDocById(masterDb, 'users', typeof Users !== 'undefined' ? Users : null, plan.addedBy),
    findMasterDocById(masterDb, 'users', typeof Users !== 'undefined' ? Users : null, plan.updatedBy)
  ]);

  let totalTenantsCount = 0;
  let activeTenantsCount = 0;
  let totalSubscriptionsCount = 0;
  let activeSubscriptionsCount = 0;

  if (options.includeStats && planIdStr) {
    if (masterDb) {
      const planIdCandidates = [planIdStr];
      try { planIdCandidates.push(new ObjectId(planIdStr)); } catch (e) {}

      [totalTenantsCount, activeTenantsCount, totalSubscriptionsCount, activeSubscriptionsCount] = await Promise.all([
        masterDb.collection('tenants').countDocuments({ plan_id: { $in: planIdCandidates }, isDeleted: { $ne: true } }),
        masterDb.collection('tenants').countDocuments({ plan_id: { $in: planIdCandidates }, status: 'active', isDeleted: { $ne: true } }),
        masterDb.collection('subscriptions').countDocuments({ subscription_plan_id: { $in: planIdCandidates }, isDeleted: { $ne: true } }),
        masterDb.collection('subscriptions').countDocuments({ subscription_plan_id: { $in: planIdCandidates }, status: 'active', isDeleted: { $ne: true } })
      ]);
    } else {
      if (typeof Tenants !== 'undefined') {
        totalTenantsCount = await Tenants.count({ plan_id: planIdStr, isDeleted: false });
        activeTenantsCount = await Tenants.count({ plan_id: planIdStr, status: 'active', isDeleted: false });
      }
      if (typeof Subscriptions !== 'undefined') {
        totalSubscriptionsCount = await Subscriptions.count({ subscription_plan_id: planIdStr });
        activeSubscriptionsCount = await Subscriptions.count({ subscription_plan_id: planIdStr, status: 'active' });
      }
    }
  }

  const formatUserSummary = (u) => u ? {
    id: String(u.id || u._id),
    fullName: u.fullName || `${u.firstName || ''} ${u.lastName || ''}`.trim(),
    email: u.email || null
  } : null;

  return {
    ...baseResult,
    discount_name: discountDoc ? discountDoc.name : null,
    discount_details: discountDoc ? { ...discountDoc, id: String(discountDoc.id || discountDoc._id) } : null,
    addedBy_name: addedByDoc ? (addedByDoc.fullName || `${addedByDoc.firstName || ''} ${addedByDoc.lastName || ''}`.trim()) : null,
    addedBy_details: formatUserSummary(addedByDoc),
    updatedBy_name: updatedByDoc ? (updatedByDoc.fullName || `${updatedByDoc.firstName || ''} ${updatedByDoc.lastName || ''}`.trim()) : null,
    updatedBy_details: formatUserSummary(updatedByDoc),
    all_whitelabel_features: allWhiteLabelFeatures.map(f => {
      const fId = String(f.id || f._id);
      return {
        ...f,
        id: fId,
        isChecked: checkedFeatureIds.has(fId)
      };
    }),
    usage_stats: {
      total_tenants_count: totalTenantsCount,
      active_tenants_count: activeTenantsCount,
      total_subscriptions_count: totalSubscriptionsCount,
      active_subscriptions_count: activeSubscriptionsCount
    }
  };
}

/**
 * Helper: Fetch all white-label plans into a lookup map and combined [ObjectId, string] query candidates
 */
async function getWhiteLabelPlanLookup(masterDb, ObjectId) {
  let wlPlans = [];
  if (masterDb) {
    wlPlans = await masterDb.collection('subscriptionplans')
      .find({ category: 'white_label', isDeleted: { $ne: true } })
      .toArray();
  } else if (typeof SubscriptionPlans !== 'undefined') {
    wlPlans = await SubscriptionPlans.find({ category: 'white_label', isDeleted: false });
  }

  const planMap = new Map();
  const planIdCandidates = [];
  for (const p of wlPlans) {
    const idStr = String(p.id || p._id);
    planMap.set(idStr, p);
    planIdCandidates.push(idStr);
    try {
      planIdCandidates.push(new ObjectId(idStr));
    } catch (e) {}
  }

  return { planMap, planIdCandidates };
}

/**
 * Helper: Batch resolve users and tenants referenced by subscriptions or transactions
 */
async function resolveUsersAndTenants(masterDb, records, ObjectId) {
  const userMap = new Map();
  const tenantMap = new Map();
  if (!masterDb || !Array.isArray(records) || records.length === 0) {
    return { userMap, tenantMap };
  }

  const userIds = [];
  const tenantIds = [];
  for (const rec of records) {
    if (rec.user_id && typeof rec.user_id !== 'object') {
      const uid = String(rec.user_id);
      if (/^[a-fA-F0-9]{24}$/.test(uid)) userIds.push(new ObjectId(uid));
    } else if (rec.user_id && rec.user_id._bsontype === 'ObjectID') {
      userIds.push(rec.user_id);
    }
    if (rec.tenant_id) {
      const tid = String(rec.tenant_id);
      if (/^[a-fA-F0-9]{24}$/.test(tid)) tenantIds.push(new ObjectId(tid));
    }
  }

  const [users, tenants] = await Promise.all([
    userIds.length > 0
      ? masterDb.collection('users').find({ _id: { $in: userIds } }).toArray()
      : Promise.resolve([]),
    tenantIds.length > 0
      ? masterDb.collection('tenants').find({ _id: { $in: tenantIds } }).toArray()
      : Promise.resolve([])
  ]);

  for (const u of users) {
    userMap.set(String(u._id || u.id), u);
  }
  for (const t of tenants) {
    tenantMap.set(String(t._id || t.id), t);
  }

  return { userMap, tenantMap };
}

function normalizeRequestStatus(value) {
  if (!value) return null;
  const norm = String(value).toLowerCase().trim();
  if (norm === 'approved' || norm === 'accept' || norm === 'accepted') return 'accepted';
  if (norm === 'reject' || norm === 'rejected') return 'rejected';
  if (norm === 'pending') return 'pending';
  return null;
}

/**
 * Shared helper to update tenant status and/or Super Admin approval (request_status + reason)
 * across Master DB (tenants & master users), Tenant DB (admin user), and send notification email.
 */
async function applyTenantStatusAndApproval({ tenantId, status, planStatus, requestStatus, reason, masterDb }) {
  const { ObjectId } = require('mongodb');
  let tenant = null;

  if (masterDb) {
    try {
      tenant = await masterDb.collection('tenants').findOne({ _id: new ObjectId(tenantId), isDeleted: { $ne: true } });
    } catch (e) {}
    if (!tenant) {
      tenant = await masterDb.collection('tenants').findOne({ id: tenantId, isDeleted: { $ne: true } });
    }
  }
  if (!tenant && typeof Tenants !== 'undefined') {
    tenant = await Tenants.findOne({ id: tenantId, isDeleted: false });
  }
  if (!tenant) {
    return { code: 404, error: 'Tenant not found' };
  }

  let normalizedRequestStatus = null;
  if (requestStatus !== undefined && requestStatus !== null && requestStatus !== '') {
    normalizedRequestStatus = normalizeRequestStatus(requestStatus);
    if (!normalizedRequestStatus) {
      return { code: 400, error: "request_status must be 'accepted', 'rejected', or 'pending'." };
    }
  }

  const cleanReason = reason !== undefined
    ? (reason ? String(reason).trim() : null)
    : undefined;

  const updatePayload = { updatedAt: new Date() };
  if (status) updatePayload.status = status;
  if (planStatus) updatePayload.plan_status = planStatus;
  if (normalizedRequestStatus) {
    updatePayload.request_status = normalizedRequestStatus;
    if (normalizedRequestStatus === 'accepted' && !status) {
      updatePayload.status = 'active';
    }
  }
  if (cleanReason !== undefined) {
    updatePayload.reason = cleanReason;
  }

  const resolvedTenantId = String(tenant._id || tenant.id || tenantId);
  if (masterDb) {
    try {
      await masterDb.collection('tenants').updateOne({ _id: new ObjectId(resolvedTenantId) }, { $set: updatePayload });
    } catch (e) {
      await masterDb.collection('tenants').updateOne({ id: resolvedTenantId }, { $set: updatePayload });
    }
  }
  if (typeof Tenants !== 'undefined') {
    try {
      await Tenants.updateOne({ id: resolvedTenantId }).set({ ...updatePayload });
    } catch (e) {}
  }

  // Sync request_status / reason / status into Tenant DB admin user so GET /user/detail & frontend reflect approval
  let updatedTenantUserId = null;
  if (tenant.db_name && (normalizedRequestStatus || cleanReason !== undefined || status)) {
    try {
      const tenantDb = await multiTenant.ensureTenantConnection(tenant.db_name, tenant.db_connection_uri);
      if (tenantDb) {
        const userFilter = {
          $or: [
            ...(tenant.admin_email ? [{ email: tenant.admin_email.toLowerCase().trim() }] : []),
            { role: 'admin' },
            { role: 'super_admin' },
            { role: 'brand' }
          ]
        };
        const tenantUser = await tenantDb.collection('users').findOne(userFilter);
        if (tenantUser) {
          updatedTenantUserId = String(tenantUser._id || tenantUser.id);
          const tenantUserUpdate = { updatedAt: new Date() };
          if (normalizedRequestStatus) tenantUserUpdate.request_status = normalizedRequestStatus;
          if (cleanReason !== undefined) tenantUserUpdate.reason = cleanReason;
          if (status) tenantUserUpdate.status = (status === 'suspended') ? 'deactive' : status;
          await tenantDb.collection('users').updateOne({ _id: tenantUser._id }, { $set: tenantUserUpdate });
        }
      }
    } catch (dbErr) {
      sails.log.warn('WhiteLabelAdminController: Failed syncing approval to tenant user:', dbErr.message);
    }
  }

  // Send approval/rejection notification email to white-label tenant admin
  let emailSent = false;
  if (normalizedRequestStatus && ['accepted', 'rejected'].includes(normalizedRequestStatus) && tenant.admin_email) {
    try {
      await Emails.OnboardingEmails.whiteLabelRequestStatusEmail({
        email: tenant.admin_email,
        fullName: tenant.admin_name || `${tenant.first_name || ''} ${tenant.last_name || ''}`.trim() || tenant.business_name,
        businessName: tenant.business_name,
        subdomain: tenant.subdomain,
        status: normalizedRequestStatus,
        reason: cleanReason !== undefined ? cleanReason : (tenant.reason || '')
      });
      emailSent = true;
    } catch (emailErr) {
      sails.log.warn('WhiteLabelAdminController: Failed sending approval email:', emailErr.message);
    }
  }

  return {
    tenant_id: resolvedTenantId,
    user_id: updatedTenantUserId,
    subdomain: tenant.subdomain,
    admin_email: tenant.admin_email,
    request_status: normalizedRequestStatus || tenant.request_status || 'pending',
    reason: cleanReason !== undefined ? cleanReason : (tenant.reason || null),
    status: updatePayload.status || tenant.status,
    plan_status: updatePayload.plan_status || tenant.plan_status,
    email_sent: emailSent,
    updatedAt: updatePayload.updatedAt
  };
}

