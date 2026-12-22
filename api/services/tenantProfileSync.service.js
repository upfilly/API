'use strict';

const { ObjectId } = require('mongodb');

const OWNER_ROLES = ['admin', 'super_admin', 'brand', 'white_lable', 'white_label'];

const SHARED_PROFILE_KEYS = [
  'gender',
  'userName',
  'image',
  'logo1',
  'description',
  'tags',
  'address',
  'city',
  'country',
  'pincode',
  'category_id',
  'sub_category_id',
  'sub_child_category_id',
  'social_media_platforms',
  'instagram_username',
  'instagram_profile_link',
  'youtube_username',
  'youtube_profile_link',
  'twitter_username',
  'twitter_profile_link',
  'linkedin_username',
  'linkedin_profile_link',
  'timezone',
  'currencies',
  'defaultCurrency',
  'affiliateSignupText',
  'payout_amount',
  'propertyType',
  'affiliate_website',
  'paymentMethodType',
  'dialCode'
];

function cleanEmailValue(val) {
  return val ? String(val).toLowerCase().trim() : '';
}

function buildTenantIdFilter(tenantId) {
  const idStr = String(tenantId || '').trim();
  if (ObjectId.isValid(idStr)) {
    return { _id: new ObjectId(idStr) };
  }
  return { id: idStr };
}

