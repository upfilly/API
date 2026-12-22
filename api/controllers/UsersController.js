/**
 * UsersController
 *
 * @description :: Server-side actions for handling incoming requests.
 * @help        :: See https://sailsjs.com/docs/concepts/actions
 */

const bcrypt = require("bcrypt-nodejs");
var constantObj = sails.config.constants;
var constant = require("../../config/local.js");
const db = sails.getDatastore().manager;
const ObjectId = require("mongodb").ObjectId;
const constants = require("../../config/constants").constants;
const Emails = require("../Emails/index");
const response = require("../services/Response");
const credentials = require("../../config/local");
const Services = require("../services/index");
const Validations = require("../Validations/index");
const excel = require("exceljs");
const fs = require("fs");
const readXlsxFile = require("read-excel-file/node");
const { google } = require("googleapis");
const OAuth2Client = google.auth.OAuth2;
const stripe = require("stripe")(credentials.PAYMENT_INFO.SECREATKEY);
const multiTenant = require("../utils/multiTenant");
const tenantHost = require("../services/tenantHost.service");
const tenantProfileSync = require("../services/tenantProfileSync.service");

/**
 * Resolve frontend portal base URL for verification redirects.
 */
function getVerifyRedirectBase(tenant) {
  if (tenant && tenant.subdomain) {
    return tenantHost.buildPortalUrl(tenant, "").replace(/\/$/, "");
  }
  return String(credentials.FRONT_WEB_URL || "").replace(/\/$/, "");
}

/**
 * Block login when a tenant or user account (white-label, affiliate, etc.) is rejected.
 */
function ensureAccountNotRejected(user, tenant) {
  const tenantStatus = String((tenant && tenant.request_status) || "")
    .toLowerCase()
    .trim();
  const userStatus = String((user && user.request_status) || "")
    .toLowerCase()
    .trim();
  if (tenantStatus === "rejected" || userStatus === "rejected") {
    throw constants.user.ACCOUNT_REJECTED;
  }
}

/**
 * Build JWT payload carrying tenant subdomain context when signing in on a tenant.
 */
function buildAuthTokenPayload(user, tenant) {
  const payload = { user_id: user.id, firstName: user.firstName };
  const subdomain =
    (tenant && tenant.subdomain) || (user && user.sub_domain) || "";
  if (subdomain) {
    payload.subdomain = String(subdomain).toLowerCase().trim();
  }
  return payload;
}

async function findTenantForEmailSignin(cleanEmail, req) {
  if (!cleanEmail && !(req.body && (req.body.subdomain || req.body.sub_domain))) {
    return null;
  }

  try {
    const masterDb = await multiTenant.getMasterDb();
    if (!masterDb) return null;

    const requestedSlug =
      req.body && (req.body.subdomain || req.body.sub_domain)
        ? String(req.body.subdomain || req.body.sub_domain).toLowerCase().trim()
        : "";

    const filter = requestedSlug
      ? {
          subdomain: requestedSlug,
          db_name: { $exists: true, $nin: [null, ""] },
          isDeleted: { $ne: true },
        }
      : {
          admin_email: cleanEmail,
          db_name: { $exists: true, $nin: [null, ""] },
          isDeleted: { $ne: true },
        };

    const tenant = await masterDb
      .collection("tenants")
      .find(filter)
      .sort({ provisioned_at: -1, updatedAt: -1, createdAt: -1 })
      .limit(1)
      .next();

    if (!tenant) return null;

    const tenantDb = await multiTenant.ensureTenantConnection(
      tenant.db_name,
      tenant.db_connection_uri || undefined
    );
    return { tenant, tenantDb };
  } catch (err) {
    if (typeof sails !== "undefined" && sails.log) {
      sails.log.warn("signin: skipped tenant email fallback:", err.message);
    }
    return null;
  }
}

async function runAdminSignin(req, res, activeTenant) {
  let { device_token } = req.body;
  const cleanEmail = String(req.body.email || "").toLowerCase().trim();

  let user = await Users.findOne({
    email: cleanEmail,
    isDeleted: false,
    role: { in: ["admin", "team", "staff"] },
  });

  if (!user) {
    throw constants.user.INVALID_USER;
  }

  if (user && user.status == "deactive") {
    throw constants.user.USERNAME_INACTIVE;
  }

  if (user && user.status != "active" && user.isVerified != "Y") {
    throw constants.user.USERNAME_INACTIVE;
  }

  if (!user.password) {
    throw constants.user.WRONG_PASSWORD;
  }

  let isPasswordMatch = false;
  try {
    isPasswordMatch = bcrypt.compareSync(req.body.password, user.password);
  } catch (err) {
    throw constants.user.WRONG_PASSWORD;
  }

  if (!isPasswordMatch) {
    throw constants.user.WRONG_PASSWORD;
  }

  ensureAccountNotRejected(user, activeTenant);
  var token = jwt.sign(
    buildAuthTokenPayload(user, activeTenant),
    { issuer: "upfilly", subject: user.email, audience: "public" }
  );

  user.access_token = token;

  let updated_payload = {
    last_login: new Date(),
  };

  if (device_token) {
    updated_payload.device_token = device_token;
  }

  await Users.updateOne({ id: user.id }).set(updated_payload);

  delete user.stripe_customer_id;
  delete user.isVerified;
  delete user.status;

  if (activeTenant || user.sub_domain) {
    const masterTenant = await fetchMasterTenantForUser(activeTenant, user);
    attachWhiteLabelDetails(user, masterTenant);
  }

  return response.success(
    user,
    constants.user.SUCCESSFULLY_LOGGEDIN,
    req,
    res
  );
}

async function runUserSignin(req, res, activeTenant) {
  let listOfOtherUsers = [];
  let { device_token } = req.body;

  const allowedSigninRoles = [
    "brand",
    "affiliate",
    "team",
    "operator",
    "analyzer",
    "publisher",
    "users",
    "super_user",
    "staff",
    "white_lable",
  ];
  if (activeTenant) {
    allowedSigninRoles.push("admin");
  }

  const cleanEmail = String(req.body.email || "").toLowerCase().trim();

  let isUserDeleted = await Users.find({
    where: {
      email: cleanEmail,
      isDeleted: true,
      role: {
        in: allowedSigninRoles,
      },
    },
  });
  if (isUserDeleted.length > 0) {
    throw constants.user.DELETED_ACCOUNT;
  }
  let user = await Users.findOne({
    where: {
      email: cleanEmail,
      isDeleted: false,
      role: {
        in: allowedSigninRoles,
      },
    },
  });

  if (!user) {
    throw constants.user.INVALID_CRED;
  }

  if (!user.password) {
    throw constants.user.INVALID_CRED;
  }

  let isPasswordMatch = false;
  try {
    isPasswordMatch = bcrypt.compareSync(req.body.password, user.password);
  } catch (err) {
    throw constants.user.INVALID_CRED;
  }

  if (!isPasswordMatch) {
    throw constants.user.INVALID_CRED;
  }

  ensureAccountNotRejected(user, activeTenant);

  if (user && user.status != "active") {
    throw constants.user.USERNAME_INACTIVE;
  }

  if (user.isVerified == "N") {
    throw constants.user.UNVERIFIED;
  }

  var token = jwt.sign(
    buildAuthTokenPayload(user, activeTenant),
    { issuer: "upfilly", subject: user.email, audience: "upfilly" }
  );
  const refreshToken = jwt.sign(
    { user_id: user.id },
    { issuer: "refresh", subject: "user", audience: "upfilly" }
  );

  user = await Users.findOne({ id: user.id, isDeleted: false })
    .populate("activeUser")
    .populate("addedBy");

  if (user.role === "operator" || user.role === "analyzer") {
    await Users.updateOne({ id: user.id }, { activeUser: user.id });
    user.activeUser = req.identity;
    let listOfUsers = await InviteUsers.find({
      email: user.email,
      isDeleted: false,
    });
    for (let otherUsers of listOfUsers) {
      let parentUser = await Users.findOne({
        id: otherUsers.addedBy,
        isDeleted: false,
      });
      listOfOtherUsers.push(parentUser);
    }
  } else {
    await Users.updateOne({ id: user.id }, { activeUser: user.id });

    listOfOtherUsers = await InviteUsers.find({
      addedBy: user.id,
      isDeleted: false,
    });
  }
  let current_user = {
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    role: user.role,
    isDeleted: user.isDeleted,
    user_id: user.id,
    addedBy: user.addedBy,
    updatedBy: user.updatedBy,
  };

  user.listOfOtherUsers = listOfOtherUsers;
  user.listOfOtherUsers.push(current_user);

  user.access_token = token;
  user.refresh_token = refreshToken;

  let updated_payload = {
    last_login: new Date(),
  };

  if (device_token) {
    updated_payload.device_token = device_token;
  }

  await Users.updateOne({ id: user.id }).set(updated_payload);

  delete user.stripe_customer_id;
  delete user.status;
  attachAffiliateProfileStatus(user);

  let permission_query = {};

  if (["affiliate", "brand", "staff", "white_lable", "admin"].includes(user.role)) {
    permission_query.role = user.role;
  } else if (
    ["operator", "analyzer", "publisher", "super_user"].includes(user.role)
  ) {
    if (user.addedBy && user.addedBy.id) {
      let get_account_manager_detail = await Users.findOne({
        id: user.addedBy.id,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        permission_query.role = user.role;
        permission_query.account_manager = get_account_manager_detail.role;
      }
    }
  }

  if (Object.keys(permission_query).length > 0) {
    let get_permission = await Permissions.findOne(permission_query);
    if (get_permission) {
      user.permission_detail = get_permission;
    }
  }

  if (activeTenant || user.sub_domain) {
    const masterTenant = await fetchMasterTenantForUser(activeTenant, user);
    attachWhiteLabelDetails(user, masterTenant);
  }

  return response.success(
    user,
    constants.user.SUCCESSFULLY_LOGGEDIN,
    req,
    res
  );
}

/**
 * Resolve category/subcategory/sub-child-category { id, name } entries from Master DB.
 */
async function resolveMasterCategoryList(ids, collectionName, fallbackModel) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const cleanIds = ids.map((v) => String(v || "").trim()).filter(Boolean);
  if (cleanIds.length === 0) return [];

  try {
    const masterDb = await multiTenant.getMasterDb();
    if (masterDb) {
      const objectIds = cleanIds
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id));
      if (objectIds.length > 0) {
        const docs = await masterDb
          .collection(collectionName)
          .find({ _id: { $in: objectIds } })
          .project({ name: 1 })
          .toArray();
        const byId = new Map(
          docs.map((d) => [String(d._id), { id: String(d._id), name: d.name }])
        );
        return cleanIds.map((id) => byId.get(id)).filter(Boolean);
      }
    }
  } catch (err) {
    if (typeof sails !== "undefined" && sails.log) {
      sails.log.warn(`userDetail: failed fetching ${collectionName} from master:`, err.message);
    }
  }

  if (!fallbackModel || !fallbackModel.findOne) return [];
  const results = await Promise.all(
    cleanIds.map((catId) => fallbackModel.findOne({ id: catId }).select("name"))
  );
  return results.filter(Boolean);
}

/**
 * Batch-populate categoryDetails, subCategoryDetails, and subChildCategoryDetails from Master DB
 * for records returned by tenant-scoped aggregations where commoncategories/subchildcategory live in Master DB.
 */
async function hydrateAffiliateCategoryDetailsFromMaster(records) {
  if (!Array.isArray(records) || records.length === 0) return records;

  const extractIds = (val) => {
    if (!Array.isArray(val)) return [];
    return val
      .map((entry) => {
        if (!entry) return "";
        if (typeof entry === "object") return String(entry._id || entry.id || "").trim();
        return String(entry).trim();
      })
      .filter((id) => ObjectId.isValid(id));
  };

  const catIdSet = new Set();
  const subChildIdSet = new Set();

  for (const row of records) {
    if (!row || typeof row !== "object") continue;
    for (const cid of extractIds(row.category_id)) catIdSet.add(cid);
    for (const scid of extractIds(row.sub_category_id)) catIdSet.add(scid);
    for (const sccid of extractIds(row.sub_child_category_id)) subChildIdSet.add(sccid);
  }

  if (catIdSet.size === 0 && subChildIdSet.size === 0) {
    return records;
  }

  let masterDb = null;
  try {
    masterDb = await multiTenant.getMasterDb();
  } catch (err) {
    if (typeof sails !== "undefined" && sails.log) {
      sails.log.warn("hydrateAffiliateCategoryDetailsFromMaster: failed getting masterDb:", err.message);
    }
  }
  if (!masterDb) return records;

  const catMap = new Map();
  const subChildMap = new Map();

  try {
    const queries = [];
    if (catIdSet.size > 0) {
      const catObjectIds = Array.from(catIdSet).map((id) => new ObjectId(id));
      queries.push(
        masterDb
          .collection("commoncategories")
          .find({ _id: { $in: catObjectIds }, isDeleted: false })
          .project({ _id: 1, name: 1, cat_type: 1 })
          .toArray()
          .then((docs) => {
            for (const d of docs) {
              catMap.set(String(d._id), {
                _id: d._id,
                id: String(d._id),
                name: d.name,
                ...(d.cat_type !== undefined ? { cat_type: d.cat_type } : {}),
              });
            }
          })
      );
    }
    if (subChildIdSet.size > 0) {
      const subChildObjectIds = Array.from(subChildIdSet).map((id) => new ObjectId(id));
      queries.push(
        masterDb
          .collection("subchildcategory")
          .find({ _id: { $in: subChildObjectIds }, isDeleted: false })
          .project({ _id: 1, name: 1 })
          .toArray()
          .then((docs) => {
            for (const d of docs) {
              subChildMap.set(String(d._id), {
                _id: d._id,
                id: String(d._id),
                name: d.name,
              });
            }
          })
      );
    }
    await Promise.all(queries);
  } catch (err) {
    if (typeof sails !== "undefined" && sails.log) {
      sails.log.warn("hydrateAffiliateCategoryDetailsFromMaster: query failed:", err.message);
    }
    return records;
  }

  for (const row of records) {
    if (!row || typeof row !== "object") continue;

    if (!Array.isArray(row.categoryDetails) || row.categoryDetails.length === 0) {
      const ids = extractIds(row.category_id);
      if (ids.length > 0 && catMap.size > 0) {
        row.categoryDetails = ids.map((id) => catMap.get(id)).filter(Boolean);
      }
    }
    if (!Array.isArray(row.subCategoryDetails) || row.subCategoryDetails.length === 0) {
      const ids = extractIds(row.sub_category_id);
      if (ids.length > 0 && catMap.size > 0) {
        row.subCategoryDetails = ids
          .map((id) => {
            const doc = catMap.get(id);
            return doc ? { _id: doc._id, id: doc.id, name: doc.name } : null;
          })
          .filter(Boolean);
      }
    }
    if (!Array.isArray(row.subChildCategoryDetails) || row.subChildCategoryDetails.length === 0) {
      const ids = extractIds(row.sub_child_category_id);
      if (ids.length > 0 && (subChildMap.size > 0 || catMap.size > 0)) {
        row.subChildCategoryDetails = ids
          .map((id) => {
            const doc = subChildMap.get(id) || catMap.get(id);
            return doc ? { _id: doc._id, id: doc.id, name: doc.name } : null;
          })
          .filter(Boolean);
      }
    }
  }

  return records;
}

/**
 * Normalize affiliate payment method selection and payout details.
 */
function normalizeAffiliatePaymentFields(body) {
  if (!body || typeof body !== "object") return;

  if (body.affiliate_payment_method !== undefined) {
    let rawMethods = body.affiliate_payment_method;
    if (typeof rawMethods === "string") {
      const norm = rawMethods.toLowerCase().trim();
      if (norm === "both") {
        rawMethods = ["bank_transfer", "paypal"];
      } else if (norm) {
        rawMethods = norm.split(",").map((s) => s.trim()).filter(Boolean);
      } else {
        rawMethods = [];
      }
    }
    if (Array.isArray(rawMethods)) {
      const allowed = new Set(["bank_transfer", "paypal"]);
      body.affiliate_payment_method = Array.from(
        new Set(
          rawMethods
            .map((m) => String(m || "").toLowerCase().trim())
            .filter((m) => allowed.has(m))
        )
      );
    }
  }

  if (body.paypal_details && typeof body.paypal_details === "object") {
    const cleanEmail = body.paypal_details.paypal_email
      ? String(body.paypal_details.paypal_email).trim()
      : "";
    body.paypal_details = { paypal_email: cleanEmail };
    if (cleanEmail && body.paypal_email === undefined) {
      body.paypal_email = cleanEmail;
    }
  }

  if (body.bank_details && typeof body.bank_details === "object") {
    const b = body.bank_details;
    body.bank_details = {
      account_holder_name: b.account_holder_name ? String(b.account_holder_name).trim() : "",
      bank_name: b.bank_name ? String(b.bank_name).trim() : "",
      account_number: b.account_number ? String(b.account_number).trim() : "",
      ifsc_code: b.ifsc_code ? String(b.ifsc_code).trim() : "",
      swift_bic_code: b.swift_bic_code ? String(b.swift_bic_code).trim() : "",
      branch_name: b.branch_name ? String(b.branch_name).trim() : "",
    };
  }
}

function formatRegisteredAddress(addr) {
  if (!addr || typeof addr !== "object") return "";
  return [addr.line1, addr.line2, addr.city, addr.postal_code, addr.country_code]
    .map((v) => (v ? String(v).trim() : ""))
    .filter(Boolean)
    .join(", ");
}

/**
 * Load the latest white-label tenant record from Master DB for a user or request tenant.
 */
async function fetchMasterTenantForUser(reqTenant, user) {
  const subdomain =
    (reqTenant && reqTenant.subdomain) || (user && user.sub_domain) || "";
  const tenantId = reqTenant && (reqTenant._id || reqTenant.id);
  if (!subdomain && !tenantId) return reqTenant || null;

  try {
    const masterDb = await multiTenant.getMasterDb();
    if (!masterDb) return reqTenant || null;
    if (tenantId && ObjectId.isValid(String(tenantId))) {
      const byId = await masterDb
        .collection("tenants")
        .findOne({ _id: new ObjectId(String(tenantId)), isDeleted: { $ne: true } });
      if (byId) return byId;
    }
    if (subdomain) {
      const bySub = await masterDb.collection("tenants").findOne({
        subdomain: String(subdomain).toLowerCase().trim(),
        isDeleted: { $ne: true },
      });
      if (bySub) return bySub;
    }
  } catch (err) {
    if (typeof sails !== "undefined" && sails.log) {
      sails.log.warn("userDetail: failed fetching master tenant:", err.message);
    }
  }
  return reqTenant || null;
}

/**
 * Attach white-label address and business details onto a userDetail payload.
 */
function attachWhiteLabelDetails(get_user, tenant) {
  if (!get_user || !tenant) return;
  const isTenantOwner =
    ["admin", "brand", "white_lable", "white_label"].includes(get_user.role) ||
    (tenant.admin_email &&
      get_user.email &&
      tenant.admin_email.toLowerCase().trim() === get_user.email.toLowerCase().trim());
  if (!isTenantOwner) return;

  const regAddr = tenant.registered_address || get_user.white_label_address || null;
  get_user.registered_address = regAddr;
  get_user.white_label_address = get_user.white_label_address || regAddr;

  if (!get_user.address && regAddr) {
    get_user.address = formatRegisteredAddress(regAddr);
  }
  if (!get_user.city && regAddr && regAddr.city) get_user.city = regAddr.city;
  if (!get_user.pincode && regAddr && regAddr.postal_code) {
    get_user.pincode = regAddr.postal_code;
  }
  if (!get_user.country && regAddr && regAddr.country_code) {
    get_user.country = regAddr.country_code;
  }

  const resolvedPhone =
    get_user.mobileNo ||
    get_user.phone ||
    get_user.work_phone ||
    tenant.mobileNo ||
    tenant.phone ||
    "";
  if (!get_user.mobileNo && resolvedPhone) {
    get_user.mobileNo = resolvedPhone;
  }
  if (!get_user.phone && resolvedPhone) {
    get_user.phone = resolvedPhone;
  }
  if (!get_user.dialCode && tenant.dialCode) {
    get_user.dialCode = tenant.dialCode;
  }
  if (!get_user.image && tenant.image) {
    get_user.image = tenant.image;
  }
  if (!get_user.logo1 && tenant.logo1) {
    get_user.logo1 = tenant.logo1;
  }

  const portalUrl = tenant.subdomain
    ? tenantHost.buildPortalUrl(tenant, "").replace(/\/$/, "")
    : null;

  if (!get_user.company_name) {
    get_user.company_name = tenant.legal_company_name || tenant.business_name || "";
  }
  if (!get_user.legal_company_name && tenant.legal_company_name) {
    get_user.legal_company_name = tenant.legal_company_name;
  }
  if (!get_user.trading_name && tenant.trading_name) {
    get_user.trading_name = tenant.trading_name;
  }
  if (!get_user.company_registration_number && tenant.company_registration_number) {
    get_user.company_registration_number = tenant.company_registration_number;
  }
  if (!get_user.vat_tax_id && tenant.vat_tax_id) {
    get_user.vat_tax_id = tenant.vat_tax_id;
  }
  if (!get_user.taxId && tenant.vat_tax_id) {
    get_user.taxId = tenant.vat_tax_id;
  }
  if (!get_user.billing_email && tenant.billing_email) {
    get_user.billing_email = tenant.billing_email;
  }
  const resolvedWebsite =
    get_user.website ||
    get_user.company_website ||
    get_user.company_url ||
    tenant.company_website ||
    tenant.website ||
    "";
  if (!get_user.website && resolvedWebsite) {
    get_user.website = resolvedWebsite;
  }
  if (!get_user.company_url && resolvedWebsite) {
    get_user.company_url = resolvedWebsite;
  }
  if (!get_user.company_website && resolvedWebsite) {
    get_user.company_website = resolvedWebsite;
  }
  if (!get_user.industry && tenant.industry) {
    get_user.industry = tenant.industry;
  }
  if (!get_user.whitelabel_type && tenant.whitelabel_type) {
    get_user.whitelabel_type = tenant.whitelabel_type;
  }
  if (!get_user.tracking_domain && tenant.tracking_domain) {
    get_user.tracking_domain = tenant.tracking_domain;
  }
  if (!get_user.tracking_hostname && tenant.tracking_domain) {
    get_user.tracking_hostname = tenant.tracking_domain;
  }
  if (!get_user.custom_domain && tenant.custom_domain) {
    get_user.custom_domain = tenant.custom_domain;
  }
  if (!get_user.portal_url && portalUrl) {
    get_user.portal_url = portalUrl;
  }
  if (!get_user.tenant_id && (tenant._id || tenant.id)) {
    get_user.tenant_id = String(tenant._id || tenant.id);
  }

  get_user.whitelabel_details = {
    tenant_id: String(tenant._id || tenant.id || ""),
    business_name: tenant.business_name || "",
    legal_company_name: tenant.legal_company_name || "",
    trading_name: tenant.trading_name || "",
    company_registration_number: tenant.company_registration_number || "",
    vat_tax_id: tenant.vat_tax_id || "",
    registered_address: regAddr,
    billing_email: tenant.billing_email || "",
    phone: tenant.phone || resolvedPhone || null,
    mobileNo: tenant.mobileNo || resolvedPhone || null,
    company_website: tenant.company_website || tenant.website || resolvedWebsite || "",
    website: tenant.website || tenant.company_website || resolvedWebsite || "",
    industry: tenant.industry || "",
    whitelabel_type: tenant.whitelabel_type || "merchant",
    subdomain: tenant.subdomain || "",
    portal_url: portalUrl,
    tracking_domain: tenant.tracking_domain || null,
    tracking_domain_status: tenant.tracking_domain_status || null,
    custom_domain: tenant.custom_domain || null,
    cname_status: tenant.cname_status || null,
    plan_status: tenant.plan_status || null,
    request_status: tenant.request_status || get_user.request_status || "pending",
    reason: tenant.reason !== undefined ? tenant.reason : (get_user.reason || null),
    status: tenant.status || get_user.status || "active",
    paymentMethodType:
      tenant.paymentMethodType !== undefined
        ? tenant.paymentMethodType
        : (get_user.paymentMethodType || null),
  };
}

/**
 * Locate the tenant database holding a user ID when a verification link omits ?subdomain=.
 */