function isTenantOwnerUser(user, tenant, previousEmail) {
  if (!user || !tenant) return false;
  const role = String(user.role || '').toLowerCase().trim();
  if (OWNER_ROLES.includes(role)) {
    return true;
  }
  if (role === 'affiliate' || role === 'customer' || role === 'users') {
    return false;
  }
  const tenantEmail = cleanEmailValue(tenant.admin_email || tenant.email);
  const userEmail = cleanEmailValue(user.email);
  const prevEmail = cleanEmailValue(previousEmail);
  if (tenantEmail && (userEmail === tenantEmail || (prevEmail && prevEmail === tenantEmail))) {
    return true;
  }
  if (tenant.master_user_id && String(tenant.master_user_id) === String(user.id || user._id || '')) {
    return true;
  }
  return false;
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findTenantOwnerInDb(tenantDb, tenant, extraEmail) {
  if (!tenantDb || !tenant) return null;
  const emails = [
    cleanEmailValue(tenant.admin_email || tenant.email),
    cleanEmailValue(extraEmail)
  ].filter(Boolean);

  // 1. Prefer exact (case-insensitive) owner email match first so sub-brands/other users are never chosen instead
  if (emails.length) {
    const emailRegexes = emails.map((em) => new RegExp(`^${escapeRegex(em)}$`, 'i'));
    const byEmail = await tenantDb.collection('users').findOne({
      isDeleted: { $ne: true },
      email: { $in: emailRegexes }
    });
    if (byEmail) return byEmail;
  }

  // 2. Fallback to white-label/admin roles before generic 'brand'
  const byPrimaryOwnerRole = await tenantDb.collection('users').findOne({
    isDeleted: { $ne: true },
    role: { $in: ['white_lable', 'white_label', 'admin', 'super_admin'] }
  });
  if (byPrimaryOwnerRole) return byPrimaryOwnerRole;

  return await tenantDb.collection('users').findOne({
    isDeleted: { $ne: true },
    role: 'brand'
  });
}

function mapTenantPayloadToUserUpdate(updatePayload) {
  const userUpdate = { updatedAt: new Date() };
  if (updatePayload.first_name !== undefined) userUpdate.firstName = updatePayload.first_name;
  if (updatePayload.last_name !== undefined) userUpdate.lastName = updatePayload.last_name;
  if (updatePayload.admin_name !== undefined) userUpdate.fullName = updatePayload.admin_name;
  if (updatePayload.admin_email !== undefined) userUpdate.email = updatePayload.admin_email;

  if (updatePayload.mobileNo !== undefined) {
    userUpdate.mobileNo = updatePayload.mobileNo;
    userUpdate.phone = updatePayload.phone !== undefined ? updatePayload.phone : updatePayload.mobileNo;
  } else if (updatePayload.phone !== undefined) {
    userUpdate.phone = updatePayload.phone;
    userUpdate.mobileNo = updatePayload.phone;
  }

  const hasWebsite = updatePayload.website !== undefined;
  const hasCompanyWebsite = updatePayload.company_website !== undefined;
  if (hasWebsite || hasCompanyWebsite) {
    const webStr = updatePayload.website ? String(updatePayload.website).trim() : '';
    const compWebStr = updatePayload.company_website ? String(updatePayload.company_website).trim() : '';
    const resolvedWeb = webStr || compWebStr || '';
    userUpdate.website = resolvedWeb;
    userUpdate.company_url = resolvedWeb;
  }

  for (const key of SHARED_PROFILE_KEYS) {
    if (updatePayload[key] !== undefined) {
      userUpdate[key] = updatePayload[key];
    }
  }

  if (updatePayload.request_status !== undefined) userUpdate.request_status = updatePayload.request_status;
  if (updatePayload.reason !== undefined) userUpdate.reason = updatePayload.reason;
  if (updatePayload.status) {
    userUpdate.status = updatePayload.status === 'suspended' ? 'deactive' : updatePayload.status;
  }

  return userUpdate;
}

async function syncTenantToOwnerRecords({ tenant, updatePayload, previousEmail, masterDb, tenantDb }) {
  const userUpdate = mapTenantPayloadToUserUpdate(updatePayload || {});

  if (tenantDb) {
    const existingTenantUser = await findTenantOwnerInDb(tenantDb, tenant, previousEmail);
    if (existingTenantUser) {
      await tenantDb.collection('users').updateOne(
        { _id: existingTenantUser._id },
        { $set: userUpdate }
      );
    }
  }

  if (masterDb) {
    const lookupEmail = cleanEmailValue(previousEmail || (tenant && (tenant.admin_email || tenant.email)));
    if (lookupEmail) {
      const masterUser = await masterDb.collection('users').findOne({
        email: lookupEmail,
        isDeleted: { $ne: true }
      });
      if (masterUser) {
        const masterUserUpdate = { ...userUpdate };
        delete masterUserUpdate.status;
        if (updatePayload && updatePayload.status) {
          masterUserUpdate.status = updatePayload.status === 'suspended' ? 'deactive' : updatePayload.status;
        }
        await masterDb.collection('users').updateOne(
          { _id: masterUser._id },
          { $set: masterUserUpdate }
        );
      }
    }
  }
}

async function syncOwnerProfileToMaster({ tenant, updatedUser, previousEmail, reqBody, masterDb }) {
  if (!tenant || !updatedUser || !masterDb) return false;
  if (!isTenantOwnerUser(updatedUser, tenant, previousEmail)) return false;

  const body = reqBody || {};
  const tenantUpdate = { updatedAt: new Date() };

  if (body.firstName !== undefined || body.first_name !== undefined) {
    const fn = updatedUser.firstName !== undefined ? updatedUser.firstName : (body.firstName || body.first_name || '');
    tenantUpdate.firstName = fn;
    tenantUpdate.first_name = fn;
  }
  if (body.lastName !== undefined || body.last_name !== undefined) {
    const ln = updatedUser.lastName !== undefined ? updatedUser.lastName : (body.lastName || body.last_name || '');
    tenantUpdate.lastName = ln;
    tenantUpdate.last_name = ln;
  }
  if (
    body.fullName !== undefined ||
    body.admin_name !== undefined ||
    body.firstName !== undefined ||
    body.lastName !== undefined ||
    body.first_name !== undefined ||
    body.last_name !== undefined
  ) {
    const full = updatedUser.fullName || `${updatedUser.firstName || ''} ${updatedUser.lastName || ''}`.trim();
    if (full) {
      tenantUpdate.fullName = full;
      tenantUpdate.admin_name = full;
    }
  }
  if (body.email !== undefined || body.admin_email !== undefined) {
    const em = cleanEmailValue(updatedUser.email || body.email || body.admin_email);
    if (em) {
      tenantUpdate.email = em;
      tenantUpdate.admin_email = em;
    }
  }
  if (body.mobileNo !== undefined || body.phone !== undefined) {
    if (body.mobileNo !== undefined) {
      tenantUpdate.mobileNo = updatedUser.mobileNo;
      if (body.phone === undefined) {
        tenantUpdate.phone = updatedUser.mobileNo;
      }
    }
    if (body.phone !== undefined) {
      tenantUpdate.phone = body.phone;
      if (body.mobileNo === undefined) {
        tenantUpdate.mobileNo = body.phone;
      }
    }
  }
  if (body.website !== undefined || body.company_website !== undefined || body.company_url !== undefined) {
    const web =
      updatedUser.website !== undefined
        ? updatedUser.website
        : (body.website || body.company_website || body.company_url || '');
    tenantUpdate.website = web;
    tenantUpdate.company_website = web;
    tenantUpdate.company_url = web;
  }

  for (const key of SHARED_PROFILE_KEYS) {
    if (body[key] !== undefined) {
      tenantUpdate[key] = updatedUser[key] !== undefined ? updatedUser[key] : body[key];
    }
  }

  const tenantFilter = buildTenantIdFilter(tenant._id || tenant.id);
  await masterDb.collection('tenants').updateOne(tenantFilter, { $set: tenantUpdate });

  // Mirror onto master users collection if a matching user exists there
  const lookupEmails = [
    cleanEmailValue(previousEmail),
    cleanEmailValue(tenant.admin_email || tenant.email)
  ].filter(Boolean);
  if (lookupEmails.length) {
    const masterUser = await masterDb.collection('users').findOne({
      email: { $in: lookupEmails },
      isDeleted: { $ne: true }
    });
    if (masterUser) {
      const masterUserUpdate = mapTenantPayloadToUserUpdate(tenantUpdate);
      await masterDb.collection('users').updateOne(
        { _id: masterUser._id },
        { $set: masterUserUpdate }
      );
    }
  }

  return true;
}

module.exports = {
  SHARED_PROFILE_KEYS,
  isTenantOwnerUser,
  findTenantOwnerInDb,
  syncTenantToOwnerRecords,
  syncOwnerProfileToMaster
};