async function findUserTenantContext(userId) {
  if (!userId || !ObjectId.isValid(userId)) {
    return null;
  }

  const masterDb = await multiTenant.getMasterDb();
  const tenants = await masterDb
    .collection("tenants")
    .find({
      db_name: { $exists: true, $nin: [null, ""] },
      isDeleted: { $ne: true },
    })
    .project({
      _id: 1,
      subdomain: 1,
      db_name: 1,
      db_connection_uri: 1,
      custom_domain: 1,
      cname_status: 1,
    })
    .toArray();

  const userObjectId = new ObjectId(userId);
  for (const tenant of tenants) {
    try {
      const tenantDb = await multiTenant.ensureTenantConnection(
        tenant.db_name,
        tenant.db_connection_uri || undefined
      );
      const found = await tenantDb
        .collection("users")
        .findOne({ _id: userObjectId }, { projection: { _id: 1 } });
      if (found) {
        return { tenant, tenantDb };
      }
    } catch (err) {
      if (typeof sails !== "undefined" && sails.log) {
        sails.log.warn(
          `verifyUser: skipped tenant lookup '${tenant.db_name}':`,
          err.message
        );
      }
    }
  }

  return null;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendExpiredVerificationResponse(req, res, frontBaseUrl, message) {
  const safeMessage =
    message ||
    "This verification link has expired or has already been used. Each verification email link can only be accessed once.";
  if (res && typeof res.set === "function") {
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      Pragma: "no-cache",
      Expires: "0",
    });
  }
  const acceptHeader = String(
    (req && req.headers && req.headers.accept) || ""
  ).toLowerCase();
  const prefersHtml =
    acceptHeader.includes("text/html") &&
    !acceptHeader.startsWith("application/json");
  if (prefersHtml && res && typeof res.send === "function") {
    const portalHref = escapeHtml(frontBaseUrl || getVerifyRedirectBase(null));
    return res
      .status(410)
      .type("html")
      .send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Verification Link Expired</title>
</head>
<body style="font-family: sans-serif; background: #f5f7fb; margin: 0; padding: 40px 16px; color: #1f2937;">
  <div style="max-width: 460px; margin: 40px auto; background: #ffffff; border-radius: 12px; padding: 32px; box-shadow: 0 8px 24px rgba(0,0,0,0.08); text-align: center;">
    <h2 style="margin: 0 0 12px; color: #b91c1c;">Verification Link Expired</h2>
    <p style="margin: 0 0 24px; line-height: 1.5; color: #4b5563;">${escapeHtml(safeMessage)}</p>
    <a href="${portalHref}" style="display: inline-block; background: #0260A5; color: #ffffff; text-decoration: none; padding: 10px 24px; border-radius: 24px; font-size: 14px;">Go to Login</a>
  </div>
</body>
</html>`);
  }
  return response.failed(null, safeMessage, req, res);
}

/**
 * Mark a resolved user record verified once using a single-use token and expire the verification session immediately.
 */
async function completeVerifyUser(get_user, id, tenant, res, req) {
  if (res && typeof res.set === "function") {
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      Pragma: "no-cache",
      Expires: "0",
    });
  }

  const resolvedTenant =
    tenant ||
    (get_user && get_user.sub_domain ? { subdomain: get_user.sub_domain } : null);
  const frontBaseUrl = getVerifyRedirectBase(resolvedTenant);

  if (!get_user) {
    return sendExpiredVerificationResponse(
      req,
      res,
      frontBaseUrl,
      "This verification link has expired or is no longer valid."
    );
  }

  const providedToken = String(
    (req && typeof req.param === "function" ? req.param("token") : "") || ""
  ).trim();

  if (get_user.isVerified == "Y") {
    if (get_user.email_verification_token) {
      await Users.updateOne(
        { id: id },
        {
          email_verification_token: null,
          email_verification_expires_at: null,
        }
      );
    }
    return sendExpiredVerificationResponse(
      req,
      res,
      frontBaseUrl,
      "This verification link has already been used and has expired."
    );
  }

  if (
    !providedToken ||
    !get_user.email_verification_token ||
    get_user.email_verification_token !== providedToken
  ) {
    return sendExpiredVerificationResponse(
      req,
      res,
      frontBaseUrl,
      "This verification link has expired or is no longer valid."
    );
  }

  if (
    get_user.email_verification_expires_at &&
    Date.now() > new Date(get_user.email_verification_expires_at).getTime()
  ) {
    await Users.updateOne(
      { id: id },
      {
        email_verification_token: null,
        email_verification_expires_at: null,
      }
    );
    return sendExpiredVerificationResponse(
      req,
      res,
      frontBaseUrl,
      "This verification link has expired. Please request a new verification email."
    );
  }

  const update_user = await Users.updateOne(
    {
      id: id,
      isVerified: { "!=": "Y" },
      email_verification_token: providedToken,
    },
    {
      isVerified: "Y",
      email_verification_token: null,
      email_verification_expires_at: null,
      token_invalidated_at: new Date(),
    }
  );
  if (!update_user) {
    return sendExpiredVerificationResponse(
      req,
      res,
      frontBaseUrl,
      "This verification link has already been used and has expired."
    );
  }

  if (
    ["brand", "affiliate", "operator", "analyzer", "publisher", "staff"].includes(
      update_user.role
    )
  ) {
    return res.redirect(`${frontBaseUrl}/dashboard?id=${get_user.id}`);
  }
  if (update_user.role == "team") {
    return res.redirect(`${frontBaseUrl}?id=${get_user.id}`);
  }
  if (update_user.role == "customer") {
    return res.redirect(`${frontBaseUrl}/marketplace`);
  }
  return res.redirect(`${frontBaseUrl}`);
}

function hasCompletedRequiredTenantProfile(user) {
  if (!user) return false;
  const hasName = !!(user.fullName || user.firstName);
  const hasEmail = !!user.email;
  const hasPhone = !!(user.mobileNo || user.phone);
  const hasLocation = !!(user.address && user.country && user.city);
  return hasName && hasEmail && hasPhone && hasLocation;
}

function getAffiliateMissingProfileFields(user) {
  if (!user || typeof user !== "object") {
    return ["name", "email", "mobileNo", "address", "country", "city", "affiliate_type"];
  }
  const cleanStr = (val) => (typeof val === "string" ? val.trim() : val ? String(val).trim() : "");
  const missing = [];
  if (!cleanStr(user.fullName) && !cleanStr(user.firstName)) missing.push("name");
  if (!cleanStr(user.email)) missing.push("email");
  if (!cleanStr(user.mobileNo) && !cleanStr(user.phone) && !cleanStr(user.work_phone)) missing.push("mobileNo");
  if (!cleanStr(user.address)) missing.push("address");
  if (!cleanStr(user.country)) missing.push("country");
  if (!cleanStr(user.city)) missing.push("city");
  if (!cleanStr(user.affiliate_type)) missing.push("affiliate_type");
  return missing;
}

function hasCompletedAffiliateProfile(user) {
  return getAffiliateMissingProfileFields(user).length === 0;
}

function attachAffiliateProfileStatus(user) {
  if (!user || typeof user !== "object") return user;
  if (String(user.role || "").toLowerCase() === "affiliate") {
    const missing = getAffiliateMissingProfileFields(user);
    user.profile_completed = missing.length === 0;
    user.missing_profile_fields = missing;
  }
  return user;
}

function generateUserNameFromJSON(data) {
  if (!data || typeof data !== "object") return "";

  const fullName = data.fullName || "";
  const number = data.number || "";

  if (!fullName) return "";

  const baseName = fullName.toLowerCase().replace(/[^a-z0-9]/g, "");

  return `${baseName}${number}`;
}

function string_ids_toObjectIds_array(string) {
  // console.log(string, "string");
  if (string) {
    let string_arr = string.split(",");
    let string_arr2 = [];
    for (let item of string_arr) {
      string_arr2.push(new ObjectId(item));
    }
    return string_arr2;
  }
  return [];
}

function generatePassword() {
  // action are perform to generate VeificationCode for user
  var length = 4;
  var charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  var retVal = "";

  for (var i = 0, n = charset.length; i < length; ++i) {
    retVal += charset.charAt(Math.floor(Math.random() * n));
  }

  var lowercase = "abcdefghijklmnopqrstuvwxyz";
  var lowercaseCharacterLength = 2;
  for (var i = 0, n = lowercase.length; i < lowercaseCharacterLength; ++i) {
    retVal += lowercase.charAt(Math.floor(Math.random() * n));
  }

  let specialCharacter = "@%$#&-!";
  let specialCharacterLength = 1;

  for (
    var i = 0, n = specialCharacter.length;
    i < specialCharacterLength;
    ++i
  ) {
    retVal += specialCharacter.charAt(Math.floor(Math.random() * n));
  }
  var numeric = "0123456789";
  var numericLength = 2;
  for (var i = 0, n = numeric.length; i < numericLength; ++i) {
    retVal += numeric.charAt(Math.floor(Math.random() * n));
  }
  return retVal;
}

generateRandom8DigitNumber = function () {
  const min = 10000000; // 8-digit number starts at 10000000
  const max = 99999999; // 8-digit number ends at 99999999
  return Math.floor(Math.random() * (max - min + 1)) + min;
};

// const findUniqueObjects = (arr, key) => {
//   const uniqueObjects = [];
//   const uniqueKeys = new Set();

//   for (const obj of arr) {
//     const keyValue = obj[key];

//     if (!uniqueKeys.has(keyValue)) {
//       uniqueKeys.add(keyValue);
//       uniqueObjects.push(obj);
//     }
//   }

//   return uniqueObjects;
// };

// function groupBy(array, key) {
//   return array.reduce((result, current) => {
//     (result[current[key]] = result[current[key]] || []).push(current);
//     return result;
//   }, {});
// }

module.exports = {
  /**
   *
   * @param {*} req
   * @param {*} res
   * @returns
   * @description Used to register User
   */

  registerBrandWithPlan: async (req, res) => {
    try {
      let validation_result =
        await Validations.UserValidations.registerBrandWithPlan(req, res);

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let { firstName, lastName, fullName, email, brand_name, role } = req.body;
      let data = {
        plan_id: req.body.plan_id,
        special_plan_id: req.body.special_plan_id,
        network_plan_amount: req.body.network_plan_amount,
        managed_services_plan_amount: req.body.managed_services_plan_amount,
        white_label_plan_amount: req.body.white_label_plan_amount || 0,
        interval: req.body.interval,
        interval_count: req.body.interval_count,
        isSpecial: req.body.isSpecial,
        promoId: req.body.promoId,
      };
      [
        "plan_id",
        "special_plan_id",
        "network_plan_amount",
        "managed_services_plan_amount",
        "white_label_plan_amount",
        "interval",
        "interval_count",
        "isSpecial",
        "promoId",
      ].forEach((e) => delete req.body[e]);
      if (req.body.firstName) {
        req.body.firstName = firstName.toLowerCase();
      }

      if (req.body.lastName) {
        req.body.lastName = lastName.toLowerCase();
      }

      if (req.body.email) {
        req.body.email = email.toLowerCase();
      }
      normalizeAffiliatePaymentFields(req.body);

      if (req.body.brand_name) {
        req.body.brand_name = brand_name.toLowerCase();
      }

      let get_user = await Users.findOne({
        email: req.body.email.toLowerCase(),
        isDeleted: false,
      });
      if (get_user) {
        throw constants.user.EMAIL_EXIST;
      }

      if (req.body.firstName && req.body.lastName) {
        req.body["fullName"] = `${req.body.firstName} ${req.body.lastName}`;
      } else if (req.body.fullName) {
        req.body["firstName"] = req.body.fullName;
      }

      req.body.isVerified = "Y";
      //----------saving location------------//
      // if (req.body.lat && req.body.lng) {
      //   req.body.lat = Number(req.body.lat);
      //   req.body.lng = Number(req.body.lng);
      //   if ((req.body.lat >= -90 && req.body.lat <= 90) && (req.body.lat >= -180 && req.body.lat <= 180)) {
      //     req.body.location = {
      //       type: "Point",
      //       coordinates: [req.body.lng, req.body.lat]
      //     }
      //   } else {
      //     throw constants.COMMON.INVALID_COORDINATES;
      //   }
      // }
      //----------saving location------------//
      req.body.my_code = Services.Referral.generate_referal_code();
      // if (["affiliate"].includes(role)) {
      //   let default_affiliate_group = await AffiliateManagement.findOne({ isDefaultAffiliateGroup: true, isDeleted: false, status: "active" });
      //   if (default_affiliate_group) {
      //     req.body.affiliate_group = default_affiliate_group.id;
      //   }
      // }

      let add_user = await Users.create(req.body).fetch();
      if (add_user) {
        if (req.body.email) {
          let get_invites = await Invite.findOne({
            email: req.body.email.toLowerCase(),
            isDeleted: false,
          });
          if (get_invites) {
            let update_user = await Invite.updateOne(
              { id: get_invites.id },
              { invite_status: "onboard" }
            );
          }
        }
        await Emails.OnboardingEmails.brandVerifyLink({
          email: add_user.email,
          fullName: add_user.fullName,
          id: add_user.id,
        });

        //Create checkout link for this brand

        var find_plan = await SubscriptionPlans.findOne({
          id: data.plan_id,
          isDeleted: false,
          status: "active",
        });
        //   if (req.body.promoId) {
        //     let findPromo = await db.promocode.findOne({
        //       coupon_stripe_code: req.body.promoId,isDeleted:false
        //     });
        //     if (findPromo.amount && findPromo.amount > req.body.amount) {
        //       return res.status(400).json({
        //         success: false,
        //         message:"Coupon amount exceeds the plan amount."
        //       });
        //     }
        //   }
        if (!find_plan) {
          return res
            .status(404)
            .json({ message: "Plan not found!", success: false });
        }

        if (
          data.network_plan_amount === 0 &&
          data.managed_services_plan_amount === 0 &&
          data.white_label_plan_amount === 0
        ) {
          let get_existing_subscription = await Subscriptions.findOne({
            user_id: add_user.id,
            status: "active",
          });

          if (
            get_existing_subscription &&
            get_existing_subscription.stripe_subscription_id
          ) {
            let get_stripe_existing_subscription =
              await Services.StripeServices.retrieve_subscrition({
                stripe_subscription_id:
                  get_existing_subscription.stripe_subscription_id,
              });

            if (get_stripe_existing_subscription) {
              let delete_old_subscription =
                await Services.StripeServices.delete_subscription({
                  stripe_subscription_id:
                    get_existing_subscription.stripe_subscription_id,
                });

              if (
                delete_old_subscription &&
                delete_old_subscription.status == "canceled"
              ) {
                let updated_payload = {
                  status: "cancelled",
                };
                if (get_existing_subscription.valid_upto >= new Date()) {
                  updated_payload.status = "inactive";
                }

                let updateSubscription = await Subscriptions.updateOne(
                  { id: get_existing_subscription.id },
                  updated_payload
                );

                if (
                  updateSubscription &&
                  (updateSubscription.status == "cancelled" ||
                    updateSubscription.status == "inactive")
                ) {
                  await Users.updateOne({ id: add_user.id }).set({
                    plan_id: null,
                    special_plan_id: null,
                    isPayment: false,
                  });
                }
              }
            }
          } else if (get_existing_subscription) {
            //cancel existing subscription
            let updateSubscription = await Subscriptions.updateOne({
              id: get_existing_subscription.id,
              status: "active",
            }).set({ status: "cancelled" });
            await Users.updateOne({ id: add_user.id }).set({
              plan_id: null,
              special_plan_id: null,
              isPayment: false,
            });
          }
          let currentDate = new Date();
          currentDate.setDate(
            currentDate.getDate() + Number(data.interval_count) * 30
          );
          //set current subscription as active
          let subscriptionPayload = {
            user_id: add_user.id,
            stripe_subscription_id: "",
            subscription_plan_id: data.plan_id,
            status: "active",
            amount: 0,
            network_plan_amount: 0,
            managed_services_plan_amount: 0,
            white_label_plan_amount: 0,
            interval: data.interval,
            interval_count: data.interval_count,
            valid_upto: currentDate,
            special_plan_id: null,
            addedBy: add_user.id,
            updatedBy: add_user.id,
          };
          // console.log(subscriptionPayload);
          let subscription = await Subscriptions.create(
            subscriptionPayload
          ).fetch();
          let user = await Users.updateOne({ id: add_user.id }).set({
            plan_id: subscription.subscription_plan_id,
            special_plan_id: subscription.special_plan_id,
            isPayment: true,
          });
          return res.status(200).json({
            success: true,
            code: 200,
            message: "Registration successful!",
          });
        }

        let product1 = await stripe.products.create({
          name: find_plan.name,
        });

        let price1 = await stripe.prices.create({
          product: product1.id,
          unit_amount: (Number(data.network_plan_amount) || Number(data.white_label_plan_amount)) * 100,
          currency: "usd",
          recurring: {
            interval: "month",
            interval_count: data.interval_count ? data.interval_count : 1,
          },
        });

        if (req.body.isSpecial == true) {
          let special_plan = await SubscriptionPlans.findOne({
            id: data.special_plan_id,
            isDeleted: false,
          });
          let product2 = await stripe.products.create({
            name: special_plan?.name,
          });

          let price2 = await stripe.prices.create({
            product: product2.id,
            unit_amount: Number(data.managed_services_plan_amount) * 100,
            currency: "usd",
            recurring: {
              interval: "month",
              interval_count: data.interval_count ? data.interval_count : 1,
            },
          });
          // console.log(price, "++price");
          // itm.stripe_price_id = price.id;

          let line_items = [
            {
              price: price1.id ? price1.id : "",
              quantity: 1,
            },
            {
              price: price2.id ? price2.id : "",
              quantity: 1,
            },
          ];
          // console.log(
          //   find_plan.id,
          //   req.identity.id,
          //   transaction_payload.plan_id,
          //   req.body.specialAmount,
          //   req.body.interval_count,
          //   "++++++"
          // );

          var create_sessions = await Services.StripeServices.one_time_payment({
            line_items: line_items,

            email: email,
            metadata: {
              plan_id: data.plan_id,
              special_plan_id: data.special_plan_id,
              user_id: String(add_user.id),
              network_plan_amount: data.network_plan_amount,
              managed_services_plan_amount: data.managed_services_plan_amount,
              white_label_plan_amount: data.white_label_plan_amount,
              interval_count: data.interval_count,
              promoId: data.promoId ? data.promoId : "",
            },
            subscription_data: {
              metadata: {
                plan_id: data.plan_id,
                special_plan_id: data.special_plan_id,
                user_id: String(add_user.id),
                network_plan_amount: data.network_plan_amount,
                managed_services_plan_amount: data.managed_services_plan_amount,
                white_label_plan_amount: data.white_label_plan_amount,
                interval_count: data.interval_count,
                interval: data.interval,
                promoId: data.promoId ? data.promoId : "",
              },
            },
            discounts: data.promoId ? [{ coupon: data.promoId }] : [],
            // trial_period_days: find_plan.trial_period_days
            //   ? find_plan.trial_period_days
            //   : 0,
          });

          if (create_sessions) {
            let Data = {
              url: create_sessions.url,
            };

            await Users.updateOne(
              { id: add_user.id },
              {
                isSpecialPlanInclude: true,
                totalSpecialAmount: req.body.specialAmount,
              }
            );
            return res.status(200).json({
              success: true,
              code: 200,
              data: Data,
            });
          }
        } else {
          let get_admin = await Services.UserServices.get_users_with_role([
            "admin",
          ]);
          let line_items = [
            {
              price: price1.id ? price1.id : "",
              quantity: 1,
            },
          ];
          let create_session = await Services.StripeServices.one_time_payment({
            line_items: line_items,
            email: email,
            metadata: {
              plan_id: data.plan_id,
              special_plan_id: data.special_plan_id,
              user_id: String(add_user.id),
              network_plan_amount: data.network_plan_amount,
              managed_services_plan_amount: 0,
              white_label_plan_amount: data.white_label_plan_amount,
              interval_count: data.interval_count,
              promoId: data.promoId ? data.promoId : "",
            },
            subscription_data: {
              metadata: {
                plan_id: data.plan_id,
                special_plan_id: data.special_plan_id,
                user_id: String(add_user.id),
                network_plan_amount: data.network_plan_amount,
                managed_services_plan_amount: data.managed_services_plan_amount,
                white_label_plan_amount: data.white_label_plan_amount,
                interval_count: data.interval_count,
                interval: data.interval,
                promoId: data.promoId ? data.promoId : "",
              },
            },
            discounts: data.promoId ? [{ coupon: data.promoId }] : [],
            // trial_period_days: find_plan.trial_period_days
            //   ? find_plan.trial_period_days
            //   : 0,
          });

          // console.log(discounts,"++++++++++++++++++")

          if (create_session) {
            let resData = {
              url: create_session.url,
            };
            return res.status(200).json({
              success: true,
              code: 200,
              data: resData,
            });
          }
        }
      }
    } catch (err) {
      return response.failed(null, `${err}`, req, res);
    }
  },

  register: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.register(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let { firstName, lastName, fullName, email, brand_name, role } = req.body;
      if (req.body.firstName) {
        req.body.firstName = firstName.toLowerCase();
      }

      if (req.body.lastName) {
        req.body.lastName = lastName.toLowerCase();
      }

      if (req.body.email) {
        req.body.email = email.toLowerCase();
      }
      normalizeAffiliatePaymentFields(req.body);

      if (req.body.brand_name) {
        req.body.brand_name = brand_name.toLowerCase();
      }

      let get_user = await Users.findOne({
        email: req.body.email.toLowerCase(),
        isDeleted: false,
      });
      let updated_new_user
      if (get_user) {
        const chat_user = await Users.findOne({email: req.body.email.toLowerCase(),isDeleted: false,chat_user:true})
        if(chat_user){
          updated_new_user = await Users.updateOne({id:chat_user.id},req.body)
        }else{
          throw constants.user.EMAIL_EXIST;
        }
      }

      if (req.body.firstName && req.body.lastName) {
        req.body["fullName"] = `${req.body.firstName} ${req.body.lastName}`;
      } else if (req.body.fullName) {
        req.body["firstName"] = req.body.fullName;
      }

      if (role == "brand") {
        req.body.isVerified = "Y";
      }
      if (role === "affiliate") {
        const affComplete = hasCompletedAffiliateProfile(req.body);
        req.body.profile_completed = affComplete;
        if (!affComplete) {
          req.body.request_status = "pending";
        }
      }
      if (req.tenant && req.tenant.subdomain && !req.body.sub_domain) {
        req.body.sub_domain = req.tenant.subdomain;
      }
      //----------saving location------------//
      // if (req.body.lat && req.body.lng) {
      //   req.body.lat = Number(req.body.lat);
      //   req.body.lng = Number(req.body.lng);
      //   if ((req.body.lat >= -90 && req.body.lat <= 90) && (req.body.lat >= -180 && req.body.lat <= 180)) {
      //     req.body.location = {
      //       type: "Point",
      //       coordinates: [req.body.lng, req.body.lat]
      //     }
      //   } else {
      //     throw constants.COMMON.INVALID_COORDINATES;
      //   }
      // }
      //----------saving location------------//
      req.body.my_code = Services.Referral.generate_referal_code();
      // if (["affiliate"].includes(role)) {
      //   let default_affiliate_group = await AffiliateManagement.findOne({ isDefaultAffiliateGroup: true, isDeleted: false, status: "active" });
      //   if (default_affiliate_group) {
      //     req.body.affiliate_group = default_affiliate_group.id;
      //   }
      // }

      let add_user
      if(!updated_new_user){
        add_user = await Users.create(req.body).fetch();
      }else{
        add_user = updated_new_user
      }
      if (add_user) {
        if (req.body.email) {
          let get_invites = await Invite.findOne({
            email: req.body.email.toLowerCase(),
            isDeleted: false,
          });
          if (get_invites) {
            let update_user = await Invite.updateOne(
              { id: get_invites.id },
              { invite_status: "onboard" }
            );
          }
        }

        await Emails.OnboardingEmails.userVerifyLink({
          email: add_user.email,
          fullName: add_user.fullName,
          id: add_user.id,
          subdomain:
            (req.tenant && req.tenant.subdomain) || add_user.sub_domain || "",
        });

        return response.success(
          add_user,
          constants.user.SUCCESSFULLY_REGISTERED,
          req,
          res
        );
      }
    } catch (err) {
      console.log(err, "err");
      return response.failed(null, `${err}`, req, res);
    }
  },

  /**
   * @reqBody  : {email,password}
   * @param {*} res
   * @returns
   */
  adminSignin: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.adminSignin(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      if (req.tenant) {
        return await runAdminSignin(req, res, req.tenant);
      }

      const cleanEmail = String(req.body.email || "").toLowerCase().trim();
      const masterUser = await Users.findOne({
        email: cleanEmail,
        isDeleted: false,
        role: { in: ["admin", "team", "staff"] },
      });

      if (
        !masterUser ||
        !masterUser.password ||
        !bcrypt.compareSync(req.body.password, masterUser.password)
      ) {
        const tenantCtx = await findTenantForEmailSignin(cleanEmail, req);
        if (tenantCtx) {
          return await multiTenant.runWithTenant(
            {
              tenant: tenantCtx.tenant,
              dbName: tenantCtx.tenant.db_name,
              db: tenantCtx.tenantDb,
            },
            () => runAdminSignin(req, res, tenantCtx.tenant)
          );
        }
      }

      return await runAdminSignin(req, res, null);
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  /*
   *changePassword
   */
  changePassword: async function (req, res) {
    try {
      let validation_result = await Validations.UserValidations.changePassword(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let { newPassword, confirmPassword, currentPassword } = req.body;

      let query = {};
      query.id = req.identity.id;

      let get_user = await Users.findOne(query);
      if (!get_user) {
        throw constant.user.USER_NOT_FOUND;
      }

      if (!get_user.password) {
        throw constants.user.CURRENT_PASSWORD;
      }

      let isPasswordMatch = false;
      try {
        isPasswordMatch = bcrypt.compareSync(currentPassword, get_user.password);
      } catch (err) {
        throw constants.user.CURRENT_PASSWORD;
      }

      if (!isPasswordMatch) {
        throw constants.user.CURRENT_PASSWORD;
      }

      let encryptedPassword = bcrypt.hashSync(
        newPassword,
        bcrypt.genSaltSync(10)
      );
      let update_user = await Users.updateOne(
        { id: req.identity.id },
        { password: encryptedPassword }
      );

      if (update_user) {
        return response.success(
          null,
          constants.user.PASSWORD_CHANGED,
          req,
          res
        );
      }
      throw constants.COMMON.SERVER_ERROR;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  /**
   * SignIn api for brand and affiliate only.
   * @param {*} req
   * @param {*} res
   * @returns
   */

  userSignin: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.userSignin(
        req,
        res
      );
      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      if (req.tenant) {
        return await runUserSignin(req, res, req.tenant);
      }

      const cleanEmail = String(req.body.email || "").toLowerCase().trim();
      const masterUser = await Users.findOne({
        where: {
          email: cleanEmail,
          isDeleted: false,
          role: {
            in: [
              "brand",
              "affiliate",
              "team",
              "operator",
              "analyzer",
              "publisher",
              "users",
              "super_user",
              "staff",
              "white_lable",
            ],
          },
        },
      });

      if (
        !masterUser ||
        !masterUser.password ||
        !bcrypt.compareSync(req.body.password, masterUser.password)
      ) {
        const tenantCtx = await findTenantForEmailSignin(cleanEmail, req);
        if (tenantCtx) {
          return await multiTenant.runWithTenant(
            {
              tenant: tenantCtx.tenant,
              dbName: tenantCtx.tenant.db_name,
              db: tenantCtx.tenantDb,
            },
            () => runUserSignin(req, res, tenantCtx.tenant)
          );
        }
      }

      return await runUserSignin(req, res, null);
    } catch (error) {
      console.log(error);
      return response.failed(null, `${error}`, req, res);
    }
  },

  /**
   * Verify user email.
   * @param {*} req
   * @param {*} res
   * @returns
   */

  verifyUserEmail: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.verifyUserEmail(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      const { id, verificationCode } = req.body;
      let get_user = await Users.findOne({ id: id });
      if (get_user) {
        ensureAccountNotRejected(get_user, req.tenant);
        if (get_user.verificationCode) {
          if (get_user.verificationCode === verificationCode) {
            let update_user = await Users.updateOne(
              { id: id },
              {
                isVerified: "Y",
                verificationCode: null,
                last_login: new Date(),
              }
            );
            let token = jwt.sign(
              { user_id: get_user.id, firstName: get_user.firstName },
              {
                issuer: "upfilly",
                subject: get_user.email,
                audience: "upfilly",
              }
            );
            const refreshToken = jwt.sign(
              { user_id: get_user.id },
              { issuer: "refresh", subject: "user", audience: "upfilly" }
            );

            get_user.access_token = token;
            get_user.refresh_token = refreshToken;

            return response.success(
              get_user,
              constants.user.SUCCESSFULLY_LOGGEDIN,
              req,
              res
            );
          }

          throw constants.user.INVALID_VERIFICATION_CODE;
        }
        throw constants.user.INVALID_VERIFICATION_CODE;
      }

      throw constants.user.INVALID_ID;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  /**
   * Api for resend OTP
   * @param {*} req
   * @param {*} res
   * @returns
   */

  resendOtp: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.resendOtp(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }
      const { id } = req.body;
      let get_user = await Users.findOne({ id: id });
      if (get_user) {
        let get_otp = await Services.CommonServices.generateOTP();
        if (get_otp) {
          let update_otp = await Users.updateOne(
            { id: get_user.id },
            { verificationCode: get_otp, last_vc_updated_at: new Date() }
          );

          await Emails.OnboardingEmails.send_verification_code_for_mobile({
            email: get_user.email,
            id: get_user.id,
            verificationCode: get_otp,
          });

          return response.success(null, constants.user.OPT_SENT, req, res);
        }

        throw constants.COMMON.SERVER_ERROR;
        k;
      }

      throw constants.user.INVALID_ID;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  /*For Get User Details
   * Get Record from Login User Id
   */
  userDetails: async function (req, res) {
    var id = req.param("id");
    if (!id || typeof id == undefined) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "Id is required" },
      });
    }

    var userDetail = await Users.find({ where: { id: id } });

    let get_permission = await Permissions.findOne({ role: userDetail.role });

    if (get_permission) {
      userDetail.permission_detail = get_permission;
    }

    return res.status(200).json({
      success: true,
      code: 200,
      data: userDetail,
    });
  },

  /**
   * Get All Users.
   */
  // old lsiting not delete

  getAllAffiliateForBrand: async (req, res) => {
    console.log("brand");
    try {
      let page = req.param("page") || 1;
      let count = req.param("count") || 10;
      let {
        search,
        role,
        isDeleted,
        status,
        sortBy,
        lat,
        lng,
        isTrusted,
        isFeatured,
        createBybrand_id,
        start_date,
        end_date,
        affiliate_group_id,
        association_status,
        cat_type,
        affiliate_type,
        invite_status,
        sub_category_id,
        category_id,
        sub_child_category_id,
        addedBy,
        campaign_id,
      } = req.query;
      let skipNo = (Number(page) - 1) * Number(count);
      let query = { isDeleted: false };
      let newQuery = {};

      if (search) {
        search = Services.Utils.remove_special_char_exept_underscores(search);
        query.$or = [
          { fullName: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { affiliate_code: { $regex: search, $options: "i" } },
          { firstName: { $regex: search, $options: "i" } },
          { lastName: { $regex: search, $options: "i" } },
          { mobileNo: { $regex: search, $options: "i" } },
          { work_phone: { $regex: search, $options: "i" } },
        ];
      }

      let sortquery = {};

      if (sortBy && typeof sortBy === "string") {
        const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
        const field = rawField || "createdAt";
        const sortType = rawOrder?.toLowerCase() === "asc" ? 1 : -1;
        sortquery[field] = sortType;
      } else {
        sortquery = { updatedAt: -1 };
      }

      if (status) {
        query.status = status;
      }
      if (association_status) {
        query.association_status = association_status;
      }

      if (campaign_id) {
        query.campaign_id = new ObjectId(campaign_id);
      }
      if (role) {
        // console.log(role);
        query.role = role;
      } else {
        if (req.identity.role == "admin") {
          query.role = { $nin: ["admin"] };
        } else {
          query.role = { $nin: ["admin", "team", ""] };
        }
      }
      if (affiliate_type) {
        query.affiliate_type = affiliate_type;
      }

      if (isDeleted) {
        query.isDeleted = isDeleted === "true" ? true : false;
      }

      if (isTrusted) {
        query.isTrusted = isTrusted === "true" ? true : false;
      }

      if (isFeatured) {
        query.isFeatured = isFeatured === "true" ? true : false;
      }

      if (createBybrand_id) {
        query.createdByBrand = new ObjectId(createBybrand_id);
      }

      if (addedBy) {
        query.addedBy = new ObjectId(addedBy);
      }

      // if (category_id) {
      //   category_id = await Services.Utils.parseJsonArrayFilter(category_id);
      //   query.category_id = { $in: category_id };
      //   newQuery.category_id = { $in: category_id };

      // }

      // if (sub_child_category_id) {
      //   sub_child_category_id = await Services.Utils.parseJsonArrayFilter(
      //     sub_child_category_id
      //   );
      //   query.sub_child_category_id = { $in: sub_child_category_id };
      //   newQuery.sub_child_category_id = { $in: sub_child_category_id };

      // }

      // if (sub_category_id) {
      //   sub_category_id = await Services.Utils.parseJsonArrayFilter(
      //     sub_category_id
      //   );
      //   query.sub_category_id = { $in: sub_category_id };
      //   newQuery.sub_category_id = { $in: sub_category_id };

      // }
      const categoryOrConditions = [];

      if (category_id) {
        const categoryIds = await Services.Utils.parseJsonArrayFilter(
          category_id
        );
        categoryOrConditions.push({
          category_id: { $in: categoryIds },
        });
      }

      if (sub_category_id) {
        const subCategoryIds = await Services.Utils.parseJsonArrayFilter(
          sub_category_id
        );
        categoryOrConditions.push({
          sub_category_id: { $in: subCategoryIds },
        });
      }

      if (sub_child_category_id) {
        const subChildCategoryIds = await Services.Utils.parseJsonArrayFilter(
          sub_child_category_id
        );
        categoryOrConditions.push({
          sub_child_category_id: { $in: subChildCategoryIds },
        });
      }

      if (categoryOrConditions.length > 0) {
        query.$or = query.$or || [];
        query.$or.push(...categoryOrConditions);
      }

      if (cat_type) {
        cat_type = await Services.Utils.string_to_array(cat_type);
        query.cat_type = { $in: cat_type };
      }

      if (start_date && end_date) {
        const date = new Date(start_date);
        const endDate = new Date(end_date);
        // Set endDate to the end of the day for better inclusiveness
        endDate.setHours(23, 59, 59, 999);

        query.$and = [
          { createdAt: { $gte: date } },
          { createdAt: { $lte: endDate } },
        ];
      }

      if (affiliate_group_id) {
        query.affiliate_group = {
          $in: string_ids_toObjectIds_array(affiliate_group_id),
        };
      }
      if (invite_status) {
        query.invite_status = invite_status;
      }
      // if (role != "users") {
      //   query.addedBy = { $eq: null };
      // }
      // console.log("query", query);
      // console.log("req.query", req.query);

      console.log(req.identity.id);
      let pipeline = [
        {
          $lookup: {
            from: "affiliatemanagement",
            localField: "affiliate_group",
            foreignField: "_id",
            as: "affiliate_group_details",
          },
        },
        {
          $unwind: {
            path: "$affiliate_group_details",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $lookup: {
            from: "commoncategories",
            let: {
              category_ids: {
                $cond: {
                  if: { $isArray: "$category_id" },
                  then: {
                    $filter: {
                      input: {
                        $map: {
                          input: "$category_id",
                          as: "id",
                          in: {
                            $convert: {
                              input: "$$id",
                              to: "objectId",
                              onError: null,
                              onNull: null,
                            },
                          },
                        },
                      },
                      as: "cid",
                      cond: { $ne: ["$$cid", null] },
                    },
                  },
                  else: [],
                },
              },
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $in: ["$_id", "$$category_ids"] },
                      { $eq: ["$isDeleted", false] },
                    ],
                  },
                },
              },
              {
                $project: {
                  _id: 1,
                  name: 1,
                  cat_type: 1,
                },
              },
            ],
            as: "categoryDetails",
          },
        },
        {
          $lookup: {
            from: "commoncategories",
            let: {
              sub_category_ids: {
                $cond: {
                  if: { $isArray: "$sub_category_id" },
                  then: {
                    $filter: {
                      input: {
                        $map: {
                          input: "$sub_category_id",
                          as: "id",
                          in: {
                            $convert: {
                              input: "$$id",
                              to: "objectId",
                              onError: null,
                              onNull: null,
                            },
                          },
                        },
                      },
                      as: "cid",
                      cond: { $ne: ["$$cid", null] },
                    },
                  },
                  else: [],
                },
              },
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $in: ["$_id", "$$sub_category_ids"] },
                      { $eq: ["$isDeleted", false] },
                    ],
                  },
                },
              },
              {
                $project: {
                  _id: 1,
                  name: 1,
                },
              },
            ],
            as: "subCategoryDetails",
          },
        },
        {
          $lookup: {
            from: "subchildcategory",
            let: {
              sub_child_category_ids: {
                $cond: {
                  if: { $isArray: "$sub_child_category_id" },
                  then: {
                    $filter: {
                      input: {
                        $map: {
                          input: "$sub_child_category_id",
                          as: "id",
                          in: {
                            $convert: {
                              input: "$$id",
                              to: "objectId",
                              onError: null,
                              onNull: null,
                            },
                          },
                        },
                      },
                      as: "cid",
                      cond: { $ne: ["$$cid", null] },
                    },
                  },
                  else: [],
                },
              },
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $in: ["$_id", "$$sub_child_category_ids"] },
                      { $eq: ["$isDeleted", false] },
                    ],
                  },
                },
              },
              {
                $project: {
                  _id: 1,
                  name: 1,
                },
              },
            ],
            as: "subChildCategoryDetails",
          },
        },

        // {
        //   $lookup: {
        //     from: "affiliateinvite",
        //     let: {
        //       affiliate_id: "$_id",
        //       isDeleted: false,
        //       addedBy: new ObjectId(req.identity.id),
        //       brand_id: new ObjectId(req.identity.id),
        //     },
        //     // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
        //     pipeline: [
        //       {
        //         $match: {
        //           $expr: {
        //             $and: [
        //               { $eq: ["$addedBy", "$$addedBy"] },
        //               { $eq: ["$isDeleted", "$$isDeleted"] },
        //               { $eq: ["$affiliate_id", "$$affiliate_id"] },
        //               { $eq: ["$brand_id", "$$brand_id"] },
        //             ],
        //           },
        //         },
        //       },
        //     ],
        //     as: "invite_affiliate_details",
        //   },
        // },
        // {
        //   $unwind: {
        //     path: "$invite_affiliate_details",
        //     preserveNullAndEmptyArrays: true,
        //   },
        // },

        {
          $lookup: {
            from: "brandaffiliateassociation",
            let: {
              affiliate_id: "$_id",
              brand_id: new ObjectId(req.identity.id),
            },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$affiliate_id", "$$affiliate_id"] },
                      { $eq: ["$brand_id", "$$brand_id"] },
                      { $eq: ["$isDeleted", false] },
                    ],
                  },
                },
              },
              {
                $sort: {
                  createdAt: -1,
                },
              },
              {
                $project: { _id: 0, status: 1, campaign_id: 1 },
              },
            ],
            as: "associatedAffiliates",
          },
        },
        {
          $addFields: {
            association_status: {
              $switch: {
                branches: [
                  // If any accepted exists
                  {
                    case: {
                      $gt: [
                        {
                          $size: {
                            $filter: {
                              input: "$associatedAffiliates",
                              as: "assoc",
                              cond: { $eq: ["$$assoc.status", "accepted"] },
                            },
                          },
                        },
                        0,
                      ],
                    },
                    then: "accepted",
                  },
                  // Else if any rejected exists
                  {
                    case: {
                      $gt: [
                        {
                          $size: {
                            $filter: {
                              input: "$associatedAffiliates",
                              as: "assoc",
                              cond: { $eq: ["$$assoc.status", "rejected"] },
                            },
                          },
                        },
                        0,
                      ],
                    },
                    then: "rejected",
                  },
                  // Else if all are pending
                  {
                    case: {
                      $and: [
                        { $gt: [{ $size: "$associatedAffiliates" }, 0] }, // at least 1
                        {
                          $eq: [
                            {
                              $size: {
                                $filter: {
                                  input: "$associatedAffiliates",
                                  as: "assoc",
                                  cond: {
                                    $eq: ["$$assoc.status", "pending"],
                                  },
                                },
                              },
                            },
                            { $size: "$associatedAffiliates" }, // all are pending
                          ],
                        },
                      ],
                    },
                    then: "pending",
                  },
                ],
                default: "not_invite", // if no data
              },
            },
          },
        },
        //   {
        //   $lookup: {
        //     from: "campaign",
        //     localField: "associatedAffiliates.campaign_id",
        //     foreignField: "_id",
        //     as: "campaign_details",
        //   },
        // },
        // {
        //   $unwind: {
        //     path: "$campaign_details",
        //     preserveNullAndEmptyArrays: true,
        //   },
        // },
        {
          $addFields: {
            acceptedCampaignIds: {
              $map: {
                input: {
                  $filter: {
                    input: "$associatedAffiliates",
                    as: "assoc",
                    cond: { $eq: ["$$assoc.status", "accepted"] },
                  },
                },
                as: "acceptedAssoc",
                in: "$$acceptedAssoc.campaign_id",
              },
            },
          },
        },
        {
          $addFields: {
            acceptedAssoc: {
              $first: {
                $filter: {
                  input: "$associatedAffiliates",
                  as: "assoc",
                  cond: { $eq: ["$$assoc.status", "accepted"] },
                },
              },
            },
          },
        },
        {
          $lookup: {
            from: "campaign",
            let: { campaignId: "$acceptedAssoc.campaign_id" },
            pipeline: [
              { $match: { $expr: { $eq: ["$_id", "$$campaignId"] } } },
              { $project: { _id: 1, name: 1 } },
            ],
            as: "campaign_details",
          },
        },
        {
          $unwind: {
            path: "$campaign_details",
            preserveNullAndEmptyArrays: true,
          },
        },
      ];

      let projection = {
        $project: {
          id: "$_id",
          termandconditon: "$termandconditon",
          job_title: "$job_title",
          firstName: "$firstName",
          lastName: "$lastName",
          fullName: { $toLower: "$fullName" },
          email: "$email",
          role: "$role",
          company_url: "$company_url",
          billing_email: "$billing_email",
          image: "$image",
          taxId: "$taxId",
          logo: "$logo",
          company_name: "$company_name",
          company_registration_number: "$company_registration_number",
          address: "$address",
          industry: "$industry",
          sub_domain: "$sub_domain",
          request_status:"$request_status",
          tracking_hostname: "$tracking_hostname",
          white_label_address: "$white_label_address",
          white_label_progress: "$white_label_progress",
          stripe_key: "$stripe_key",
          stripe_environment: "$stripe_environment",
          stripe_currency: "$stripe_currency",
          stripe_statement_descriptor: "$stripe_statement_descriptor",
          country: "$country",
          mobileNo: "$mobileNo",
          work_phone: "$work_phone",
          affiliate_code: "$affiliate_code",
          affiliate_type: "$affiliate_type",
          social_media_platforms: "$social_media_platforms",
          createdByBrand: "$createdByBrand",
          affiliate_group: "$affiliate_group",
          affiliate_group_name: "$affiliate_group_details.group_name",
          invite_affiliate_details: "$invite_affiliate_details",
          invite_status: {
            $cond: [
              { $ifNull: ["$invite_affiliate_details.status", false] },
              "$invite_affiliate_details.status",
              "not_invited",
            ],
          },
          campaign_details: {
            _id: "$campaign_details._id",
            name: "$campaign_details.name",
          },
          invite_affiliate_details_status: "$invite_affiliate_details.status",
          status: "$status",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
          isDeleted: "$isDeleted",
          addedBy: "$addedBy",
          location: "$location",
          isFeatured: "$isFeatured",
          isTrusted: "$isTrusted",
          category_id: "$category_id",
          categoryDetails: "$categoryDetails",
          subCategoryDetails: "$subCategoryDetails",
          subChildCategoryDetails: "$subChildCategoryDetails",
          sub_category_id: "$sub_category_id",
          sub_child_category_id: "$sub_child_category_id",
          propertyType: "$propertyType",
          timezone: "$timezone",
          association_status: "$association_status",
          affiliates_active_count: 1,
          campaign_id: "$campaign_details._id",
          logo1 : "$logo1",
          affiliateSignupText : "$affiliateSignupText",
          payout_amount : "$payout_amount",
          affiliate_payment_method: "$affiliate_payment_method",
          bank_details: "$bank_details",
          paypal_details: "$paypal_details",

        },
      };
      pipeline.push(projection);
      // pipeline.push({
      //   $addFields: {
      //     finalStatus: {
      //       $cond: {
      //         if: {
      //           $or: [
      //             {
      //               $eq: [
      //                 { $toLower: "$invite_affiliate_details.status" },
      //                 "accepted",
      //               ],
      //             },
      //             {
      //               $eq: [
      //                 { $toLower: "$affiliate_group_details.status" },
      //                 "active",
      //               ],
      //             },
      //             {
      //               $gt: [
      //                 {
      //                   $size: {
      //                     $filter: {
      //                       input: "$associatedAffiliates",
      //                       as: "assoc",
      //                       cond: { $eq: ["$$assoc.status", "accepted"] },
      //                     },
      //                   },
      //                 },
      //                 0,
      //               ],
      //             },
      //           ],
      //         },
      //         then: "accepted",
      //         else: "not_accepted",
      //       },
      //     },
      //   },
      // });
      // pipeline.push({
      //   $match: { finalStatus: "accepted" },
      // });

      pipeline.push({
        $match: query,
      });
      pipeline.push({
        $match: newQuery,
      });
      pipeline.push({
        $sort: sortquery,
      });
      if (lat && lng) {
        pipeline.unshift({
          $geoNear: {
            near: { type: "Point", coordinates: [Number(lng), Number(lat)] },
            distanceField: "dist.calculated",
            maxDistance: 200 * 1000, // in km to meter
            distanceMultiplier: 1 / 1000, // in km
            query: { isDeleted: false },
            spherical: true,
          },
        });
      }
      let totalResult = await db
        .collection("users")
        .aggregate(pipeline)
        .toArray();
      pipeline.push({
        $skip: Number(skipNo),
      });
      pipeline.push({
        $limit: Number(count),
      });

      let result = await db.collection("users").aggregate(pipeline).toArray();
      let resData = {
        total: totalResult ? totalResult.length : 0,
        data: result ? result : [],
      };
      if (!req.param("page") && !req.param("count")) {
        resData.data = totalResult ? totalResult : [];
      }

      await hydrateAffiliateCategoryDetailsFromMaster(resData.data);

      // for (let itm of result) {
      //   const data = await BrandAffiliateAssociation.find({
      //     affiliate_id: String(itm.id),
      //     brand_id: req.identity.id,
      //     isDeleted: false,
      //   });

      //   if (!data || data.length === 0) {
      //     itm.status = "pending"; // default when no association exists
      //     continue;
      //   }

      //   // Check priority
      //   if (data.some(d => d.status === "accepted")) {
      //     itm.status = "accepted";
      //   } else if (data.some(d => d.status === "rejected")) {
      //     itm.status = "rejected";
      //   } else {
      //     itm.status = "pending";
      //   }
      // }

      return response.success(resData, constants.user.FETCH, req, res);
    } catch (error) {
      console.log(error, "---err");
      return response.failed(null, `${error}`, req, res);
    }
  },

  getAllBrandForAffiliate: async (req, res) => {
    try {
      let page = req.param("page") || 1;
      let count = req.param("count") || 10;
      let {
        search,
        role,
        isDeleted,
        status,
        sortBy,
        lat,
        lng,
        isTrusted,
        isFeatured,
        createBybrand_id,
        start_date,
        end_date,
        affiliate_group_id,
        cat_type,
        affiliate_type,
        invite_status,
        sub_category_id,
        category_id,
        sub_child_category_id,
        addedBy,
        request_status,
        category_type,
      } = req.query;
      let skipNo = (Number(page) - 1) * Number(count);
      let query = { isDeleted: false };

      if (search) {
        search = Services.Utils.remove_special_char_exept_underscores(search);
        query.$or = [
          { fullName: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { affiliate_code: { $regex: search, $options: "i" } },
          { firstName: { $regex: search, $options: "i" } },
          { lastName: { $regex: search, $options: "i" } },
          { mobileNo: { $regex: search, $options: "i" } },
          { work_phone: { $regex: search, $options: "i" } },
        ];
      }

      let sortquery = {};

      if (sortBy) {
        let typeArr = [];
        typeArr = sortBy.split(" ");
        let sortType = typeArr[1];
        let field = typeArr[0];
        sortquery[field ? field : "createdAt"] = sortType
          ? sortType == "desc"
            ? -1
            : 1
          : -1;
      } else {
        sortquery = { updatedAt: -1 };
      }

      if (status) {
        query.status = status;
      }

      if (invite_status) {
        query.invite_status = invite_status;
      }
      if (role) {
        // console.log(role);
        query.role = role;
      } else {
        if (req.identity.role == "admin") {
          query.role = { $nin: ["admin"] };
        } else {
          query.role = { $nin: ["admin", "team", ""] };
        }
      }
      if (affiliate_type) {
        query.affiliate_type = affiliate_type;
      }

      if (isDeleted) {
        query.isDeleted = isDeleted
          ? isDeleted === "true"
          : true
          ? isDeleted
          : false;
      }

      if (isTrusted) {
        query.isTrusted = isTrusted
          ? isTrusted === "true"
          : true
          ? isTrusted
          : false;
      }

      if (isFeatured) {
        query.isFeatured = isFeatured
          ? isFeatured === "true"
          : true
          ? isFeatured
          : false;
      }

      if (createBybrand_id) {
        query.createdByBrand = new ObjectId(createBybrand_id);
      }

      if (addedBy) {
        query.addedBy = new ObjectId(addedBy);
      }
      if (sub_category_id) {
        // query.sub_category_id = new ObjectId(sub_category_id);
        sub_category_id = await Services.Utils.string_to_array(sub_category_id);
        query.sub_category_id = { $in: sub_category_id };
      }
      if (category_id) {
        category = await Services.Utils.string_to_array(category);
        query.category = { $in: category };
      }
      if (category_type) {
        category_type = await Services.Utils.string_to_array(category_type);
        query.category_type = { $in: category_type };
      }
      if (sub_child_category_id) {
        sub_child_category_id = await Services.Utils.string_to_array(
          sub_child_category_id
        );
        query.sub_child_category = { $in: sub_child_category_id };
      }

      // if (category_id) {
      //   query.category_id = new ObjectId(category_id);
      // }
      // if (sub_child_category_id) {
      //   query.sub_child_category_id = new ObjectId(sub_child_category_id);
      // }
      // if (sub_category_id) {
      //   query.sub_category_id = new ObjectId(sub_category_id);
      // }

      // if (cat_type) {
      //   query.cat_type = cat_type;
      // }

      if (start_date && end_date) {
        var date = new Date(start_date);
        date.setDate(date.getDate());
        var Enddate = new Date(end_date);
        Enddate.setDate(Enddate.getDate() + 1);
        query.$and = [
          { createdAt: { $gte: date } },
          { createdAt: { $lte: Enddate } },
        ];
      }

      if (affiliate_group_id) {
        query.affiliate_group = {
          $in: await string_ids_toObjectIds_array(affiliate_group_id),
        };
      }
      if (role != "users") {
        query.addedBy = { $eq: null };
      }

      if (request_status) {
        query.request_status = request_status;
      }
      console.log(req.identity.id, "=====dfd");
      let pipeline = [
        {
          $lookup: {
            from: "affiliatemanagement",
            localField: "affiliate_group",
            foreignField: "_id",
            as: "affiliate_group_details",
          },
        },
        {
          $unwind: {
            path: "$affiliate_group_details",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $lookup: {
            from: "commoncategories",
            localField: "category_id",
            foreignField: "_id",
            as: "categories_details",
          },
        },
        // {
        //   $unwind: {
        //     path: "$categories_details",
        //     preserveNullAndEmptyArrays: true,
        //   },
        // },
        {
          $lookup: {
            from: "affiliatebrandinvite",
            let: {
              affiliate_id: new ObjectId(req.identity.id),
              isDeleted: false,
              brand_id: "$_id",
            },
            // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$brand_id", "$$brand_id"] },
                      { $eq: ["$isDeleted", "$$isDeleted"] },
                      { $eq: ["$affiliate_id", "$$affiliate_id"] },
                    ],
                  },
                },
              },
            ],
            as: "invite_affiliate_details",
          },
        },
        {
          $unwind: {
            path: "$invite_affiliate_details",
            preserveNullAndEmptyArrays: true,
          },
        },
      ];

      let projection = {
        $project: {
          id: "$_id",
          termandconditon: "$termandconditon",
          job_title: "$job_title",
          firstName: "$firstName",
          lastName: "$lastName",
          fullName: "$fullName",
          email: "$email",
          role: "$role",
          company_url: "$company_url",
          billing_email: "$billing_email",
          image: "$image",
          logo: "$logo",
          company_name: "$company_name",
          company_registration_number: "$company_registration_number",
          address: "$address",
          taxId: "$taxId",
          country: "$country",
          industry: "$industry",
          sub_domain: "$sub_domain",
          tracking_hostname: "$tracking_hostname",
          white_label_address: "$white_label_address",
          white_label_progress: "$white_label_progress",
          stripe_key: "$stripe_key",
          stripe_environment: "$stripe_environment",
          stripe_currency: "$stripe_currency",
          stripe_statement_descriptor: "$stripe_statement_descriptor",
          mobileNo: "$mobileNo",
          work_phone: "$work_phone",
          affiliate_code: "$affiliate_code",
          affiliate_type: "$affiliate_type",
          social_media_platforms: "$social_media_platforms",
          createdByBrand: "$createdByBrand",
          affiliate_group: "$affiliate_group",
          affiliate_group_name: "$affiliate_group_details.group_name",
          invite_status: {
            $cond: [
              { $ifNull: ["$invite_affiliate_details.status", false] },
              "$invite_affiliate_details.status",
              "not_invited",
            ],
          },
          invite_affiliate_details: "$invite_affiliate_details",
          invite_affiliate_details_status: "$invite_affiliate_details.status",
          status: "$status",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
          isDeleted: "$isDeleted",
          addedBy: "$addedBy",
          location: "$location",
          isFeatured: "$isFeatured",
          isTrusted: "$isTrusted",
          category_id: "$category_id",
          // cat_type: "$categories_details.cat_type",
          category_type: "$category_type",
          sub_category_id: "$sub_category_id",
          sub_child_category_id: "$sub_child_category_id",
          request_status: "$request_status",
          profile_completed: {
            $cond: [
              { $eq: ["$role", "affiliate"] },
              {
                $and: [
                  {
                    $or: [
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$fullName", ""] } } } }, 0] },
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$firstName", ""] } } } }, 0] },
                    ],
                  },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$email", ""] } } } }, 0] },
                  {
                    $or: [
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$mobileNo", ""] } } } }, 0] },
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$phone", ""] } } } }, 0] },
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$work_phone", ""] } } } }, 0] },
                    ],
                  },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$address", ""] } } } }, 0] },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$country", ""] } } } }, 0] },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$city", ""] } } } }, 0] },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$affiliate_type", ""] } } } }, 0] },
                ],
              },
              { $ifNull: ["$profile_completed", false] },
            ],
          },
          logo1 : "$logo1",
          affiliateSignupText : "$affiliateSignupText",
          payout_amount : "$payout_amount",
          affiliate_payment_method: "$affiliate_payment_method",
          bank_details: "$bank_details",
          paypal_details: "$paypal_details",
        },
      };
      pipeline.push(projection);
      pipeline.push({
        $match: query,
      });
      pipeline.push({
        $sort: sortquery,
      });
      if (lat && lng) {
        pipeline.unshift({
          $geoNear: {
            near: { type: "Point", coordinates: [Number(lng), Number(lat)] },
            distanceField: "dist.calculated",
            maxDistance: 200 * 1000, // in km to meter
            distanceMultiplier: 1 / 1000, // in km
            query: { isDeleted: false },
            spherical: true,
          },
        });
      }
      console.log(query);
      let totalResult = await db
        .collection("users")
        .aggregate(pipeline)
        .toArray();
      pipeline.push({
        $skip: Number(skipNo),
      });
      pipeline.push({
        $limit: Number(count),
      });

      let result = await db.collection("users").aggregate(pipeline).toArray();
      let resData = {
        total: totalResult ? totalResult.length : 0,
        data: result ? result : [],
      };
      if (!req.param("page") && !req.param("count")) {
        resData.data = totalResult ? totalResult : [];
      }

      await hydrateAffiliateCategoryDetailsFromMaster(resData.data);
      return response.success(resData, constants.user.FETCHED_ALL, req, res);
    } catch (error) {
      // console.log(error, "---err");
      return response.failed(null, `${error}`, req, res);
    }
  },

  /**
   * Api for Invited users
   */

  getAllInvitedUsers: async (req, res) => {
    try {
      let page = req.param("page") || 1;
      let count = req.param("count") || 10;
      let {
        search,
        role,
        isDeleted,
        status,
        sortBy,
        lat,
        lng,
        start_date,
        end_date,
        affiliate_group_id,
        three_role,
        affiliate_type,
        invite_status,
      } = req.query;
      let skipNo = (Number(page) - 1) * Number(count);
      let query = { isDeleted: false };

      if (search) {
        search = Services.Utils.remove_special_char_exept_underscores(search);
        query.$or = [
          { fullName: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { affiliate_code: { $regex: search, $options: "i" } },
          { firstName: { $regex: search, $options: "i" } },
          { lastName: { $regex: search, $options: "i" } },
          { mobileNo: { $regex: search, $options: "i" } },
          { work_phone: { $regex: search, $options: "i" } },
        ];
      }

      // let sortquery = {};
      // if (sortBy) {
      //   let typeArr = [];
      //   typeArr = sortBy.split(" ");
      //   let sortType = typeArr[1];
      //   let field = typeArr[0];
      //   sortquery[field ? field : "createdAt"] = sortType
      //     ? sortType == "desc"
      //       ? -1
      //       : 1
      //     : -1;
      // } else {
      //   sortquery = { updatedAt: -1 };
      // }
      let sortquery = {};
      if (sortBy && typeof sortBy === "string") {
        const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
        const field = rawField || "createdAt";
        const sortType = rawOrder?.toLowerCase() === "asc" ? 1 : -1;
        sortquery[field] = sortType;
      } else {
        sortquery = { updatedAt: -1 };
      }

      if (role) {
        query.role = role;
      } else {
        query.role = { $nin: ["users", "brand"] };
      }

      if (status) {
        query.status = status;
      }
      if (invite_status) {
        query.invite_status = invite_status;
      }

      if (affiliate_type) {
        query.affiliate_type = affiliate_type;
      }

      if (isDeleted) {
        query.isDeleted = isDeleted
          ? isDeleted === "true"
          : true
          ? isDeleted
          : false;
      }

      query.addedBy = new ObjectId(req.identity.id);

      if (start_date && end_date) {
        var date = new Date(start_date);
        date.setDate(date.getDate());
        var Enddate = new Date(end_date);
        Enddate.setDate(Enddate.getDate() + 1);
        query.$and = [
          { createdAt: { $gte: date } },
          { createdAt: { $lte: Enddate } },
        ];
      }

      if (affiliate_group_id) {
        query.affiliate_group = {
          $in: await string_ids_toObjectIds_array(affiliate_group_id),
        };
      }

      let pipeline = [
        // {
        //   $lookup: {
        //     from: "affiliatemanagement",
        //     localField: "affiliate_group",
        //     foreignField: "_id",
        //     as: "affiliate_group_details"
        //   }
        // },
        // {
        //   $unwind: {
        //     path: '$affiliate_group_details',
        //     preserveNullAndEmptyArrays: true
        //   }
        // },
        // {
        //   $lookup:
        //   {
        //     from: "affiliateinvite",
        //     let: { affiliate_id: "$_id", isDeleted: false, addedBy: new ObjectId(req.identity.id) },
        //     // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
        //     pipeline: [
        //       {
        //         $match:
        //         {
        //           $expr:
        //           {
        //             $and:
        //               [
        //                 { $eq: ["$affiliate_id", "$$affiliate_id"] },
        //                 { $eq: ["$isDeleted", "$$isDeleted"] },
        //                 { $eq: ["$addedBy", "$$addedBy"] }
        //               ]
        //           }
        //         }
        //       }
        //     ],
        //     as: "invite_affiliate_details"
        //   }
        // },
        // {
        //   $unwind: {
        //     path: '$invite_affiliate_details',
        //     preserveNullAndEmptyArrays: true
        //   }
        // },
      ];

      let projection = {
        $project: {
          id: "$_id",
          termandconditon: "$termandconditon",
          job_title: "$job_title",
          firstName: "$firstName",
          lastName: "$lastName",
          fullName: "$fullName",
          email: "$email",
          role: "$role",
          image: "$image",
          logo: "$logo",
          company_name: "$company_name",
          company_registration_number: "$company_registration_number",
          address: "$address",
          taxId: "$taxId",
          country: "$country",
          company_url: "$company_url",
          billing_email: "$billing_email",
          mobileNo: "$mobileNo",
          industry: "$industry",
          sub_domain: "$sub_domain",
          tracking_hostname: "$tracking_hostname",
          white_label_address: "$white_label_address",
          white_label_progress: "$white_label_progress",
          stripe_key: "$stripe_key",
          stripe_environment: "$stripe_environment",
          stripe_currency: "$stripe_currency",
          stripe_statement_descriptor: "$stripe_statement_descriptor",
          work_phone: "$work_phone",
          affiliate_code: "$affiliate_code",
          affiliate_type: "$affiliate_type",
          social_media_platforms: "$social_media_platforms",
          createdByBrand: "$createdByBrand",
          affiliate_group: "$affiliate_group",
          affiliate_group_name: "$affiliate_group_details.group_name",
          invite_status: {
            $cond: [
              { $ifNull: ["$invite_affiliate_details.status", false] },
              "$invite_affiliate_details.status",
              "not_invited",
            ],
          },
          status: "$status",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
          isDeleted: "$isDeleted",
          addedBy: "$addedBy",
          location: "$location",
          userName: "$userName",
          logo1 : "$logo1",
          affiliateSignupText : "$affiliateSignupText",
          payout_amount : "$payout_amount",
          affiliate_payment_method: "$affiliate_payment_method",
          bank_details: "$bank_details",
          paypal_details: "$paypal_details",
        },
      };
      pipeline.push(projection);
      pipeline.push({
        $match: query,
      });
      pipeline.push({
        $sort: sortquery,
      });
      if (lat && lng) {
        pipeline.unshift({
          $geoNear: {
            near: { type: "Point", coordinates: [Number(lng), Number(lat)] },
            distanceField: "dist.calculated",
            maxDistance: 200 * 1000, // in km to meter
            distanceMultiplier: 1 / 1000, // in km
            query: { isDeleted: false },
            spherical: true,
          },
        });
      }
      let totalResult = await db
        .collection("users")
        .aggregate(pipeline)
        .toArray();
      pipeline.push({
        $skip: Number(skipNo),
      });
      pipeline.push({
        $limit: Number(count),
      });

      let result = await db.collection("users").aggregate(pipeline).toArray();
      let resData = {
        total: totalResult ? totalResult.length : 0,
        data: result ? result : [],
      };
      if (!req.param("page") && !req.param("count")) {
        resData.data = totalResult ? totalResult : [];
      }

      await hydrateAffiliateCategoryDetailsFromMaster(resData.data);
      return response.success(resData, constants.user.FETCHED_ALL, req, res);
    } catch (error) {
      // console.log(error, "---err");
      return response.failed(null, `${error}`, req, res);
    }
  },

  /*
   *For Check Email Address Exit or not
   */
  checkEmail: async function (req, res) {
    var email = req.param("email");
    if (!email || typeof email == undefined) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "Email is required" },
      });
    }
    Users.findOne({ email: email }).then((user) => {
      if (user) {
        return res.status(200).json({
          success: false,
          error: { code: 400, message: "Email already taken" },
        });
      } else {
        return res.status(200).json({
          success: true,
          code: 200,
          message: "you can use this email",
        });
      }
    });
  },

  userProfileData: (req, res, next) => {
    let query = {};
    query.id = req.identity.id;
    Users.findOne(query).exec((err, userDetail) => {
      if (err) {
        return res.status(400).json({
          success: false,
          error: { code: 400, message: "" + err },
        });
      } else {
        return res.status(200).json({
          success: true,
          code: 200,
          data: userDetail,
        });
      }
    });
  },

//   userDetail: async (req, res, next) => {
//   try {
//     let id = req.param("id");

//     let listOfOtherUsers = [];
//     let get_user = await Users.findOne({ id: id })
//       .populate("activeUser")
//       .populate("plan_id");

//     if (get_user) {
//       if (get_user.role === "brand" || get_user.role === "affiliate") {
//         let active_user = get_user;
        
//         // FIXED: Correct Waterline updateOne syntax
//         await Users.updateOne({ id: get_user.id }).set({ activeUser: id });
        
//         listOfOtherUsers = await InviteUsers.find({
//           addedBy: get_user.id,
//           isDeleted: false,
//         });
        
//         let current_user = {};
//         current_user.createdAt = get_user.createdAt;
//         current_user.updatedAt = get_user.updatedAt;
//         current_user.id = get_user.id;
//         current_user.firstName = get_user.firstName;
//         current_user.lastName = get_user.lastName;
//         current_user.email = get_user.email;
//         current_user.role = get_user.role;
//         current_user.isDeleted = get_user.isDeleted;
//         current_user.user_id = get_user.id;
//         current_user.addedBy = get_user.addedBy;
//         current_user.updatedBy = get_user.updatedBy;
        
//         get_user.listOfOtherUsers = listOfOtherUsers;
//         get_user.listOfOtherUsers.push(current_user);
        
//       } else {
//         // Handle sub-users (operator, analyzer, publisher, super_user)
//         let listOfUsers = await InviteUsers.find({
//           email: get_user.email,
//           isDeleted: false,
//         });
        
//         for (let otherUsers of listOfUsers) {
//           let parentUser = await Users.findOne({
//             id: otherUsers.addedBy,
//             isDeleted: false,
//           });
          
//           if (parentUser) {
//             let currentparentUser = {};
//             currentparentUser.createdAt = parentUser.createdAt;
//             currentparentUser.updatedAt = parentUser.updatedAt;
//             currentparentUser.id = parentUser.id;
//             currentparentUser.firstName = parentUser.firstName;
//             currentparentUser.lastName = parentUser.lastName;
//             currentparentUser.email = parentUser.email;
//             currentparentUser.role = parentUser.role;
//             currentparentUser.isDeleted = parentUser.isDeleted;
//             currentparentUser.user_id = parentUser.id;
//             currentparentUser.addedBy = parentUser.addedBy;
//             currentparentUser.updatedBy = parentUser.updatedBy;

//             listOfOtherUsers.push(currentparentUser);
//           }
//         }

//         let current_user = {};
//         current_user.createdAt = get_user.createdAt;
//         current_user.updatedAt = get_user.updatedAt;
//         current_user.id = get_user.id;
//         current_user.firstName = get_user.firstName;
//         current_user.lastName = get_user.lastName;
//         current_user.email = get_user.email;
//         current_user.role = get_user.role;
//         current_user.isDeleted = get_user.isDeleted;
//         current_user.user_id = get_user.id;
//         current_user.addedBy = get_user.addedBy;
//         current_user.updatedBy = get_user.updatedBy;

//         get_user.listOfOtherUsers = listOfOtherUsers ? listOfOtherUsers : [];
//         get_user.listOfOtherUsers.push(current_user);
//       }

//       let all_category = [];
//       let all_sub_category = [];
//       let all_sub_child_category = [];
      
//       // Get all categories
//       if (
//         get_user &&
//         get_user.category_id &&
//         get_user.category_id != "" &&
//         get_user.category_id.length > 0
//       ) {
//         for (let category of get_user.category_id) {
//           // FIXED: Remove .select() and get full object
//           let get_category = await CommonCategories.findOne({
//             id: category,
//           });
//           if (get_category) {
//             all_category.push({
//               id: get_category.id,
//               name: get_category.name
//             });
//           }
//         }
//       }

//       // Get sub categories
//       if (
//         get_user &&
//         get_user.sub_category_id &&
//         get_user.sub_category_id.length > 0
//       ) {
//         for (let category of get_user.sub_category_id) {
//           // FIXED: Remove .select() and get full object
//           let get_category = await CommonCategories.findOne({
//             id: category,
//           });
//           if (get_category) {
//             all_sub_category.push({
//               id: get_category.id,
//               name: get_category.name
//             });
//           }
//         }
//       }

//       // Get sub child categories
//       if (
//         get_user &&
//         get_user.sub_child_category_id &&
//         get_user.sub_child_category_id.length > 0
//       ) {
//         for (let category of get_user.sub_child_category_id) {
//           // FIXED: Remove .select() and get full object
//           let get_category = await SubChildCategory.findOne({
//             id: category,
//           });
//           if (get_category) {
//             all_sub_child_category.push({
//               id: get_category.id,
//               name: get_category.name
//             });
//           }
//         }
//       }

//       get_user.all_category = all_category;
//       get_user.all_sub_category = all_sub_category;
//       get_user.all_sub_child_category = all_sub_child_category;

//       // Get affiliate group details
//       if (
//         get_user &&
//         get_user.affiliate_group &&
//         get_user.affiliate_group != ""
//       ) {
//         let get_affiliate_group = await AffiliateManagement.findOne({
//           id: get_user.affiliate_group,
//         });
//         if (get_affiliate_group) {
//           get_user.affiliate_group_name = get_affiliate_group.group_name;
//         }
//       }

//       // Get brand details
//       if (
//         get_user &&
//         get_user.createdByBrand &&
//         get_user.createdByBrand != ""
//       ) {
//         let get_brand = await Users.findOne({ 
//           id: get_user.createdByBrand,
//           isDeleted: false 
//         });
//         if (get_brand) {
//           get_user.brand_name = get_brand.fullName;
//         }
//       }

//       // Get tax details
//       let get_tax = await Tax.findOne({ user_id: get_user.id });
//       if (get_tax) {
//         get_user.tax_detail = get_tax;
//       }

//       // Get permission details
//       let permission_query = {};

//       if (["affiliate", "brand", "staff", "white_lable"].includes(get_user.role)) {
//         permission_query.role = get_user.role;
//       } else if (
//         ["operator", "analyzer", "publisher", "super_user", "white_lable"].includes(
//           get_user.role
//         )
//       ) {
//         if (get_user.addedBy) {
//           let get_account_manager_detail = await Users.findOne({
//             id: get_user.addedBy,
//             isDeleted: false,
//           });
//           if (get_account_manager_detail && get_account_manager_detail.role) {
//             permission_query.role = get_user.role;
//             permission_query.account_manager = get_account_manager_detail.role;
//           }
//         }
//       }

//       if (get_user.role != "admin") {
//         let get_permission = await Permissions.findOne(permission_query);
//         if (get_permission) {
//           get_user.permission_detail = get_permission;
//         }
//       } else {
//         delete get_user.listOfOtherUsers;
//       }

//       // Get Stripe balance for admin
//       if (get_user.role === "admin") {
//         try {
//           let balance = await Services.StripeServices.retrieve_balance();
//           get_user.stripe_account_balance = balance.available[0].amount;
//           get_user.pending_balance = balance.pending[0].amount;
//         } catch (error) {
//           console.error("Error fetching Stripe balance:", error);
//           get_user.stripe_account_balance = 0;
//           get_user.pending_balance = 0;
//         }
//       }

//       // Get total campaigns for brand
//       if (get_user.role === "brand") {
//         get_user.total_campaign = await Campaign.count({
//           brand_id: id,
//           isDeleted: false,
//         });
//       }

//       return response.success(get_user, constants.user.FETCHED, req, res);
//     }
    
//     throw constants.user.INVALID_ID;
    
//   } catch (error) {
//     console.log(error, "====eer");
//     return response.failed(null, error.message || error, req, res);
//   }
// },

  userDetail: async (req, res, next) => {
    try {
      let id = req.param("id");
      if (!id) {
        throw constants.user.INVALID_ID;
      }

      const loadAndRespond = async (activeTenant) => {
        let listOfOtherUsers = [];
        let get_user = await Users.findOne({ id: id })
          .populate("activeUser")
          .populate("plan_id");

        if (!get_user) {
          return false;
        }

        if (get_user.addedBy) {
          let addedByData = await Users.findOne({ id: get_user.addedBy });
          get_user.addedByDetail = addedByData;
        }
        if (get_user.role === "brand" || get_user.role === "white_lable" || get_user.role === "affiliate") {
          await Users.updateOne({ id: get_user.id }, { activeUser: id });
          listOfOtherUsers = await InviteUsers.find({
            addedBy: get_user.id,
            isDeleted: false,
          });
          let current_user = {
            createdAt: get_user.createdAt,
            updatedAt: get_user.updatedAt,
            id: get_user.id,
            firstName: get_user.firstName,
            lastName: get_user.lastName,
            email: get_user.email,
            role: get_user.role,
            isDeleted: get_user.isDeleted,
            user_id: get_user.id,
            addedBy: get_user.addedBy,
            updatedBy: get_user.updatedBy,
          };
          get_user.listOfOtherUsers = listOfOtherUsers;
          get_user.listOfOtherUsers.push(current_user);
        } else {
          let listOfUsers = await InviteUsers.find({
            email: get_user.email,
            isDeleted: false,
          });
          for (let otherUsers of listOfUsers) {
            let parentUser = await Users.findOne({
              id: otherUsers.addedBy,
              isDeleted: false,
            });
            if (parentUser) {
              listOfOtherUsers.push({
                createdAt: parentUser.createdAt,
                updatedAt: parentUser.updatedAt,
                id: parentUser.id,
                firstName: parentUser.firstName,
                lastName: parentUser.lastName,
                email: parentUser.email,
                role: parentUser.role,
                isDeleted: parentUser.isDeleted,
                user_id: parentUser.id,
                addedBy: parentUser.addedBy,
                updatedBy: parentUser.updatedBy,
              });
            }
          }

          let current_user = {
            createdAt: get_user.createdAt,
            updatedAt: get_user.updatedAt,
            id: get_user.id,
            firstName: get_user.firstName,
            lastName: get_user.lastName,
            email: get_user.email,
            role: get_user.role,
            isDeleted: get_user.isDeleted,
            user_id: get_user.id,
            addedBy: get_user.addedBy,
            updatedBy: get_user.updatedBy,
          };
          get_user.listOfOtherUsers = listOfOtherUsers ? listOfOtherUsers : [];
          get_user.listOfOtherUsers.push(current_user);
        }

        const [all_category, all_sub_category, all_sub_child_category] = await Promise.all([
          resolveMasterCategoryList(
            get_user.category_id,
            "commoncategories",
            typeof CommonCategories !== "undefined" ? CommonCategories : null
          ),
          resolveMasterCategoryList(
            get_user.sub_category_id,
            "commoncategories",
            typeof CommonCategories !== "undefined" ? CommonCategories : null
          ),
          resolveMasterCategoryList(
            get_user.sub_child_category_id,
            "subchildcategory",
            typeof SubChildCategory !== "undefined" ? SubChildCategory : null
          ),
        ]);

        get_user.all_category = all_category;
        get_user.all_sub_category = all_sub_category;
        get_user.all_sub_child_category = all_sub_child_category;

        if (
          get_user &&
          get_user.affiliate_group &&
          get_user.affiliate_group != ""
        ) {
          let get_affiliate_group = await AffiliateManagement.findOne({
            id: get_user.affiliate_group,
          });
          if (get_affiliate_group) {
            get_user.affiliate_group_name = get_affiliate_group.group_name;
          }
        }

        if (
          get_user &&
          get_user.createdByBrand &&
          get_user.createdByBrand != ""
        ) {
          let get_brand = await Users.findOne({ id: get_user.createdByBrand });
          if (get_brand) {
            get_user.brand_name = get_brand.fullName;
          }
        }

        let get_tax = await Tax.findOne({ user_id: get_user.id });
        if (get_tax) {
          get_user.tax_detail = get_tax;
        }

        let permission_query = {};
        if (["affiliate", "brand", "staff", "white_lable"].includes(get_user.role)) {
          permission_query.role = get_user.role;
        } else if (
          ["operator", "analyzer", "publisher", "super_user"].includes(
            get_user.role
          )
        ) {
          if (get_user.addedBy) {
            let get_account_manager_detail = await Users.findOne({
              id: get_user.addedBy,
              isDeleted: false,
            });
            if (get_account_manager_detail && get_account_manager_detail.role) {
              permission_query.role = get_user.role;
              permission_query.account_manager =
                get_account_manager_detail.role;
            }
          }
        }

        if (get_user.role != "admin") {
          if (Object.keys(permission_query).length > 0) {
            let get_permission = await Permissions.findOne(permission_query);
            if (get_permission) {
              get_user.permission_detail = get_permission;
            }
          }
        } else {
          delete get_user.listOfOtherUsers;
        }
        if (get_user.role === "admin" && !activeTenant) {
          let balance = await Services.StripeServices.retrieve_balance();
          if (balance && balance.available && balance.available[0] && balance.pending && balance.pending[0]) {
            get_user.stripe_account_balance = balance.available[0].amount;
            get_user.pending_balance = balance.pending[0].amount;
          }
        }

        if (get_user.role === "brand" || get_user.role === "white_lable") {
          get_user.total_campaign = await Campaign.count({
            brand_id: id,
            isDeleted: false,
          });
        }

        const masterTenant = await fetchMasterTenantForUser(activeTenant, get_user);
        attachWhiteLabelDetails(get_user, masterTenant);
        attachAffiliateProfileStatus(get_user);

        response.success(get_user, constants.user.FETCHED, req, res);
        return true;
      };

      const handledDirect = await loadAndRespond(req.tenant || null);
      if (handledDirect) return;

      if (!req.tenant) {
        const tenantCtx = await findUserTenantContext(id);
        if (tenantCtx) {
          const handledTenant = await multiTenant.runWithTenant(
            {
              tenant: tenantCtx.tenant,
              dbName: tenantCtx.tenant.db_name,
              db: tenantCtx.tenantDb,
            },
            () => loadAndRespond(tenantCtx.tenant)
          );
          if (handledTenant) return;
        }
      }

      throw constants.user.INVALID_ID;
    } catch (error) {
      console.log(error, "====eer");
      return response.failed(null, `${error}`, req, res);
    }
  },
  
  affiliateDetail: async (req, res, next) => {
    try {
      let id = req.param("id");
      let brand_id = req.param("brand_id");
      let listOfOtherUsers = [];
      let get_user = await Users.findOne({ id: id })
        .populate("activeUser")
        .populate("plan_id");
      // console.log(get_user,'=====')
      // return
      if (get_user) {
        // console.log(get_user.role);
        if (get_user.role === "brand" || get_user.role === "white_lable" || get_user.role === "affiliate") {
          let active_user = get_user;
          // get_user = await Users.findOne({id:get_user.addedBy,isDeleted:false});
          //throw msg here if not exists then throw brand not exists
          await Users.updateOne({ id: get_user.id }, { activeUser: id });
          listOfOtherUsers = await InviteUsers.find({
            addedBy: get_user.id,
            isDeleted: false,
          });
          let current_user = {};

          current_user.createdAt = get_user.createdAt;
          current_user.updatedAt = get_user.updatedAt;
          current_user.id = get_user.id;
          current_user.firstName = get_user.firstName;
          current_user.lastName = get_user.lastName;
          current_user.email = get_user.email;
          current_user.role = get_user.role;
          current_user.isDeleted = get_user.isDeleted;
          current_user.user_id = get_user.id;
          current_user.addedBy = get_user.addedBy;
          current_user.updatedBy = get_user.updatedBy;
          // listOfOtherUsers.push(current_user);
          // console.log("===========>",listOfOtherUsers);
          get_user.listOfOtherUsers = listOfOtherUsers;

          get_user.listOfOtherUsers.push(current_user);
          // get_user.activeUser = active_user;
        } else {
          // listOfOtherUsers = await InviteUsers.find({addedBy:get_user.addedBy,isDeleted:false});
          let listOfUsers = await InviteUsers.find({
            email: get_user.email,
            isDeleted: false,
          });
          // console.log(listOfUsers)
          for (let otherUsers of listOfUsers) {
            // console.log("=============>",otherUsers);
            let parentUser = await Users.findOne({
              id: otherUsers.addedBy,
              isDeleted: false,
            });
            let currentparentUser = {};
            currentparentUser.createdAt = parentUser.createdAt;
            currentparentUser.updatedAt = parentUser.updatedAt;
            currentparentUser.id = parentUser.id;
            currentparentUser.firstName = parentUser.firstName;
            currentparentUser.lastName = parentUser.lastName;
            currentparentUser.email = parentUser.email;
            currentparentUser.role = parentUser.role;
            currentparentUser.isDeleted = parentUser.isDeleted;
            currentparentUser.user_id = parentUser.id;
            currentparentUser.addedBy = parentUser.addedBy;
            currentparentUser.updatedBy = parentUser.updatedBy;

            listOfOtherUsers.push(currentparentUser);
          }

          let current_user = {};

          current_user.createdAt = get_user.createdAt;
          current_user.updatedAt = get_user.updatedAt;
          current_user.id = get_user.id;
          current_user.firstName = get_user.firstName;
          current_user.lastName = get_user.lastName;
          current_user.email = get_user.email;
          current_user.role = get_user.role;
          current_user.isDeleted = get_user.isDeleted;
          current_user.user_id = get_user.id;
          current_user.addedBy = get_user.addedBy;
          current_user.updatedBy = get_user.updatedBy;

          get_user.listOfOtherUsers = listOfOtherUsers ? listOfOtherUsers : [];
          // get_user.activeUser = req.identity;

          get_user.listOfOtherUsers.push(current_user);
        }

        let all_category = [];
        let all_sub_category = [];
        let all_sub_child_category = [];
        if (
          get_user &&
          get_user.category_id &&
          get_user.category_id != "" &&
          get_user.category_id.length > 0
        ) {
          // console.log(get_user.category_id, "---------get_user.category_id");
          for await (let category of get_user.category_id) {
            let get_category = await CommonCategories.findOne({
              id: category,
            }).select("name");
            if (get_category) {
              // console.log(get_category, "------------get_category");
              // get_user.category_name = get_category.name;
              all_category.push(get_category);
            }
          }
        }
        // sub category data

        if (
          get_user &&
          get_user.sub_category_id &&
          get_user.sub_child_category_id.length > 0
        ) {
          // console.log(get_user.category_id, "---------get_user.category_id");
          for await (let category of get_user.sub_category_id) {
            let get_category = await CommonCategories.findOne({
              id: category,
            }).select("name");
            if (get_category) {
              // console.log(get_category, "------------get_category");
              // get_user.category_name = get_category.name;
              all_sub_category.push(get_category);
            }
          }
        }

        // sub child categories
        if (
          get_user &&
          get_user.sub_child_category_id &&
          get_user.sub_child_category_id.length > 0
        ) {
          // console.log(get_user.category_id, "---------get_user.category_id");
          for await (let category of get_user.sub_child_category_id) {
            let get_category = await SubChildCategory.findOne({
              id: category,
            }).select("name");
            if (get_category) {
              // console.log(get_category, "------------get_category");
              // get_user.category_name = get_category.name;
              all_sub_child_category.push(get_category);
            }
          }
        }

        get_user.all_category = all_category;
        get_user.all_sub_category = all_sub_category;
        get_user.all_sub_child_category = all_sub_child_category;

        if (
          get_user &&
          get_user.affiliate_group &&
          get_user.affiliate_group != ""
        ) {
          let get_affiliate_group = await AffiliateManagement.findOne({
            id: get_user.affiliate_group,
          });
          if (get_affiliate_group) {
            // console.log(get_affiliate_group,"get_affiliate_group");
            get_user.affiliate_group_name = get_affiliate_group.group_name;
          }
        }

        if (
          get_user &&
          get_user.createdByBrand &&
          get_user.createdByBrand != ""
        ) {
          let get_brand = await Users.findOne({ id: get_user.createdByBrand });
          if (get_brand) {
            get_user.brand_name = get_brand.fullName;
          }
        }

        let get_tax = await Tax.findOne({ user_id: get_user.id });

        if (get_tax) {
          get_user.tax_detail = get_tax;
        }

        let permission_query = {};

        if (["affiliate", "brand", "staff", "white_lable"].includes(get_user.role)) {
          permission_query.role = get_user.role;
        } else if (
          ["operator", "analyzer", "publisher", "super_user"].includes(
            get_user.role
          )
        ) {
          if (get_user.addedBy) {
            let get_account_manager_detail = await Users.findOne({
              id: get_user.addedBy,
              isDeleted: false,
            });
            if (get_account_manager_detail.role) {
              permission_query.role = get_user.role;
              permission_query.account_manager =
                get_account_manager_detail.role;
            }
          }
        }

        if (get_user.role != "admin") {
          if (Object.keys(permission_query).length > 0) {
            let get_permission = await Permissions.findOne(permission_query);
            if (get_permission) {
              get_user.permission_detail = get_permission;
            }
          }
        } else {
          delete get_user.listOfOtherUsers;
        }
        if (get_user.role === "admin" && !req.tenant) {
          let balance = await Services.StripeServices.retrieve_balance();
          if (balance && balance.available && balance.available[0] && balance.pending && balance.pending[0]) {
            get_user.stripe_account_balance = balance.available[0].amount;
            get_user.pending_balance = balance.pending[0].amount;
          }
        }

        if (get_user.role === "brand" || get_user.role === "white_lable") {
          get_user.total_campaign = await Campaign.count({
            brand_id: id,
            isDeleted: false,
          });
        }
        if (get_user.role == "affiliate") {
          let get_data = await AffiliateInvite.findOne({
            affiliate_id: id,
            brand_id: brand_id,
          });
          if (get_data) {
            let get_campaign = await Campaign.findOne({
              id: get_data.campaign_id,
            });
            get_user.campaign_details = get_campaign;
          }
          attachAffiliateProfileStatus(get_user);
        }

        return response.success(get_user, constants.user.FETCHED, req, res);
      }
      throw constants.user.INVALID_ID;
    } catch (error) {
      console.log(error, "====eer");
      return response.failed(null, `${error}`, req, res);
    }
  },

  forgotPassword: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.forgotPassword(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let { email } = req.body;

      let get_user = await Users.findOne({
        email: email.toLowerCase(),
        isDeleted: false,
        role: { in: ["admin", "team"] },
      });

      if (!get_user) {
        throw constants.user.INVALID_USER;
      }
      let verificationCode =
        await Services.CommonServices.generateVeificationCode();

      let update_user = await Users.updateOne(
        { email: email.toLowerCase(), isDeleted: false },
        {
          verificationCode: verificationCode,
        }
      );

      if (update_user) {
        let currentTime = new Date();
        let email_payload = {
          email: update_user.email,
          verificationCode: verificationCode,
          fullName: update_user.fullName,
          id: update_user.id,
          time: currentTime.toISOString(),
        };

        await Emails.OnboardingEmails.forgotPasswordEmail(email_payload);

        return response.success(
          null,
          constants.user.VERIFICATION_SENT,
          req,
          res
        );
      }
      throw constants.COMMON.SERVER_ERROR;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  forgotPasswordFrontend: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.forgotPassword(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let { email } = req.body;

      let get_user = await Users.findOne({
        email: email.toLowerCase(),
        isDeleted: false,
        role: {
          in: [
            "brand",
            "admin",
            "affiliate",
            "team",
            "super_user",
            "operator",
            "analyzer",
            "publisher",
            "customer",
            "users",
            "white_lable",
          ],
        },
      });

      if (!get_user) {
        throw constants.user.INVALID_USER;
      }
      let verificationCode =
        await Services.CommonServices.generateVeificationCode();

      let update_user = await Users.updateOne(
        { email: email.toLowerCase(), isDeleted: false },
        {
          verificationCode: verificationCode,
        }
      );

      if (update_user) {
        let currentTime = new Date();
        let email_payload = {
          email: update_user.email,
          verificationCode: verificationCode,
          fullName: update_user.fullName,
          id: update_user.id,
          time: currentTime.toISOString(),
        };

        await Emails.OnboardingEmails.forgotPasswordEmail(email_payload);

        return response.success(
          null,
          constants.user.VERIFICATION_SENT,
          req,
          res
        );
      }

      throw constants.COMMON.SERVER_ERROR;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  resetPassword: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.resetPassword(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }
      let { code, newPassword, confirmPassword } = req.body;

      let user = await Users.findOne({
        verificationCode: code,
        isDeleted: false,
      });

      if (!user || user.verificationCode !== code) {
        throw constants.user.INVALID_VERIFICATION_CODE;
      }

      const encryptedPassword = bcrypt.hashSync(
        newPassword,
        bcrypt.genSaltSync(10)
      );
      let update_user = await Users.updateOne(
        { id: user.id },
        { password: encryptedPassword }
      );
      if (update_user) {
        return response.success(
          null,
          constants.user.PASSWORD_CHANGED,
          req,
          res
        );
      }

      throw constants.COMMON.SERVER_ERROR;
    } catch (err) {
      return response.failed(null, `${err}`, req, res);
    }
  },

  verifyUser: async (req, res) => {
    try {
      // Do not consume single-use verification tokens on HTTP HEAD prefetch checks.
      if (req.method === "HEAD") {
        if (res && typeof res.set === "function") {
          res.set({
            "Cache-Control": "no-store, no-cache, must-revalidate, private",
            Pragma: "no-cache",
            Expires: "0",
          });
        }
        return res.status(200).end();
      }

      const id = req.param("id");
      if (!id) {
        return sendExpiredVerificationResponse(
          req,
          res,
          getVerifyRedirectBase(req.tenant || null),
          "This verification link has expired or is no longer valid."
        );
      }

      const directUser = await Users.findOne({ id: id });
      if (directUser || req.tenant) {
        return await completeVerifyUser(
          directUser,
          id,
          req.tenant || null,
          res,
          req
        );
      }

      const tenantCtx = await findUserTenantContext(id);
      if (!tenantCtx) {
        return sendExpiredVerificationResponse(
          req,
          res,
          getVerifyRedirectBase(null),
          "This verification link has expired or is no longer valid."
        );
      }

      return await multiTenant.runWithTenant(
        {
          tenant: tenantCtx.tenant,
          dbName: tenantCtx.tenant.db_name,
          db: tenantCtx.tenantDb,
        },
        async () => {
          const tenantUser = await Users.findOne({ id: id });
          return completeVerifyUser(
            tenantUser,
            id,
            tenantCtx.tenant,
            res,
            req
          );
        }
      );
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  reverifyUser: async (req, res) => {
    try {
      let email = req.param("email");
      if (!email) {
        throw constants.user.EMAIL_REQUIRED;
      }
      let get_user = await Users.findOne({ email: email });

      if (get_user) {
        if (get_user.isVerified == "N") {
          await Emails.OnboardingEmails.userVerifyLink({
            email: get_user.email,
            fullName: get_user.fullName,
            id: get_user.id,
            subdomain:
              (req.tenant && req.tenant.subdomain) ||
              get_user.sub_domain ||
              "",
          });
        } else {
          throw constants.user.ALREADY_VERIFIED;
        }
        return response.success(null, constants.user.CHECK_EMAIL, req, res);
      }
      throw constants.user.INVALID_USER;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  verifyEmail: (req, res) => {
    var id = req.param("id");
    Users.findOne({ id: id }).then((user) => {
      if (user) {
        Users.update({ id: id }, { contact_information: "Yes" }).then(
          (verified) => {
            return res.redirect(constant.FRONT_WEB_URL);
          }
        );
      } else {
        return res.redirect(constant.FRONT_WEB_URL);
      }
    });
  },

  editProfile: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.editProfile(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      for (const field of ["category_id", "sub_category_id", "sub_child_category_id"]) {
        if (req.body[field] === "") {
          req.body[field] = [];
        }
      }

      let {
        id,
        email,
        permissions,
        social_security_number,
        tax_classification,
        tax_name,
        federal_text_classification,
        ein,
        consent_agreed,
        trade_name,
        is_us_citizen,
        signature,
        signature_date,
        affiliate_group,
      } = req.body;

      let get_user = await Users.findOne({ id: id, isDeleted: false });

      if (!get_user) {
        throw constants.user.INVALID_ID;
      }

      if (email) {
        req.body.email = email.toLowerCase();
        let email_exist = await Users.findOne({
          email: email.toLowerCase(),
          isDeleted: false,
          id: { "!=": get_user.id },
        });

        if (email_exist) {
          throw constants.user.EMAIL_EXIST;
        }
      }

      req.body.updatedBy = req.identity.id;
      normalizeAffiliatePaymentFields(req.body);

      /**Creating fullName of User using firstName and lastName */
      if (req.body.firstName && req.body.lastName) {
        req.body.fullName = req.body.firstName + " " + req.body.lastName;
      } else if (req.body.firstName) {
        req.body.fullName = req.body.firstName;
      }
      /**Creating fullName of User using firstName and lastName */

      //----------saving location of store------------//
      if (
        req.body.lat &&
        req.body.lng &&
        (req.body.lat != get_user.lat || req.body.lng != get_user.lng)
      ) {
        req.body.lat = Number(req.body.lat);
        req.body.lng = Number(req.body.lng);
        if (
          req.body.lat >= -90 &&
          req.body.lat <= 90 &&
          req.body.lng >= -180 &&
          req.body.lng <= 180
        ) {
          req.body.location = {
            type: "Point",
            coordinates: [req.body.lng, req.body.lat],
          };
        } else {
          throw "Invalid Coordinates";
        }
      }
      //----------saving location of store------------//

      if (req.body.dob) {
        req.body.dob = new Date(req.body.dob);
      }

      //email sned then any affiiate add in group
      if (req.body.affiliate_group === "") {
        req.body.affiliate_group = null;
      }
      if (affiliate_group) {
        const group = await AffiliateManagement.findOne({
          id: affiliate_group,
        });
        Emails.AddGroup.sendEmailAffiliateGroupAdded({
          brandFullName: req.identity.fullName,
          affiliateFullName: get_user.fullName,
          affiliateEmail: get_user.email,
          groupName: group.group_name,
        });
      }

      delete req.body.role;
      // delete req.body.email;

      //---------------- Updating permissions -----------//
      if (permissions) {
        permissions = await Services.Permission.set_permissions(permissions);

        let get_user_permissions = await Permissions.findOne({
          id: permissions.id,
          user_id: id,
        });
        if (get_user_permissions) {
          permissions.updatedBy = req.identity.id;
          let update_permissions = await Permissions.updateOne(
            { id: permissions.id, user_id: id },
            permissions
          );
          if (["brand", "affiliate"].includes(req.identity.role)) {
            await Services.AuditTrial.create_audit_trial(
              req.identity.id,
              "permissions",
              "updated",
              update_permissions,
              get_user_permissions
            );
          }
        } else {
          permissions.user_id = get_user.id;
          permissions.role = get_user.role;
          permissions.addedBy = req.identity.id;
          let valid_roles = ["team"];
          if (valid_roles.includes(get_user.role)) {
            let create_permissions = await Permissions.create(
              permissions
            ).fetch();
          }
        }
      }
      //---------------- Updating permissions -----------//

      //------------Updating password if present in payload------------------//

      const isBcryptHash = (val) =>
        typeof val === "string" && /^\$2[aby]\$\d{2}\$/.test(val);
      let plainPasswordForNotification = null;

      if (
        req.body.updated_password &&
        [
          "admin",
          "super_admin",
          "brand",
          "white_lable",
          "white_label",
          "merchant",
        ].includes(String((req.identity && req.identity.role) || "").toLowerCase())
      ) {
        plainPasswordForNotification = String(req.body.updated_password);
        const encryptedPassword = bcrypt.hashSync(
          req.body.updated_password,
          bcrypt.genSaltSync(10)
        );
        req.body.password = encryptedPassword;

        // let emailPayload = {
        //   email: email,
        //   fullName: user.fullName,
        //   password: password,
        // };

        // await Emails.updatePasswordEmail(emailPayload);
      } else if (
        typeof req.body.password === "string" &&
        req.body.password.trim() !== ""
      ) {
        if (!isBcryptHash(req.body.password)) {
          if (
            String((req.identity && req.identity.id) || "") !== String(get_user.id || id || "") ||
            String(get_user.role || "").toLowerCase() === "affiliate"
          ) {
            plainPasswordForNotification = req.body.password;
          }
          req.body.password = bcrypt.hashSync(
            req.body.password,
            bcrypt.genSaltSync(10)
          );
        }
      } else if (req.body.password === "" || req.body.password === null) {
        delete req.body.password;
      }

      if (req.body.website !== undefined && req.body.company_url === undefined) {
        req.body.company_url = req.body.website;
      } else if (req.body.company_url !== undefined && req.body.website === undefined) {
        req.body.website = req.body.company_url;
      }

      let update_user = await Users.updateOne({ id: id }, { ...req.body });
      if (update_user) {
        var tax_payload = {
          social_security_number: social_security_number,
          tax_classification: tax_classification,
          tax_name: tax_name,
          ein: ein,
          federal_text_classification: federal_text_classification,
          trade_name: trade_name,
          consent_agreed: consent_agreed,
          is_us_citizen: is_us_citizen,
          signature: signature,
          signature_date: new Date(signature_date),
        };

        let update_tax = await Tax.updateOne({ user_id: id }, tax_payload);

        if (plainPasswordForNotification) {
          const targetEmail = update_user.email || get_user.email;
          const targetName =
            update_user.fullName ||
            get_user.fullName ||
            update_user.firstName ||
            get_user.firstName ||
            "there";
          if (targetEmail) {
            try {
              await Emails.OnboardingEmails.update_password_by_admin({
                email: targetEmail,
                updated_password: plainPasswordForNotification,
                fullName: targetName,
              });
            } catch (notifyErr) {
              console.warn("editProfile: Failed sending password reset notification:", notifyErr.message);
            }
          }
        }

        // if (["brand", "affiliate"].includes(req.identity.role)) {
        //   await Services.AuditTrial.create_audit_trial(
        //     req.identity.id,
        //     "users",
        //     "updated",
        //     update_user,
        //     get_user
        //   );
        // }

        //Now we story logs in activity history api.
        if (["brand", "affiliate"].includes(req.identity.role)) {
          //----------------get main account manager---------------------
          let get_all_admin = await Services.UserServices.get_users_with_role([
            "admin",
          ]);
          let get_account_manager =
            (get_all_admin && get_all_admin[0] && get_all_admin[0].id) || null;
          await Services.activityHistoryServices.create_activity_history(
            req.identity.id,
            "users",
            "updated",
            update_user,
            get_user,
            get_account_manager
          );
        }

        const allCampaign = await Campaign.find({
          addedBy: id,
          isDeleted: false,
          currencies: { "!=": "" },
        });
        if (req.body.currencies && allCampaign.length > 0) {
          for await (const campaign of allCampaign) {
            if (!req.body.currencies.includes(campaign.currencies)) {
              return response.failed(
                null,
                `Can't delete ${campaign.currencies} currency because it is exist in campaign ${campaign.name}`,
                req,
                res
              );
            }
          }
        }

        // Sync tenant owner's edited profile (image, contact, branding, social, etc.) back to Master tenants & users
        if (req.tenant && tenantProfileSync.isTenantOwnerUser(update_user, req.tenant, get_user.email)) {
          try {
            const masterDb = await multiTenant.getMasterDb();
            await tenantProfileSync.syncOwnerProfileToMaster({
              tenant: req.tenant,
              updatedUser: update_user,
              previousEmail: get_user.email,
              reqBody: req.body,
              masterDb
            });
          } catch (syncErr) {
            console.warn("editProfile: Failed syncing tenant profile to master:", syncErr.message);
          }
        }

        // Update affiliate profile_completed flag when affiliate completes required profile fields
        if (String(update_user.role || "").toLowerCase() === "affiliate") {
          const isAffiliateComplete = hasCompletedAffiliateProfile(update_user);
          if (Boolean(update_user.profile_completed) !== isAffiliateComplete) {
            try {
              await Users.updateOne(
                { id: update_user.id },
                { profile_completed: isAffiliateComplete }
              );
            } catch (affSyncErr) {
              console.warn("editProfile: Failed syncing affiliate profile_completed:", affSyncErr.message);
            }
          }
        }

        // Notify Super Admin when a white-label tenant user finishes filling required profile details
        if (req.tenant && (hasCompletedRequiredTenantProfile(update_user) || req.body.profile_completed === true)) {
          const alreadyCompleted = !!req.tenant.profile_completed;
          const pendingApproval = (update_user.request_status || req.tenant.request_status || 'pending') !== 'accepted';
          if (!alreadyCompleted && pendingApproval) {
            try {
              const masterDb = await multiTenant.getMasterDb();
              const tenantIdStr = String(req.tenant._id || req.tenant.id);
              const tenantApprovalUpdate = {
                profile_completed: true,
                request_status: req.tenant.request_status || 'pending',
                updatedAt: new Date()
              };
              if (masterDb) {
                try {
                  await masterDb.collection('tenants').updateOne({ _id: new ObjectId(tenantIdStr) }, { $set: tenantApprovalUpdate });
                } catch (e) {
                  await masterDb.collection('tenants').updateOne({ id: tenantIdStr }, { $set: tenantApprovalUpdate });
                }
              }
              if (!update_user.request_status) {
                try {
                  await Users.updateOne({ id: update_user.id }, { request_status: 'pending' });
                } catch (e) {}
              }

              // Resolve active Super Admin email(s) from Master DB
              let adminEmails = [];
              if (masterDb) {
                const masterAdmins = await masterDb.collection('users')
                  .find({ role: 'admin', isDeleted: { $ne: true }, status: 'active' })
                  .toArray();
                adminEmails = masterAdmins.map(a => a.email).filter(Boolean);
              }
              if (adminEmails.length > 0) {
                await Emails.OnboardingEmails.whiteLabelProfileCompletedAdminEmail({
                  adminEmails,
                  fullName: update_user.fullName || req.tenant.admin_name,
                  businessName: req.tenant.business_name || update_user.brand_name,
                  userEmail: update_user.email || req.tenant.admin_email,
                  subdomain: req.tenant.subdomain || update_user.sub_domain
                });
              }
            } catch (notifyErr) {
              console.warn('editProfile: Failed sending Super Admin approval notification:', notifyErr.message);
            }
          }
        }

        return response.success(null, constants.user.UPDATED_USER, req, res);
      }

      throw constants.COMMON.SERVER_ERROR;
    } catch (error) {
      console.log("error", error);
      return response.failed(null, `${error}`, req, res);
    }
  },

  addUser: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.addUser(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let date = new Date();

      let {
        email,
        role,
        password,
        permissions,
        createdByBrand,
        affiliate_group,
        social_security_number,
        tax_classification,
        tax_name,
        federal_text_classification,
        ein,
        consent_agreed,
        trade_name,
        is_us_citizen,
        signature,
        signature_date,
      } = req.body;
      if (req.body.email) {
        req.body.email = req.body.email.toLowerCase();
      }
      normalizeAffiliatePaymentFields(req.body);

      let query = {};
      query.isDeleted = false;
      query.email = email;
      // query.role = role;

      let get_user = await Users.findOne(query);
      if (get_user) {
        throw constants.user.EMAIL_EXIST;
      }

      req.body["date_registered"] = date;
      req.body["createdAt"] = date;
      req.body["updatedAt"] = date;
      req.body["status"] = req.body.status ? req.body.status : "active";
      req.body["addedBy"] = req.identity.id;

      // const password = await Services.CommonServices.generatePassword();
      // req.body.password = password;
      // req.body.isVerified = 'Y';
      req.body.terms_and_conditions = true;

      if (req.body.firstName && req.body.lastName) {
        req.body["fullName"] = req.body.firstName + " " + req.body.lastName;
      } else if (req.body.firstName) {
        req.body["fullName"] = req.body.firstName;
      }

      if (!req.body.password) {
        password = await generatePassword();
        req.body.password = password;
      }

      delete req.body.confirmpassword;

      //----------saving location of store------------//
      if (req.body.lat && req.body.lng) {
        req.body.lat = Number(req.body.lat);
        req.body.lng = Number(req.body.lng);
        if (
          req.body.lat >= -90 &&
          req.body.lat <= 90 &&
          req.body.lng >= -180 &&
          req.body.lng <= 180
        ) {
          req.body.location = {
            type: "Point",
            coordinates: [req.body.lng, req.body.lat],
          };
        } else {
          throw "Invalid Coordinates";
        }
      }
      //----------saving location of store------------//

      if (req.body.dob) {
        req.body.dob = new Date(req.body.dob);
      }

      if (!req.body.affiliate_code) {
        req.body.affiliate_code = Services.Referral.generate_referal_code();
      }

      if (createdByBrand) {
        var find_brand = await Users.findOne({
          id: createdByBrand,
          isDeleted: false,
        });
        req.body.reffering_affiliate = find_brand.email;
      }

      // if (!affiliate_group && ["affiliate"].includes(role)) {
      //   let default_affiliate_group = await AffiliateManagement.findOne({ isDefaultAffiliateGroup: true, isDeleted: false });
      //   if (default_affiliate_group) {
      //     req.body.affiliate_group = default_affiliate_group.id;
      //   }
      // }

      if (role == "affiliate") {
        req.body.affilaite_unique_id = generateRandom8DigitNumber();
      }

      var tax_payload = {
        social_security_number: social_security_number,
        tax_classification: tax_classification,
        tax_name: tax_name,
        ein: ein,
        federal_text_classification: federal_text_classification,
        trade_name: trade_name,
        consent_agreed: consent_agreed,
        is_us_citizen: is_us_citizen,
        signature: signature,
        signature_date: new Date(signature_date),
      };

      if (req.identity.role == "admin") {
        req.body.request_status = "accepted";
      }
      var newUser = await Users.create(req.body).fetch();
      if (newUser) {
        if (newUser.role == "affiliate") {
          tax_payload.user_id = newUser.id;
          let create_tax = await Tax.create(tax_payload).fetch();
          //Add prev campaign requests
          let allPublicCampaigns = await Campaign.find({
            isDeleted: false,
            access_type: "public",
          });
          if (allPublicCampaigns && allPublicCampaigns.length > 0) {
            let createPPCampaignsPromises = allPublicCampaigns.map(
              (campaign) => {
                return BrandAffiliateAssociation.create({
                  affiliate_id: newUser.id,
                  campaign_id: campaign.id,
                  brand_id: campaign.brand_id,
                  addedBy: req.identity.id,
                });
              }
            );
            await Promise.all(createPPCampaignsPromises);
          }
        }
        // let affiliate_link = credentials.FRONT_WEB_URL + "/affiliate/status/" + newUser.id + "?" + newUser.affilaite_unique_id
        // let update_user = await Users.updateOne({ id: newUser.id }, { affiliate_link: affiliate_link });
        // -------------- Create Permissions -------------//
        if (["team"].includes(newUser.role)) {
          permissions.user_id = newUser.id;
          permissions.role = newUser.role;
          permissions.addedBy = req.identity.id;
          permissions = await Services.Permission.set_permissions(permissions);
          if (permissions) {
            let create_permissions = await Permissions.create(
              permissions
            ).fetch();
          }
        }

        // -------------- Create Permissions -------------//

        // let email_roles = ['brand'];
        // if (email_roles.includes(newUser.role)) {

        if (newUser.createdByBrand == null) {
          let email_payload = {
            email: newUser.email,
            firstName: newUser.firstName,
            fullName: newUser.fullName,
            password: password,
            id: newUser.id,
            added_by: req.identity.id,
          };

          await Emails.OnboardingEmails.add_user_email(email_payload);
        }

        if (
          newUser &&
          newUser.isSendActivationEmail &&
          newUser.isSendActivationEmail == true
        ) {
          let email_payload_new = {
            email: newUser.email,
            firstName: newUser.firstName,
            fullName: newUser.fullName,
            password: password,
            id: newUser.id,
            added_by: req.identity.id,
          };

          await Emails.OnboardingEmails.add_user_email(email_payload_new);
        }

        return response.success(newUser, constants.user.USER_ADD, req, res);
      }

      throw constants.COMMON.SERVER_ERROR;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  deleteUser: async (req, res) => {
    try {
      const id = req.param("id");

      if (!id || id == undefined) {
        return res.status(400).json({
          success: false,
          error: { code: 400, message: constants.user.INVALID_ID },
        });
      }

      const deletedUSer = await Users.update({ id: id }, { isDeleted: true });

      return res.status(200).json({
        success: true,
        message: constants.user.USER_DELETED,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  },

  userAutoLogin: async function (req, res) {
    try {
      let validation_result = await Validations.UserValidations.userAutoLogin(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      const { id, device_token } = req.body;

      let get_user = await Users.findOne({
        where: { id: id, isDeleted: false },
        select: [
          "email",
          "role",
          "status",
          "request_status",
          "isVerified",
          "firstName",
          "lastName",
          "fullName",
          "image",
          "isDeleted",
          "addedBy",
        ],
      });

      if (!get_user) {
        throw constants.user.INVALID_ID;
      }

      ensureAccountNotRejected(get_user, req.tenant);

      if (get_user && get_user.status == "deactive") {
        throw constants.user.USERNAME_INACTIVE;
      }

      if (get_user.role === "users") {
        let superUser = await Users.findOne({
          id: get_user.addedBy,
          isDeleted: false,
        });
        if (!superUser) {
          throw constants.user.BRAND_NOT_EXISTS;
        }

        let listOfUserExceptActive = await Users.find({
          id: { "!=": get_user.id },
          addedBy: get_user.addedBy,
          isDeleted: false,
          role: "users",
        });

        let active_user = get_user;

        get_user = await Users.findOne({ id: get_user.addedBy });

        get_user.listOfUserExceptActive = listOfUserExceptActive;

        get_user.active_user = active_user;
      }

      const new_date = new Date();
      const token = jwt.sign(
        buildAuthTokenPayload(get_user, req.tenant),
        { issuer: "Jcsoftware", subject: get_user.email, audience: "upfilly" }
      );

      let updated_payload = {
        last_login: new_date,
      };

      if (device_token) {
        updated_payload.device_token = device_token;
      }

      let update_user = await Users.updateOne({ id: get_user.id }).set(
        updated_payload
      );

      update_user.listOfUserExceptActive = get_user.listOfUserExceptActive;

      update_user.active_user = get_user.active_user;

      update_user.access_token = token;

      // ---------- To Check User Have Any Active Subscriptions --------//
      let get_active_subscription = await Subscriptions.findOne({
        user_id: update_user.id,
        status: "active",
      });

      update_user.subscribe_status = get_active_subscription
        ? "active"
        : "cancelled";
      // ---------- To Check User Have Any Active Subscriptions --------//

      delete update_user.stripe_customer_id;
      delete update_user.isVerified;
      delete update_user.status;

      let permission_query = {};

      if (["affiliate", "brand", "staff", "white_lable"].includes(update_user.role)) {
        permission_query.role = update_user.role;
      } else if (
        ["operator", "analyzer", "publisher", "super_user"].includes(
          update_user.role
        )
      ) {
        if (update_user.addedBy) {
          let get_account_manager_detail = await Users.findOne({
            id: update_user.addedBy,
            isDeleted: false,
          });
          if (get_account_manager_detail.role) {
            permission_query.role = update_user.role;
            permission_query.account_manager = get_account_manager_detail.role;
          }
        }
      }

      if (Object.keys(permission_query).length > 0) {
        let get_permission = await Permissions.findOne(permission_query);
        if (get_permission) {
          update_user.permission_detail = get_permission;
        }
      }

      if (req.tenant || update_user.sub_domain) {
        const masterTenant = await fetchMasterTenantForUser(req.tenant || null, update_user);
        attachWhiteLabelDetails(update_user, masterTenant);
      }

      return response.success(
        update_user,
        constants.user.SUCCESSFULLY_LOGGEDIN,
        req,
        res
      );
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  sampleFile: async (req, res) => {
    try {
      let excelData = [];
      let role = req.param("role");
      if (!role) {
        throw constants.user.ROLE_REQUIRED;
      }
      if (role == "brand") {
        let brandData = {
          brandName: "Brand Name",
          email: "brand@yopmail.com",
          dialCode: "+91",
          mobileNo: "7856236963",
        };
        excelData.push(brandData);
      }
      if (role == "influencers") {
        let influencersData = {
          name: "influencers",
          // lastName: "name",
          email: "influencers@yopmail.com",
          // dialCode: "+91",
          // mobileNo: "7856236963",

          gender: "male",
          // address: "123, texas USA",
          country: "US",
          // state: "texas",
          // city: "texas",
          // pincode: "12345",
          cultures: "architectural,aussie, western dance",
          // social_media_platforms: "youtube,tiktok,twitter,facebook,instagram",

          youtube_email: "culture@yopmail.com",
          youtube_username: "culture",
          youtube_profile_link: "culture.youtube",
          youtube_followers: "1.5K",

          tiktok_email: "culture@yopmail.com",
          tiktok_username: "culture",
          tiktok_profile_link: "culture.youtube",
          tiktok_followers: "1.5K",

          twitter_email: "culture@yopmail.com",
          twitter_username: "culture",
          twitter_profile_link: "culture.twitter",
          twitter_followers: "1K",

          facebook_email: "culture@yopmail.com",
          facebook_username: "culture",
          facebook_profile_link: "culture.facebook",
          facebook_followers: "1.5K",

          instagram_email: "culture@yopmail.com",
          instagram_username: "culture",
          instagram_profile_link: "culture.insta",
          instagram_followers: "1T",

          pinterest_email: "culture@yopmail.com",
          pinterest_username: "culture",
          pinterest_profile_link: "culture.pinterest",
          pinterest_followers: "2.5B",

          linkedin_email: "culture@yopmail.com",
          linkedin_username: "culture",
          linkedin_profile_link: "culture.linkedin",
          linkedin_followers: "2M",

          snapchat_email: "culture@yopmail.com",
          snapchat_username: "culture",
          snapchat_profile_link: "culture.insta",
          snapchat_followers: "1.5K",
        };
        excelData.push(influencersData);
      }

      let workbook = new excel.Workbook();
      let worksheet = workbook.addWorksheet("excelData");

      if (role == "brand") {
        worksheet.columns = [
          { header: "Brand Name", key: "brandName", width: 20 },
          { header: "Email", key: "email", width: 30 },
          { header: "DialCode", key: "dialCode", width: 25 },
          { header: "MobileNo", key: "mobileNo", width: 25 },
        ];
      }
      if (role == "influencers") {
        worksheet.columns = [
          // { header: "Name", key: "name", width: 20 },
          { header: "full name", key: "name", width: 20 },

          // { header: "LastName", key: "lastName", width: 20 },

          // { header: "Email", key: "email", width: 30 },
          { header: "email", key: "email", width: 30 },

          // { header: "DialCode", key: "dialCode", width: 25 },
          // { header: "MobileNo", key: "mobileNo", width: 25 },

          // { header: "Gender", key: "gender", width: 25 },
          { header: "gender", key: "gender", width: 25 },

          // { header: "Address", key: "address", width: 25 },

          // { header: "Country", key: "country", width: 20 },
          { header: "country", key: "country", width: 20 },

          // { header: "State", key: "state", width: 30 },
          // { header: "City", key: "city", width: 25 },
          // { header: "Pincode", key: "pincode", width: 25 },

          // { header: "Cultures", key: "cultures", width: 25 },
          { header: "culture", key: "cultures", width: 25 },

          // { header: "Social_Media_Platforms", key: "social_media_platforms", width: 30 },

          // { header: "Youtube Email", key: "youtube_email", width: 25 },
          { header: "youtube email", key: "youtube_email", width: 25 },
          // { header: "Youtube Username", key: "youtube_username", width: 25 },
          { header: "youtube id", key: "youtube_username", width: 25 },
          // { header: "Youtube Profile Link", key: "youtube_profile_link", width: 25 },
          { header: "youtube link", key: "youtube_profile_link", width: 25 },
          // { header: "Youtube Followers", key: "youtube_followers", width: 25 },
          { header: "youtube followers", key: "youtube_followers", width: 25 },

          // { header: "Tiktok Email", key: "tiktok_email", width: 25 },
          { header: "tiktok email", key: "tiktok_email", width: 25 },
          // { header: "Tiktok Username", key: "tiktok_username", width: 25 },
          { header: "tiktok id", key: "tiktok_username", width: 25 },
          // { header: "Tiktok Profile Link", key: "tiktok_profile_link", width: 25 },
          { header: "tiktok link", key: "tiktok_profile_link", width: 25 },
          // { header: "Tiktok Followers", key: "tiktok_followers", width: 25 },
          { header: "tiktok followers", key: "tiktok_followers", width: 25 },

          // { header: "Twitter Email", key: "twitter_email", width: 25 },
          { header: "twitter email", key: "twitter_email", width: 25 },
          // { header: "Twitter Username", key: "twitter_username", width: 25 },
          { header: "twitter id", key: "twitter_username", width: 25 },
          // { header: "Twitter Profile Link", key: "twitter_profile_link", width: 25 },
          { header: "twitter link", key: "twitter_profile_link", width: 25 },
          // { header: "Twitter Followers", key: "twitter_followers", width: 25 },
          { header: "twitter followers", key: "twitter_followers", width: 25 },

          // { header: "Facebook Email", key: "facebook_email", width: 25 },
          { header: "facebook email", key: "facebook_email", width: 25 },
          // { header: "Facebook Username", key: "facebook_username", width: 25 },
          { header: "facebook id", key: "facebook_username", width: 25 },
          // { header: "Facebook Profile Link", key: "facebook_profile_link", width: 25 },
          { header: "facebook link", key: "facebook_profile_link", width: 25 },
          // { header: "Facebook Followers", key: "facebook_followers", width: 25 },
          {
            header: "facebook followers",
            key: "facebook_followers",
            width: 25,
          },

          // { header: "Instagram Email", key: "instagram_email", width: 25 },
          { header: "instagram email", key: "instagram_email", width: 25 },
          // { header: "Instagram Username", key: "instagram_username", width: 25 },
          { header: "instagram id", key: "instagram_username", width: 25 },
          // { header: "Instagram Profile Link", key: "instagram_profile_link", width: 25 },
          {
            header: "instagram link",
            key: "instagram_profile_link",
            width: 25,
          },
          // { header: "Instagram Followers", key: "instagram_followers", width: 25 },
          {
            header: "instagram followers",
            key: "instagram_followers",
            width: 25,
          },

          // { header: "Pinterest Email", key: "pinterest_email", width: 25 },
          { header: "pinterest email", key: "pinterest_email", width: 25 },
          // { header: "Pinterest Username", key: "pinterest_username", width: 25 },
          { header: "pinterest id", key: "pinterest_username", width: 25 },
          // { header: "Pinterest Profile Link", key: "pinterest_profile_link", width: 25 },
          {
            header: "pinterest link",
            key: "pinterest_profile_link",
            width: 25,
          },
          // { header: "Pinterest Followers", key: "pinterest_followers", width: 25 },
          {
            header: "pinterest followers",
            key: "pinterest_followers",
            width: 25,
          },

          // { header: "LinkedIn Email", key: "linkedin_email", width: 25 },
          { header: "linkedin email", key: "linkedin_email", width: 25 },
          // { header: "LinkedIn Username", key: "linkedin_username", width: 25 },
          { header: "linkedin id", key: "linkedin_username", width: 25 },
          // { header: "LinkedIn Profile Link", key: "linkedin_profile_link", width: 25 },
          { header: "linkedin link", key: "linkedin_profile_link", width: 25 },
          // { header: "LinkedIn Followers", key: "linkedin_followers", width: 25 },
          {
            header: "linkedin followers",
            key: "linkedin_followers",
            width: 25,
          },

          // { header: "Snapchat Email", key: "snapchat_email", width: 25 },
          { header: "snapchat email", key: "snapchat_email", width: 25 },
          // { header: "Snapchat Username", key: "snapchat_username", width: 25 },
          { header: "snapchat id ", key: "snapchat_username", width: 25 },
          // { header: "Snapchat Profile Link", key: "snapchat_profile_link", width: 25 },
          { header: "snapchat link", key: "snapchat_profile_link", width: 25 },
          // { header: "Snapchat Followers", key: "snapchat_followers", width: 25 },
          {
            header: "snapchat followers",
            key: "snapchat_followers",
            width: 25,
          },
        ];
      }

      worksheet.addRows(excelData);

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader(
        "Content-Disposition",
        "attachment; filename=" + "SampleUserExcel.xlsx"
      );

      return workbook.xlsx.write(res).then(function () {
        res.status(200).end();
      });
    } catch (error) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + error },
      });
    }
  },

  importInfluencers: async (req, res) => {
    try {
      req
        .file("file")
        .upload(
          { maxBytes: 10485760, dirname: "../../assets/csv" },
          async (err, file) => {
            if (err) {
              if (err.code == "E_EXCEEDS_UPLOAD_LIMIT") {
                return res.status(404).json({
                  success: false,
                  error: {
                    code: 404,
                    message: "Image size must be less than 10 MB",
                  },
                });
              }
            }

            var responseData = {};

            file.forEach(async (element, index) => {
              typeArr = element.type.split("/");
              fileExt = typeArr[1];
              if (
                fileExt ==
                  "vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
                fileExt == "vnd.ms-excel"
              ) {
                let name = `${file[index].fd.split("/csv")[1]}`;
                fs.readFile(file[index].fd, async (err, data) => {
                  if (err) {
                    return res.status(403).json({
                      success: false,
                      error: {
                        code: 403,
                        message: err,
                      },
                    });
                  } else {
                    if (data) {
                      var path = file[index].fd;

                      if (
                        fileExt ==
                        "vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                      ) {
                        fileExt = "xlsx";
                      }

                      responseData.fullpath = `${name}`;
                      const csvFilePath = `assets/csv${name}`;
                      readXlsxFile(csvFilePath).then(async (rows) => {
                        // `rows` is an array of rows
                        // each row being an array of cells.
                        totalRecords = 0;
                        imported = 0;
                        existed = 0;
                        var counter = 0;
                        var labels = [];
                        let influencers_ids_arr = [];
                        if (rows && rows.length > 0) {
                          for await (let itm of rows) {
                            if (counter == 0) {
                              labels = itm;
                            } else {
                              if (itm && itm.length > 0) {
                                var index = 0;
                                totalRecords++;
                                var obj = {};
                                for await (let data of itm) {
                                  let keyLabel = labels[index];
                                  if (
                                    ["full name", "Full Name", "Name"].includes(
                                      keyLabel
                                    )
                                  ) {
                                    obj.firstName = data;
                                  } // new
                                  if (["email", "Email"].includes(keyLabel)) {
                                    obj.email = data;
                                  } // new
                                  if (["gender", "Gender"].includes(keyLabel)) {
                                    obj.gender = data;
                                  } // new
                                  if (
                                    ["Country", "country"].includes(keyLabel)
                                  ) {
                                    obj.country = data;
                                  }
                                  if (
                                    [
                                      "Cultures",
                                      "Culture",
                                      "culture",
                                      "cultures",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.cultures = data;
                                  }

                                  if (
                                    [
                                      "Youtube Username",
                                      "youtube username",
                                      "youtube id",
                                      "Youtube Id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.youtube_username = data;
                                  }
                                  if (
                                    [
                                      "Youtube Profile Link",
                                      "youtube profile link",
                                      "youtube link",
                                      "Youtube Link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.youtube_profile_link = data;
                                  }

                                  if (
                                    [
                                      "Tiktok Username",
                                      "tiktok username",
                                      "tiktok id",
                                      "Tiktok Id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.tiktok_username = data;
                                  }
                                  if (
                                    [
                                      "Tiktok Profile Link",
                                      "tiktok profile link",
                                      "tiktok link",
                                      "Tiktok Link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.tiktok_profile_link = data;
                                  }

                                  if (
                                    ["Twitter Id", "twitter id"].includes(
                                      keyLabel
                                    )
                                  ) {
                                    obj.twitter_username = data;
                                  }
                                  if (
                                    [
                                      "Twitter Profile Link",
                                      "twitter profile link",
                                      "Twitter Link",
                                      "twitter link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.twitter_profile_link = data;
                                  }

                                  if (
                                    [
                                      "Facebook Username",
                                      "facebook username",
                                      "Facebook Id",
                                      "facebook id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.facebook_username = data;
                                  }
                                  if (
                                    [
                                      "Facebook Profile Link",
                                      "facebook profile link",
                                      "Facebook Link",
                                      "facebook link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.facebook_profile_link = data;
                                  }

                                  if (
                                    [
                                      "Instagram Username",
                                      "instagram username",
                                      "Instagram Id",
                                      "instagram id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.instagram_username = data;
                                  }
                                  if (
                                    [
                                      "Instagram Profile Link",
                                      "instagram profile link",
                                      "Instagram Link",
                                      "instagram link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.instagram_profile_link = data;
                                  }

                                  if (
                                    [
                                      "Pinterest Username",
                                      "pinterest username",
                                      "Pinterest Id",
                                      "pinterest id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.pinterest_username = data;
                                  }
                                  if (
                                    [
                                      "Pinterest Profile Link",
                                      "pinterest profile link",
                                      "Pinterest Link",
                                      "pinterest link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.pinterest_profile_link = data;
                                  }

                                  if (
                                    [
                                      "LinkedIn Username",
                                      "linkedIn username",
                                      "Linkedin Username",
                                      "linkedin username",
                                      "Linkedin Id",
                                      "linkedin id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.linkedin_username = data;
                                  }
                                  if (
                                    [
                                      "LinkedIn Profile Link",
                                      "linkedIn profile link",
                                      "Linkedin Link",
                                      "linkedin link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.linkedin_profile_link = data;
                                  }

                                  if (
                                    [
                                      "Snapchat Username",
                                      "snapchat username",
                                      "Snapchat Id",
                                      "snapchat id",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.snapchat_username = data;
                                  }
                                  if (
                                    [
                                      "Snapchat Profile Link",
                                      "snapchat profile link",
                                      "Snapchat Link",
                                      "snapchat link",
                                    ].includes(keyLabel)
                                  ) {
                                    obj.snapchat_profile_link = data;
                                  }

                                  index++;
                                }
                                try {
                                  delete obj.fullName;
                                  let culture = obj.cultures;
                                  // let social_media_platforms = obj.social_media_platforms;
                                  if (culture) {
                                    let culture_arr = culture.split(",");
                                    let culture_arr2 = [];
                                    for await (let item of culture_arr) {
                                      let get_cultures =
                                        await CommonCategories.findOne({
                                          name: item.toLowerCase(),
                                          isDeleted: false,
                                          type: "culture",
                                        });

                                      if (get_cultures) {
                                        culture_arr2.push(get_cultures.id);
                                      }
                                    }
                                    obj.cultures = culture_arr2;
                                  }

                                  obj.social_media_platforms =
                                    await Services.UserServices.get_social_media_for_import(
                                      obj
                                    );
                                  if (obj.gender) {
                                    obj.gender =
                                      await Services.Utils.remove_whitespace_from_string(
                                        obj.gender
                                      );
                                    if (
                                      ["M", "m", "Male", "male"].includes(
                                        obj.gender
                                      )
                                    ) {
                                      obj.gender = "male";
                                    } else if (
                                      ["F", "f", "Female", "female"].includes(
                                        obj.gender
                                      )
                                    ) {
                                      obj.gender = "female";
                                    } else if (
                                      [
                                        "T",
                                        "t",
                                        "Transgender",
                                        "transgender",
                                      ].includes(obj.gender)
                                    ) {
                                      obj.gender = "transgender";
                                    } else if (
                                      ["O", "o", "others", "others"].includes(
                                        obj.gender
                                      )
                                    ) {
                                      obj.gender = "others";
                                    } else {
                                      delete obj.gender;
                                    }
                                  }

                                  Object.keys(obj).forEach((key) => {
                                    if (obj[key] === null) {
                                      delete obj[key];
                                    }
                                  });

                                  if (obj) {
                                    obj.is_imported = "Y";
                                    Object.keys(obj).forEach((key) => {
                                      if (obj[key] === null) {
                                        delete obj[key];
                                      }
                                    });

                                    try {
                                      if (obj.firstName && obj.email) {
                                        obj.email = obj.email.toLowerCase();
                                        obj.email =
                                          await Services.Utils.remove_whitespace_from_string(
                                            obj.email
                                          );

                                        if (obj.youtube_username) {
                                          obj.youtube_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.youtube_username
                                            );
                                        }

                                        if (obj.tiktok_username) {
                                          obj.tiktok_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.tiktok_username
                                            );
                                        }

                                        if (obj.twitter_username) {
                                          obj.twitter_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.twitter_username
                                            );
                                        }

                                        if (obj.facebook_username) {
                                          obj.facebook_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.facebook_username
                                            );
                                        }

                                        if (obj.instagram_username) {
                                          obj.instagram_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.instagram_username
                                            );
                                        }

                                        if (obj.pinterest_username) {
                                          obj.pinterest_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.pinterest_username
                                            );
                                        }

                                        if (obj.linkedin_username) {
                                          obj.linkedin_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.linkedin_username
                                            );
                                        }

                                        if (obj.snapchat_username) {
                                          obj.snapchat_username =
                                            Services.Utils.make_valid_social_media_username(
                                              obj.snapchat_username
                                            );
                                        }

                                        let query = {};
                                        query.email = obj.email;
                                        query.isDeleted = false;
                                        let get_users = await Users.findOne(
                                          query
                                        );

                                        if (!get_users) {
                                          obj.addedBy = req.identity.id;
                                          obj.role = "influencers";
                                          obj.fullName = obj.firstName;
                                          let create_users = await Users.create(
                                            obj
                                          ).fetch();
                                          if (create_users) {
                                            if (
                                              ["influencers"].includes(
                                                create_users.role
                                              )
                                            ) {
                                              influencers_ids_arr.push(
                                                create_users.id
                                              );
                                            }
                                          }
                                          imported++;
                                        }
                                      }
                                    } catch (err) {}
                                  }
                                } catch (err) {
                                  // return res.status(404).json({
                                  //   success: false,
                                  //   error: {
                                  //     code: 404,
                                  //     message: constants.COMMON.SERVER_ERROR,
                                  //   },
                                  // });
                                }
                              }
                            }
                            counter++;
                          }
                          let msg = `${imported}/${totalRecords} records imported successfully.`;
                          // Services.UserServices.updating_influencer_social_media_data_with_chunks(influencers_ids_arr);
                          if (csvFilePath) {
                            fs.unlink(csvFilePath, (err, data) => {
                              return res.status(200).json({
                                success: true,
                                message: msg,
                              });
                            });
                          } else {
                            return res.status(200).json({
                              success: true,
                              message: msg,
                            });
                          }
                        } else {
                          let msg = "No record found in file.";
                          if (csvFilePath) {
                            fs.unlink(csvFilePath, (err, data) => {
                              return res.status(200).json({
                                success: true,
                                message: msg,
                              });
                            });
                          } else {
                            return res.status(200).json({
                              success: true,
                              message: msg,
                            });
                          }
                        }
                      });
                    }
                  }
                }); //end of loop
              } else {
                return res.status(404).json({
                  success: false,
                  error: {
                    code: 404,
                    message: constants.user.INVALID_FILE_TYPE,
                  },
                });
              }
            });
          }
        );
    } catch (err) {
      return res
        .status(500)
        .json({ success: false, error: { code: 500, message: "" + err } });
    }
  },

  importBrand: async (req, res) => {
    try {
      req
        .file("file")
        .upload(
          { maxBytes: 10485760, dirname: "../../assets/csv" },
          async (err, file) => {
            if (err) {
              if (err.code == "E_EXCEEDS_UPLOAD_LIMIT") {
                return res.status(404).json({
                  success: false,
                  error: {
                    code: 404,
                    message: "Image size must be less than 10 MB",
                  },
                });
              }
            }

            var responseData = {};

            file.forEach(async (element, index) => {
              typeArr = element.type.split("/");
              fileExt = typeArr[1];

              // console.log(fileExt, '================fileExt');
              if (
                fileExt ==
                  "vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
                fileExt == "vnd.ms-excel"
              ) {
                let name = `${file[index].fd.split("/csv")[1]}`;
                fs.readFile(file[index].fd, async (err, data) => {
                  if (err) {
                    return res.status(403).json({
                      success: false,
                      error: {
                        code: 403,
                        message: err,
                      },
                    });
                  } else {
                    if (data) {
                      var path = file[index].fd;

                      if (
                        fileExt ==
                        "vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                      ) {
                        fileExt = "xlsx";
                      }

                      responseData.fullpath = `${name}`;
                      const csvFilePath = `assets/csv${name}`;
                      readXlsxFile(csvFilePath).then(async (rows) => {
                        // `rows` is an array of rows
                        // each row being an array of cells.
                        totalRecords = 0;
                        imported = 0;
                        existed = 0;
                        var counter = 0;
                        var labels = [];

                        if (rows && rows.length > 0) {
                          for await (let itm of rows) {
                            if (counter == 0) {
                              labels = itm;
                            } else {
                              if (itm && itm.length > 0) {
                                var index = 0;
                                totalRecords++;
                                var obj = {};
                                for await (let data of itm) {
                                  let keyLabel = labels[index];

                                  if (keyLabel == "Brand Name") {
                                    obj.fullName = data;
                                  }
                                  if (keyLabel == "Email") {
                                    obj.email = data;
                                  }
                                  if (keyLabel == "DialCode") {
                                    obj.dialCode = data;
                                  }
                                  if (keyLabel == "MobileNo") {
                                    obj.mobileNo = data;
                                  }

                                  index++;
                                }

                                try {
                                  Object.keys(obj).forEach((key) => {
                                    if (obj[key] === null) {
                                      delete obj[key];
                                    }
                                  });

                                  if (obj) {
                                    obj.is_imported = "Y";
                                    Object.keys(obj).forEach((key) => {
                                      if (obj[key] === null) {
                                        delete obj[key];
                                      }
                                    });
                                    if (obj.dialCode && obj.mobileNo) {
                                      let get_country_data =
                                        await Services.CommonServices.get_country_code_with_dial_code(
                                          obj.dialCode
                                        );

                                      if (get_country_data) {
                                        obj.phone = {
                                          countryCode: get_country_data.a2,
                                          dialCode: obj.dialCode
                                            ? `+${obj.dialCode}`
                                            : "",
                                          number: `${obj.mobileNo}`,
                                        };
                                      }
                                    }

                                    obj.dialCode = obj.dialCode
                                      ? `+${obj.dialCode}`
                                      : "";
                                    obj.email = obj.email.toLowerCase();
                                    try {
                                      if (obj.email && obj.fullName) {
                                        let query = {};
                                        query.email = obj.email;
                                        query.isDeleted = false;
                                        let get_users = await Users.findOne(
                                          query
                                        );
                                        if (!get_users) {
                                          obj.addedBy = req.identity.id;
                                          obj.role = "brand";
                                          const password =
                                            await Services.CommonServices.generatePassword();
                                          obj.password = password;
                                          obj.isVerified = "Y";
                                          obj.my_code =
                                            Services.Referral.generate_referal_code();
                                          let create_users = await Users.create(
                                            obj
                                          ).fetch();
                                          if (create_users) {
                                            let email_roles = ["brand"];
                                            if (
                                              email_roles.includes(
                                                create_users.role
                                              )
                                            ) {
                                              let email_payload = {
                                                email: create_users.email,
                                                firstName:
                                                  create_users.firstName,
                                                password: password,
                                                user_id: create_users.id,
                                              };

                                              await Emails.OnboardingEmails.add_user_email(
                                                email_payload
                                              );
                                            }
                                            imported++;
                                          }
                                        }
                                      }
                                    } catch (err) {}
                                  }
                                } catch (err) {}
                              }
                            }
                            counter++;
                          }
                          let msg = `${imported}/${totalRecords} records imported successfully.`;
                          if (csvFilePath) {
                            fs.unlink(csvFilePath, (err, data) => {
                              return res.status(200).json({
                                success: true,
                                message: msg,
                              });
                            });
                          } else {
                            return res.status(200).json({
                              success: true,
                              message: msg,
                            });
                          }
                        } else {
                          let msg = "No record found in file.";
                          if (csvFilePath) {
                            fs.unlink(csvFilePath, (err, data) => {
                              return res.status(200).json({
                                success: true,
                                message: msg,
                              });
                            });
                          } else {
                            return res.status(200).json({
                              success: true,
                              message: msg,
                            });
                          }
                        }
                      });
                    }
                  }
                }); //end of loop
              } else {
                return res.status(404).json({
                  success: false,
                  error: {
                    code: 404,
                    message: constants.user.INVALID_FILE_TYPE,
                  },
                });
              }
            });
          }
        );
    } catch (err) {
      return res
        .status(500)
        .json({ success: false, error: { code: 500, message: "" + err } });
    }
  },

  updateBasicDetails: async (req, res) => {
    try {
      let validation_result =
        await Validations.UserValidations.updateBasicDetails(req, res);

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      req.body.updatedBy = req.identity.id;
      normalizeAffiliatePaymentFields(req.body);
      let update_user = await Users.updateOne({ id: req.body.id }, req.body);
      if (update_user) {
        return response.success(null, constants.user.UPDATED_USER, req, res);
      }
      throw constants.user.INVALID_ID;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  getUserByEmail: async (req, res) => {
    try {
      if (!req.query.email) {
        throw constants.user.EMAIL_REQUIRED;
      }

      let get_user = await Users.findOne({
        where: {
          email: req.query.email.toLowerCase(),
          isDeleted: false,
          role: { in: ["influencers"] },
        },
        select: [
          "email",
          "role",
          "firstName",
          "lastName",
          "fullName",
          "image",
          "logo",
          "banner_image",
        ],
      });

      if (get_user) {
        return response.success(get_user, constants.COMMON.SUCCESS, req, res);
      }

      throw constants.user.USER_NOT_FOUND;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  userSocialLogin: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.userSocialLogin(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let new_date = new Date();
      let { email, role, facebook_auth_id, google_auth_id, device_token } =
        req.body;
      let query = { isDeleted: false };
      if (email) {
        query.email = email.toLowerCase();
        req.body.email = email.toLowerCase();
      } else if (facebook_auth_id) {
        query.facebook_auth_id = facebook_auth_id;
      } else if (google_auth_id) {
        query.google_auth_id = google_auth_id;
        if (!email) {
          throw constants.user.EMAIL_REQUIRED;
        }
      }

      query.role = role;

      let get_user = await Users.findOne(query);

      // -------------- If user found then login user -----------//
      if (get_user) {
        if (get_user && get_user.status == "deactive") {
          throw constants.user.USERNAME_DEACTIVE;
        }

        ensureAccountNotRejected(get_user, req.tenant);

        let token = jwt.sign(
          { user_id: get_user.id, firstName: get_user.firstName },
          { issuer: "upfilly", subject: get_user.email, audience: "upfilly" }
        );
        let refreshToken = jwt.sign(
          { user_id: get_user.id },
          { issuer: "refresh", subject: "user", audience: "upfilly" }
        );

        get_user.access_token = token;
        get_user.refresh_token = refreshToken;

        let updated_payload = {
          last_login: new_date,
        };

        if (device_token) {
          updated_payload.device_token = device_token;
        }

        delete get_user.stripe_customer_id;
        delete get_user.isVerified;
        delete get_user.status;

        return response.success(
          get_user,
          constants.user.SUCCESSFULLY_LOGGEDIN,
          req,
          res
        );
      }
      // -------------- If user found then login user -----------//

      // -------------- If user not found then creating users -----------//

      req.body.date_registered = new_date;
      req.body.status = "active";
      req.body.isVerified = "Y";
      req.body.my_code = Services.Referral.generate_referal_code();

      if (req.body.firstName && req.body.lastName) {
        req.body["fullName"] = req.body.firstName + " " + req.body.lastName;
      } else if (req.body.name) {
        req.body["fullName"] = req.body.name;
      }

      let newUser = await Users.create(req.body).fetch();
      if (newUser) {
        let token = jwt.sign(
          { user_id: newUser.id, firstName: newUser.firstName },
          { issuer: "upfilly", subject: newUser.email, audience: "upfilly" }
        );
        let refreshToken = jwt.sign(
          { user_id: newUser.id },
          { issuer: "refresh", subject: "user", audience: "upfilly" }
        );

        newUser.access_token = token;
        newUser.refresh_token = refreshToken;

        let updated_payload = {
          last_login: new_date,
        };

        if (device_token) {
          updated_payload.device_token = device_token;
        }

        delete newUser.stripe_customer_id;
        delete newUser.isVerified;
        delete newUser.status;

        return response.success(
          newUser,
          constants.user.SUCCESSFULLY_LOGGEDIN,
          req,
          res
        );
      }
      // -------------- If user not found then creating users -----------//

      throw constants.COMMON.SERVER_ERROR;
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  deleteUserWithoutAuth: async (req, res) => {
    try {
      let id = req.param("id");
      if (!id) {
        throw constants.user.ID_REQUIRED;
      }

      const delete_user = await Users.updateOne(
        { id: id },
        { isDeleted: true }
      );
      if (delete_user) {
        return response.success(null, constants.user.USER_DELETED, req, res);
      }
      throw constants.user.INVALID_ID;
    } catch (err) {
      return response.failed(null, `${err}`, req, res);
    }
  },

  googleLoginAuthentication: async (req, res) => {
    try {
      let oAuth2Client = new OAuth2Client({
        clientId: constant.GOOGLE_LOGIN.GOOGLE_CLIENT_ID,
        clientSecret: constant.GOOGLE_LOGIN.GOOGLE_CLIENT_SECRET,
        redirectUri: constant.GOOGLE_LOGIN.GOOGLE_LOGIN_REDIRECT,
      });
      const authUrl = oAuth2Client.generateAuthUrl({
        access_type: "offline",
        scope: [
          "https://www.googleapis.com/auth/userinfo.profile",
          "https://www.googleapis.com/auth/userinfo.email",
        ],
        prompt: "consent",
      });
      return res.status(200).json({
        success: true,
        data: authUrl,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: { code: 500, message: "" + err },
      });
    }
  },

  googleLogin: async (req, res) => {
    try {
      let oAuth2Client = new OAuth2Client({
        clientId: constant.GOOGLE_LOGIN.GOOGLE_CLIENT_ID,
        clientSecret: constant.GOOGLE_LOGIN.GOOGLE_CLIENT_SECRET,
        redirectUri: req.header("Referer")
          ? req.header("Referer") + "login"
          : constant.GOOGLE_LOGIN.GOOGLE_LOGIN_REDIRECT,
      });
      const { tokens } = await oAuth2Client.getToken(req.query.authCode);
      const accessToken = tokens.access_token;
      // Set the access token obtained from the authorization step
      let oauth2Client = new google.auth.OAuth2(); // create new auth client
      oauth2Client.setCredentials({ access_token: accessToken }); // use the new auth client with the access_token
      let oauth2 = google.oauth2({
        auth: oauth2Client,
        version: "v2",
      });

      let { data } = await oauth2.userinfo.get();

      // let userQuery = {}
      // userQuery.isDeleted = false
      // userQuery.$or = [
      //   { googleLoginId: { $regex: data.id, $options: 'i' } },
      //   { email: { $regex: data.email, $options: 'i' } }
      //   // Add more fields as needed
      // ];

      let new_date = new Date();
      let { campaign_unique_id, device_token } = req.body;
      let query = { isDeleted: false };
      if (data.email) {
        query.email = data.email.toLowerCase();
        req.body.email = data.email.toLowerCase();
      } else if (data.id) {
        query.google_auth_id = data.id;
      }

      if (campaign_unique_id && campaign_unique_id != "") {
        req.body.role = "affiliate";
      } else {
        req.body.role = "brand";
      }

      query.role = req.body.role;

      let get_user = await Users.findOne(query);

      // -------------- If user found then login user -----------//
      if (get_user) {
        if (get_user && get_user.status == "deactive") {
          throw constants.user.USERNAME_DEACTIVE;
        }

        ensureAccountNotRejected(get_user, req.tenant);

        let token = jwt.sign(
          { user_id: get_user.id, firstName: get_user.firstName },
          { issuer: "upfilly", subject: get_user.email, audience: "upfilly" }
        );
        let refreshToken = jwt.sign(
          { user_id: get_user.id },
          { issuer: "refresh", subject: "user", audience: "upfilly" }
        );

        get_user.access_token = token;
        get_user.refresh_token = refreshToken;

        let updated_payload = {
          last_login: new_date,
        };

        if (device_token) {
          updated_payload.device_token = device_token;
        }

        delete get_user.stripe_customer_id;
        delete get_user.isVerified;
        delete get_user.status;

        return response.success(
          get_user,
          constants.user.SUCCESSFULLY_LOGGEDIN,
          req,
          res
        );
      }
      // -------------- If user found then login user -----------//

      // -------------- If user not found then creating users -----------//

      req.body.date_registered = new_date;
      req.body.status = "active";
      req.body.isVerified = "Y";
      req.body.my_code = Services.Referral.generate_referal_code();
      req.body.firstName = data.given_name;
      req.body.lastName = data.family_name;

      if (data.given_name && data.family_name) {
        req.body["fullName"] = data.given_name + " " + data.family_name;
      } else if (req.body.fullName) {
        req.body["fullName"] = data.given_name;
      }

      if (["affiliate"].includes(req.body.role)) {
        let default_affiliate_group = await AffiliateManagement.findOne({
          isDefaultAffiliateGroup: true,
          isDeleted: false,
          status: "active",
        });
        if (default_affiliate_group) {
          req.body.affiliate_group = default_affiliate_group.id;
        }
      }

      let newUser = await Users.create(req.body).fetch();
      if (newUser) {
        let token = jwt.sign(
          { user_id: newUser.id, firstName: newUser.firstName },
          { issuer: "upfilly", subject: newUser.email, audience: "upfilly" }
        );
        let refreshToken = jwt.sign(
          { user_id: newUser.id },
          { issuer: "refresh", subject: "user", audience: "upfilly" }
        );

        newUser.access_token = token;
        newUser.refresh_token = refreshToken;

        let updated_payload = {
          last_login: new_date,
        };

        if (device_token) {
          updated_payload.device_token = device_token;
        }

        delete newUser.stripe_customer_id;
        delete newUser.isVerified;
        delete newUser.status;

        return response.success(
          newUser,
          constants.user.SUCCESSFULLY_LOGGEDIN,
          req,
          res
        );
      }

      /**---------------------------------------------------------------------------------------- */

      // let user = await db.users.findOne(userQuery).populate('role').populate('subRole')
      // if (user) {
      //   const token = jwt.sign(
      //     { id: user.id, role: user.role },
      //     process.env.JWT_SECRET,
      //     {
      //       expiresIn: '3000h',
      //     }
      //   );
      //   var userdata;
      //   userdata = Object.assign({}, user._doc);
      //   userdata['access_token'] = token;
      //   const updatedUser = await db.users.updateOne(
      //     { _id: userdata.id },
      //     { lastLogin: new Date() }
      //   );
      //   return res.status(200).json({
      //     success: true,
      //     message: constants.onBoarding.LOGIN_SUCCESS,
      //     data: userdata,
      //   });
      // } else {
      //   let newUser = {}
      //   const date = new Date();
      //   newUser['status'] = 'active';
      //   newUser['role'] = "64b15102b14de6c28838f7d2"
      //   newUser.firstName = data.given_name
      //   newUser.lastName = data.family_name
      //   if (data.name) {
      //     newUser.fullName = data.name
      //   }
      //   const password = data.id
      //   newUser.password = await bcrypt.hashSync(
      //     password,
      //     bcrypt.genSaltSync(10)
      //   );
      //   newUser.isVerified = 'Y';
      //   newUser.createdAt = new Date();
      //   newUser.updatedAt = new Date();
      //   newUser.isDeleted = false;
      //   newUser.email = data.email.toLowerCase();
      //   newUser.googleLoginId = data.id

      //   let createdUser = await db.users.create(newUser)
      //   var registeredUser = await Users.findById(createdUser.id ? createdUser.id : createdUser._id).populate('role').populate('subRole')
      //   const token = jwt.sign(
      //     { id: registeredUser.id, role: registeredUser.role },
      //     process.env.JWT_SECRET,
      //     {
      //       expiresIn: '3000h',
      //     }
      //   );
      //   var userdata;
      //   userdata = Object.assign({}, registeredUser._doc);
      //   userdata['access_token'] = token;
      //   userdata["social_login"] = true
      //   const updatedUser = await db.users.updateOne(
      //     { _id: userdata.id },
      //     { lastLogin: new Date() }
      //   );
      //   return res.status(200).json({
      //     success: true,
      //     message: constants.onBoarding.LOGIN_SUCCESS,
      //     data: userdata,
      //   });
      // }
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: { code: 500, message: "" + err },
      });
    }
  },
  getAllUsers: async (req, res) => {
    try {
      if (!req.identity || !req.identity.id) {
        throw constants.user.INVALID_USER;
      }
      let page = req.param("page") || 1;
      let count = req.param("count") || 10;
      let {
        search,
        role,
        isDeleted,
        status,
        sortBy,
        lat,
        lng,
        isTrusted,
        isFeatured,
        createBybrand_id,
        start_date,
        end_date,
        affiliate_group_id,
        cat_type,
        affiliate_type,
        invite_status,
        sub_category_id,
        category_id,
        sub_child_category_id,
        addedBy,
        request_status,
      } = req.query;
      let skipNo = (Number(page) - 1) * Number(count);
      let query = { isDeleted: false };

      if (search) {
        search = Services.Utils.remove_special_char_exept_underscores(search);
        query.$or = [
          { fullName: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { affiliate_code: { $regex: search, $options: "i" } },
          { firstName: { $regex: search, $options: "i" } },
          { lastName: { $regex: search, $options: "i" } },
          { mobileNo: { $regex: search, $options: "i" } },
          { work_phone: { $regex: search, $options: "i" } },
          { userName: { $regex: search, $options: "i" } },
        ];
      }

      // let sortquery = {};
      // if (sortBy) {
      //   let typeArr = [];
      //   typeArr = sortBy.split(" ");
      //   let sortType = typeArr[1];
      //   let field = typeArr[0];
      //   sortquery[field ? field : "createdAt"] = sortType
      //     ? sortType == "desc"
      //       ? -1
      //       : 1
      //     : -1;
      // } else {
      //   sortquery = { updatedAt: -1 };
      // }
      let sortquery = {};
      if (sortBy && typeof sortBy === "string") {
        const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
        const field = rawField || "createdAt";
        const sortType = rawOrder?.toLowerCase() === "asc" ? 1 : -1;
        sortquery[field] = sortType;
      } else {
        sortquery = { updatedAt: -1 };
      }

      if (req.identity.role == "admin") {
        query.role = { $nin: ["admin"] };
      } else {
        query.role = { $nin: ["admin", "team", ""] };
      }

      if (role) {
        query.role = role;
        if (role === "affiliate") {
          var lookupPipelineForbrandoraffiliate = {
            $lookup: {
              from: "affiliatebrandinvite",
              let: {
                affiliate_id: "$_id",
                isDeleted: false,
                brand_id: new ObjectId(req.identity.id),
              },
              // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ["$brand_id", "$$brand_id"] },
                        { $eq: ["$isDeleted", "$$isDeleted"] },
                        { $eq: ["$affiliate_id", "$$affiliate_id"] },
                      ],
                    },
                  },
                },
              ],
              as: "invite_affiliate_details",
            },
          };
          var upwindPipelineForBrandoraffiliate = {
            $unwind: {
              path: "$invite_affiliate_details",
              preserveNullAndEmptyArrays: true,
            },
          };
        } else {
          var lookupPipelineForbrandoraffiliate = {
            $lookup: {
              from: "affiliatebrandinvite",
              let: {
                affiliate_id: new ObjectId(req.identity.id),
                isDeleted: false,
                brand_id: "$_id",
              },
              // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ["$brand_id", "$$brand_id"] },
                        { $eq: ["$isDeleted", "$$isDeleted"] },
                        { $eq: ["$affiliate_id", "$$affiliate_id"] },
                      ],
                    },
                  },
                },
              ],
              as: "invite_affiliate_details",
            },
          };
          var upwindPipelineForBrandoraffiliate = {
            $unwind: {
              path: "$invite_affiliate_details",
              preserveNullAndEmptyArrays: true,
            },
          };
        }
      }
      if (status) {
        query.status = status;
      }
      if (invite_status) {
        query.invite_status = invite_status;
      }

      if (affiliate_type) {
        query.affiliate_type = affiliate_type;
      }

      if (request_status) {
        query.request_status = request_status;
      }

      if (isDeleted) {
        query.isDeleted = isDeleted
          ? isDeleted === "true"
          : true
          ? isDeleted
          : false;
      }

      if (isTrusted) {
        query.isTrusted = isTrusted
          ? isTrusted === "true"
          : true
          ? isTrusted
          : false;
      }

      if (isFeatured) {
        query.isFeatured = isFeatured
          ? isFeatured === "true"
          : true
          ? isFeatured
          : false;
      }

      if (createBybrand_id) {
        query.createdByBrand = new ObjectId(createBybrand_id);
      }

      if (addedBy) {
        query.addedBy = new ObjectId(addedBy);
      }

      if (category_id) {
        query.category_id = new ObjectId(category_id);
      }
      if (sub_child_category_id) {
        query.sub_child_category_id = new ObjectId(sub_child_category_id);
      }
      if (sub_category_id) {
        query.sub_category_id = new ObjectId(sub_category_id);
      }

      if (cat_type) {
        query.cat_type = cat_type;
      }

      // if (start_date && end_date) {
      //   query.createdAt = {
      //     $gte: new Date(start_date),
      //     $lte: new Date(end_date)
      //   }
      // }

      if (start_date && end_date) {
        var date = new Date(start_date);
        date.setDate(date.getDate());
        var Enddate = new Date(end_date);
        Enddate.setDate(Enddate.getDate() + 1);
        query.$and = [
          { createdAt: { $gte: date } },
          { createdAt: { $lte: Enddate } },
        ];
      }

      if (affiliate_group_id) {
        query.affiliate_group = {
          $in: await string_ids_toObjectIds_array(affiliate_group_id),
        };
      }
      // if (role != "users") {
      //   query.addedBy = { $eq: null };
      // }
      // console.log(JSON.stringify(query), '===========query');
      let pipeline = [
        {
          $lookup: {
            from: "affiliatemanagement",
            localField: "affiliate_group",
            foreignField: "_id",
            as: "affiliate_group_details",
          },
        },
        {
          $unwind: {
            path: "$affiliate_group_details",
            preserveNullAndEmptyArrays: true,
          },
        },

        role && (role === "brand" || role === "white_lable")
          ? {
              $lookup: {
                from: "affiliatebrandinvite",
                let: {
                  affiliate_id: "$_id",
                  isDeleted: false,
                  brand_id: new ObjectId(req.identity.id),
                },
                // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
                pipeline: [
                  {
                    $match: {
                      $expr: {
                        $and: [
                          { $eq: ["$brand_id", "$$brand_id"] },
                          { $eq: ["$isDeleted", "$$isDeleted"] },
                          { $eq: ["$affiliate_id", "$$affiliate_id"] },
                        ],
                      },
                    },
                  },
                ],
                as: "invite_affiliate_details",
              },
            }
          : {
              $lookup: {
                from: "affiliatebrandinvite",
                let: {
                  affiliate_id: new ObjectId(req.identity.id),
                  isDeleted: false,
                  brand_id: "$_id",
                },
                // let: { user_id: "$req.identity.id", fav_user_id: new ObjectId("64d076e86ecebee01af09d8c") },
                pipeline: [
                  {
                    $match: {
                      $expr: {
                        $and: [
                          { $eq: ["$brand_id", "$$brand_id"] },
                          { $eq: ["$isDeleted", "$$isDeleted"] },
                          { $eq: ["$affiliate_id", "$$affiliate_id"] },
                        ],
                      },
                    },
                  },
                ],
                as: "invite_affiliate_details",
              },
            },
        {
          $unwind: {
            path: "$invite_affiliate_details",
            preserveNullAndEmptyArrays: true,
          },
        },

        {
          $lookup: {
            from: "commoncategories",
            localField: "category_id",
            foreignField: "_id",
            as: "categories_details",
          },
        },
        {
          $unwind: {
            path: "$categories_details",
            preserveNullAndEmptyArrays: true,
          },
        },
      ];

      let projection = {
        $project: {
          id: "$_id",
          termandconditon: "$termandconditon",
          job_title: "$job_title",
          firstName: "$firstName",
          lastName: "$lastName",
          fullName: { $toLower: "$fullName" },
          email: "$email",
          role: "$role",
          image: "$image",
          logo: "$logo",
          taxId: "$taxId",
          company_name: "$company_name",
          company_registration_number: "$company_registration_number",
          address: "$address",
          country: "$country",
          company_url: "$company_url",
          billing_email: "$billing_email",
          industry: "$industry",
          sub_domain: "$sub_domain",
          tracking_hostname: "$tracking_hostname",
          white_label_address: "$white_label_address",
          white_label_progress: "$white_label_progress",
          stripe_key: "$stripe_key",
          stripe_environment: "$stripe_environment",
          stripe_currency: "$stripe_currency",
          stripe_statement_descriptor: "$stripe_statement_descriptor",
          canChangeProjectStatus: "$canChangeProjectStatus",
          mobileNo: "$mobileNo",
          work_phone: "$work_phone",
          affiliate_code: "$affiliate_code",
          affiliate_type: "$affiliate_type",
          social_media_platforms: "$social_media_platforms",
          createdByBrand: "$createdByBrand",
          affiliate_group: "$affiliate_group",
          affiliate_group_name: "$affiliate_group_details.group_name",
          invite_status: {
            $cond: [
              { $ifNull: ["$invite_affiliate_details.status", false] },
              "$invite_affiliate_details.status",
              "not_invited",
            ],
          },
          invite_affiliate_details_status: "$invite_affiliate_details.status",
          status: "$status",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
          isDeleted: "$isDeleted",
          addedBy: "$addedBy",
          location: "$location",
          isFeatured: "$isFeatured",
          isTrusted: "$isTrusted",
          category_id: "$category_id",
          cat_type: "$categories_details.cat_type",
          sub_category_id: "$sub_category_id",
          sub_child_category_id: "$sub_child_category_id",
          request_status: "$request_status",
          profile_completed: {
            $cond: [
              { $eq: ["$role", "affiliate"] },
              {
                $and: [
                  {
                    $or: [
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$fullName", ""] } } } }, 0] },
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$firstName", ""] } } } }, 0] },
                    ],
                  },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$email", ""] } } } }, 0] },
                  {
                    $or: [
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$mobileNo", ""] } } } }, 0] },
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$phone", ""] } } } }, 0] },
                      { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$work_phone", ""] } } } }, 0] },
                    ],
                  },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$address", ""] } } } }, 0] },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$country", ""] } } } }, 0] },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$city", ""] } } } }, 0] },
                  { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ["$affiliate_type", ""] } } } }, 0] },
                ],
              },
              { $ifNull: ["$profile_completed", false] },
            ],
          },
          timezone: "$timezone",
          currencies: "$currencies",
          defaultCurrency: "$defaultCurrency",
          propertyType: "$propertyType",
          userName: "$userName",
          affiliate_payment_method: "$affiliate_payment_method",
          bank_details: "$bank_details",
          paypal_details: "$paypal_details",
        },
      };
      pipeline.push(projection);
      pipeline.push({
        $match: query,
      });
      pipeline.push({
        $sort: sortquery,
      });
      if (lat && lng) {
        pipeline.unshift({
          $geoNear: {
            near: { type: "Point", coordinates: [Number(lng), Number(lat)] },
            distanceField: "dist.calculated",
            maxDistance: 200 * 1000, // in km to meter
            distanceMultiplier: 1 / 1000, // in km
            query: { isDeleted: false },
            spherical: true,
          },
        });
      }
      let totalResult = await db
        .collection("users")
        .aggregate(pipeline)
        .toArray();
      pipeline.push({
        $skip: Number(skipNo),
      });
      pipeline.push({
        $limit: Number(count),
      });

      let result = await db.collection("users").aggregate(pipeline).toArray();
      let resData = {
        total: totalResult ? totalResult.length : 0,
        data: result ? result : [],
      };
      if (!req.param("page") && !req.param("count")) {
        resData.data = totalResult ? totalResult : [];
      }

      await hydrateAffiliateCategoryDetailsFromMaster(resData.data);
      return response.success(resData, constants.user.FETCHED_ALL, req, res);
    } catch (error) {
      // console.log(error, "---err");
      return response.failed(null, `${error}`, req, res);
    }
  },

  //This api is used in admin side because now affiliate and brand request is sent to admin
  updateRequestStatus: async (req, res) => {
    try {
      const callerRole = String((req.identity && req.identity.role) || "").toLowerCase();
      if (!["admin", "brand", "white_lable", "white_label", "team", "staff"].includes(callerRole)) {
        return res.status(403).json({
          success: false,
          error: { code: 403, message: constants.COMMON.UNAUTHORIZED },
        });
      }

      const id = req.param("id");
      const rawStatus =
        req.param("request_status") !== undefined
          ? req.param("request_status")
          : req.param("status");
      const reason =
        req.body && req.body.reason !== undefined
          ? req.body.reason
          : req.param("reason");

      if (!id) {
        throw constants.user.ID_REQUIRED;
      }

      const norm = String(rawStatus || "").toLowerCase().trim();
      let normalizedStatus = null;
      if (["accepted", "accept", "approved", "approve"].includes(norm)) {
        normalizedStatus = "accepted";
      } else if (["rejected", "reject"].includes(norm)) {
        normalizedStatus = "rejected";
      } else if (norm === "pending") {
        normalizedStatus = "pending";
      }

      if (!normalizedStatus) {
        throw "status must be 'accepted' (or 'approved'), 'rejected', or 'pending'.";
      }

      const targetUser = await Users.findOne({ id: id, isDeleted: false });
      if (!targetUser) {
        throw constants.user.INVALID_ID;
      }

      if (
        ["accepted", "rejected"].includes(normalizedStatus) &&
        String(targetUser.role || "").toLowerCase() === "affiliate"
      ) {
        const missingFields = getAffiliateMissingProfileFields(targetUser);
        if (missingFields.length > 0) {
          return res.status(400).json({
            success: false,
            error: {
              code: 400,
              message: constants.user.AFFILIATE_PROFILE_INCOMPLETE,
              data: {
                profile_completed: false,
                missing_fields: missingFields,
              },
            },
          });
        }
      }

      const updateFields = { request_status: normalizedStatus };
      if (reason !== undefined) {
        updateFields.reason = reason ? String(reason).trim() : "";
      }
      if (normalizedStatus === "rejected") {
        updateFields.status = "deactive";
        updateFields.token_invalidated_at = new Date();
        updateFields.device_token = "";
      } else if (normalizedStatus === "accepted") {
        updateFields.status = "active";
        if (String(targetUser.role || "").toLowerCase() === "affiliate") {
          updateFields.profile_completed = true;
        }
      }

      const updateStatus = await Users.updateOne({ id: id }, updateFields);
      if (!updateStatus) {
        throw constants.user.INVALID_ID;
      }

      let emailSent = false;
      if (["accepted", "rejected"].includes(normalizedStatus)) {
        try {
          await Emails.OnboardingEmails.changeRequestStatus({
            id: updateStatus.id,
            reason: updateFields.reason !== undefined ? updateFields.reason : updateStatus.reason,
            status: updateStatus.request_status,
            subdomain: (req.tenant && req.tenant.subdomain) || updateStatus.sub_domain || "",
          });
          emailSent = true;
        } catch (emailErr) {
          if (typeof sails !== "undefined" && sails.log) {
            sails.log.warn("updateRequestStatus: failed sending email:", emailErr.message);
          }
        }
      }

      if (normalizedStatus === "accepted") {
        const allPublicCampaigns = await Campaign.find({
          isDeleted: false,
          access_type: "public",
        });
        if (allPublicCampaigns && allPublicCampaigns.length > 0) {
          await Promise.all(
            allPublicCampaigns.map(async (campaign) => {
              const existingAssoc = await BrandAffiliateAssociation.findOne({
                affiliate_id: id,
                campaign_id: campaign.id,
                brand_id: campaign.brand_id,
              });
              if (!existingAssoc) {
                return BrandAffiliateAssociation.create({
                  affiliate_id: id,
                  campaign_id: campaign.id,
                  brand_id: campaign.brand_id,
                  addedBy: req.identity.id,
                });
              }
            })
          );
        }
      }

      return res.status(200).json({
        success: true,
        message: `Request ${updateStatus.request_status} successfully`,
        email_sent: emailSent,
        data: updateStatus,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { message: `${err}` },
      });
    }
  },

  getAllUserName: async (req, res) => {
    try {
      let page = req.param("page") || 1;
      let count = req.param("count") || 10;
      let {
        search,
        // role,
        isDeleted,
        status,
        sortBy,
        // lat,
        // lng,
        // start_date,
        // end_date,
        // addedBy,
        // request_status,
      } = req.query;
      let skipNo = (Number(page) - 1) * Number(count);
      let query = { isDeleted: false };

      if (search) {
        search = Services.Utils.remove_special_char_exept_underscores(search);
        query.$or = [{ userName: { $regex: search, $options: "i" } }];
      }

      let sortquery = {};
      if (sortBy) {
        let typeArr = [];
        typeArr = sortBy.split(" ");
        let sortType = typeArr[1];
        let field = typeArr[0];
        sortquery[field ? field : "createdAt"] = sortType
          ? sortType == "desc"
            ? -1
            : 1
          : -1;
      } else {
        sortquery = { updatedAt: -1 };
      }

      query.role = { $nin: ["admin", "team", ""] };

      if (status) {
        query.status = status;
      }

      if (isDeleted) {
        query.isDeleted = isDeleted
          ? isDeleted === "true"
          : true
          ? isDeleted
          : false;
      }

      let pipeline = [
        {
          $lookup: {
            from: "affiliatemanagement",
            localField: "affiliate_group",
            foreignField: "_id",
            as: "affiliate_group_details",
          },
        },
        {
          $unwind: {
            path: "$affiliate_group_details",
            preserveNullAndEmptyArrays: true,
          },
        },
      ];

      let projection = {
        $project: {
          id: "$_id",
          termandconditon: "$termandconditon",
          job_title: "$job_title",
          firstName: "$firstName",
          lastName: "$lastName",
          fullName: "$fullName",
          email: "$email",
          role: "$role",
          image: "$image",
          logo: "$logo",
          company_name: "$company_name",
          company_registration_number: "$company_registration_number",
          address: "$address",
          country: "$country",
          taxId: "$taxId",
          mobileNo: "$mobileNo",
          company_url: "$company_url",
          billing_email: "$billing_email",
          work_phone: "$work_phone",
          industry: "$industry",
          sub_domain: "$sub_domain",
          tracking_hostname: "$tracking_hostname",
          white_label_address: "$white_label_address",
          white_label_progress: "$white_label_progress",
          stripe_key: "$stripe_key",
          stripe_environment: "$stripe_environment",
          stripe_currency: "$stripe_currency",
          stripe_statement_descriptor: "$stripe_statement_descriptor",

          // invite_status: {
          //   $cond: [
          //     { $ifNull: ["$invite_affiliate_details.status", false] },
          //     "$invite_affiliate_details.status",
          //     "not_invited",
          //   ],
          // },
          // invite_affiliate_details_status: "$invite_affiliate_details.status",
          status: "$status",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
          isDeleted: "$isDeleted",
          addedBy: "$addedBy",
          location: "$location",
          userName: "$userName",
        },
      };
      pipeline.push(projection);
      pipeline.push({
        $match: query,
      });
      pipeline.push({
        $sort: sortquery,
      });

      let totalResult = await db
        .collection("users")
        .aggregate(pipeline)
        .toArray();
      pipeline.push({
        $skip: Number(skipNo),
      });
      pipeline.push({
        $limit: Number(count),
      });

      let result = await db.collection("users").aggregate(pipeline).toArray();
      let resData = {
        total: totalResult ? totalResult.length : 0,
        data: result ? result : [],
      };
      if (!req.param("page") && !req.param("count")) {
        resData.data = totalResult ? totalResult : [];
      }

      await hydrateAffiliateCategoryDetailsFromMaster(resData.data);
      return response.success(resData, constants.user.FETCH, req, res);
    } catch (error) {
      console.log(error, "---err");
      return response.failed(null, `${error}`, req, res);
    }
  },

  userNameCheck: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.userName(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      const userName = req.body.userName
        ? String(req.body.userName).trim().toLowerCase()
        : "";

      if (!userName) {
        return response.failed(null, "Username is required", req, res);
      }

      const existingUsers = await Users.find({
        where: {
          userName: userName,
          isDeleted: false,
        },
        limit: 1,
        select: ["id"],
      });

      if (existingUsers && existingUsers.length > 0) {
        return response.failed(null, constants.user.USERNAME, req, res);
      }

      return response.success(null, constants.user.USERNAMENOTEXIST, req, res);
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  //   userNameCheck: async (req, res) => {
  //   try {
  //     const allUsers = await Users.find({ isDeleted: false }).sort('createdAt ASC');

  //     let counter = 1;

  //     for (const user of allUsers) {
  //       const fullName = `${user.firstName || ''}${user.lastName || ''}`.trim();

  //       const newUsername = generateUserNameFromJSON({
  //         fullName,
  //         number: counter
  //       });

  //       await Users.updateOne({ id: user.id }).set({
  //         userName: newUsername,
  //       });

  //       counter++;
  //     }

  //     return response.success(null, constants.user.USERNAMENOTEXIST, req, res);
  //   } catch (error) {
  //     console.log("err", error);
  //     return response.failed(null, `${error}`, req, res);
  //   }
  // },

  registerWithBrandId: async (req, res) => {
    try {
      let validation_result = await Validations.UserValidations.register(
        req,
        res
      );

      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      let { firstName, lastName, email, brand_name, role, brand_id } = req.body;
      if (req.body.firstName) {
        req.body.firstName = firstName.toLowerCase();
      }

      if (req.body.lastName) {
        req.body.lastName = lastName.toLowerCase();
      }

      if (req.body.email) {
        req.body.email = email.toLowerCase();
      }
      normalizeAffiliatePaymentFields(req.body);

      if (req.body.brand_name) {
        req.body.brand_name = brand_name.toLowerCase();
      }

      let get_user = await Users.findOne({
        email: req.body.email.toLowerCase(),
        isDeleted: false,
      });
      if (get_user) {
        throw constants.user.EMAIL_EXIST;
      }

      if (req.body.firstName && req.body.lastName) {
        req.body["fullName"] = `${req.body.firstName} ${req.body.lastName}`;
      } else if (req.body.fullName) {
        req.body["firstName"] = req.body.fullName;
      }

      req.body.isVerified = "Y";

      let get_brandId = await Users.findOne({
        id: req.body.brand_id,
        isDeleted: false,
      });
      if (!get_brandId) {
        throw constants.user.BRAND_ID_NOTEXIST;
      }

      req.body.my_code = Services.Referral.generate_referal_code();

      let add_user = await Users.create(req.body).fetch();
      if (add_user.request_status == "accepted") {
        let allPublicCampaigns = await Campaign.findOne({
          isDeleted: false,
          isDefault: true,
          brand_id: brand_id,
        });
        console.log("allPublicCampaigns", allPublicCampaigns);
        if (allPublicCampaigns) {
          await BrandAffiliateAssociation.create({
            affiliate_id: add_user.id,
            campaign_id: allPublicCampaigns.id,
            brand_id: brand_id,
            status: "accepted",
            source: "campaign",
          });
        }

        return response.success(
          add_user,
          constants.user.SUCCESSFULLY_REGISTERED,
          req,
          res
        );
      }
    } catch (err) {
      console.log("err", err);
      return response.failed(null, `${err}`, req, res);
    }
  },
};
