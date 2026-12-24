/**
 * CampaignController
 *
 * @description :: Server-side actions for handling incoming requests.
 * @help        :: See https://sailsjs.com/docs/concepts/actions
 */

const response = require("../services/Response");
const constants = require("../../config/constants").constants;
const db = sails.getDatastore().manager;
const Validations = require("../Validations/index");
const Services = require("../services/index");
const ObjectId = require("mongodb").ObjectId;
const Emails = require("../Emails/index");
const credentials = require("../../config/local.js"); //sails.config.env.production;
const multiTenant = require("../utils/multiTenant");

function extractCategoryId(entry) {
  if (!entry) return "";
  if (typeof entry === "string") return entry.trim();
  if (typeof entry === "object") {
    return String(entry.id || entry._id || entry).trim();
  }
  return String(entry).trim();
}

/**
 * Resolve category/subcategory/sub-child-category { id, name } entries from Master DB
 * with fallback to the active datastore model when Master DB is unavailable.
 */
async function resolveCategoryEntriesFromMaster(entries, collectionName, fallbackModel) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const cleanIds = entries.map(extractCategoryId).filter(Boolean);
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
          docs.map((doc) => [String(doc._id), { id: String(doc._id), name: doc.name }])
        );
        const resolved = cleanIds.map((id) => byId.get(id)).filter(Boolean);
        if (resolved.length > 0) {
          return resolved;
        }
      }
    }
  } catch (err) {
    console.warn(`CampaignController: failed fetching ${collectionName} from master:`, err.message);
  }

  if (!fallbackModel || typeof fallbackModel.findOne !== "function") return [];
  const fallbackDocs = await Promise.all(
    cleanIds.map((catId) => fallbackModel.findOne({ id: catId }).select(["id", "name"]))
  );
  return fallbackDocs.filter(Boolean);
}

/**
 * Hydrate category_detail, sub_category_detail, and sub_child_category_detail from Master DB
 * when tenant $lookup returns empty arrays for non-empty category ID arrays.
 */
async function hydrateCampaignCategoryDetails(records) {
  if (!Array.isArray(records) || records.length === 0) return records;

  const needCatIds = [];
  const needSubCatIds = [];
  const needSubChildIds = [];

  for (const row of records) {
    if (!row) continue;
    if ((!row.category_detail || row.category_detail.length === 0) && Array.isArray(row.category) && row.category.length > 0) {
      row.category.forEach((c) => needCatIds.push(extractCategoryId(c)));
    }
    if ((!row.sub_category_detail || row.sub_category_detail.length === 0) && Array.isArray(row.sub_category) && row.sub_category.length > 0) {
      row.sub_category.forEach((c) => needSubCatIds.push(extractCategoryId(c)));
    }
    if ((!row.sub_child_category_detail || row.sub_child_category_detail.length === 0) && Array.isArray(row.sub_child_category) && row.sub_child_category.length > 0) {
      row.sub_child_category.forEach((c) => needSubChildIds.push(extractCategoryId(c)));
    }
  }

  if (needCatIds.length === 0 && needSubCatIds.length === 0 && needSubChildIds.length === 0) {
    return records;
  }

  const [catList, subCatList, subChildList] = await Promise.all([
    resolveCategoryEntriesFromMaster(
      Array.from(new Set(needCatIds.filter(Boolean))),
      "commoncategories",
      typeof CommonCategories !== "undefined" ? CommonCategories : null
    ),
    resolveCategoryEntriesFromMaster(
      Array.from(new Set(needSubCatIds.filter(Boolean))),
      "commoncategories",
      typeof CommonCategories !== "undefined" ? CommonCategories : null
    ),
    resolveCategoryEntriesFromMaster(
      Array.from(new Set(needSubChildIds.filter(Boolean))),
      "subchildcategory",
      typeof SubChildCategory !== "undefined" ? SubChildCategory : null
    ),
  ]);

  const toLookupMap = (list) =>
    new Map(list.map((d) => [String(d.id), { _id: d.id, id: d.id, name: d.name }]));
  const catMap = toLookupMap(catList);
  const subCatMap = toLookupMap(subCatList);
  const subChildMap = toLookupMap(subChildList);

  for (const row of records) {
    if (!row) continue;
    if ((!row.category_detail || row.category_detail.length === 0) && Array.isArray(row.category) && row.category.length > 0) {
      row.category_detail = row.category.map((c) => catMap.get(extractCategoryId(c))).filter(Boolean);
    }
    if ((!row.sub_category_detail || row.sub_category_detail.length === 0) && Array.isArray(row.sub_category) && row.sub_category.length > 0) {
      row.sub_category_detail = row.sub_category.map((c) => subCatMap.get(extractCategoryId(c))).filter(Boolean);
    }
    if ((!row.sub_child_category_detail || row.sub_child_category_detail.length === 0) && Array.isArray(row.sub_child_category) && row.sub_child_category.length > 0) {
      row.sub_child_category_detail = row.sub_child_category.map((c) => subChildMap.get(extractCategoryId(c))).filter(Boolean);
    }
  }

  return records;
}

generateName = function () {
  // action are perform to generate random name for every file
  var uuid = require("uuid");
  var randomStr = uuid.v4();
  var date = new Date();
  var currentDate = date.valueOf();

  retVal = randomStr + currentDate;
  return retVal;
};

generateRandom8DigitNumber = function () {
  const min = 10000000; // 8-digit number starts at 10000000
  const max = 99999999; // 8-digit number ends at 99999999
  return Math.floor(Math.random() * (max - min + 1)) + min;
};

/**
 * Synchronizes BrandAffiliateAssociation rows for a campaign's assigned affiliates.
 * For automatic approval campaigns, assigned affiliates are marked accepted right away.
 */
const syncPrivateCampaignAffiliates = async ({
  campaignId,
  brandId,
  affiliateIds,
  actorId,
  actorFullName,
  campaignName,
  campaignType,
  removeUnlisted = false,
}) => {
  const normalizedIds = [
    ...new Set(
      (Array.isArray(affiliateIds) ? affiliateIds : [])
        .map((item) => {
          if (!item) return null;
          if (typeof item === "string") return item.trim() || null;
          if (typeof item === "object") {
            if (item.affiliate_id) {
              return typeof item.affiliate_id === "object"
                ? String(item.affiliate_id.id || item.affiliate_id._id || "")
                : String(item.affiliate_id);
            }
            if (item.id || item._id) return String(item.id || item._id);
          }
          return null;
        })
        .filter(Boolean)
    ),
  ];

  const isAutomatic = campaignType === "automatic";
  const existingAssociations = await BrandAffiliateAssociation.find({
    campaign_id: campaignId,
    brand_id: brandId,
    isDeleted: false,
  });

  const existingByAffiliate = new Map();
  for (const assoc of existingAssociations) {
    const key = String(assoc.affiliate_id);
    if (!existingByAffiliate.has(key)) {
      existingByAffiliate.set(key, []);
    }
    existingByAffiliate.get(key).push(assoc);
  }

  const targetSet = new Set(normalizedIds);

  if (removeUnlisted) {
    for (const assoc of existingAssociations) {
      if (!targetSet.has(String(assoc.affiliate_id))) {
        await BrandAffiliateAssociation.updateOne({ id: assoc.id }).set({
          isDeleted: true,
          isActive: false,
          status: "removed",
          updatedBy: actorId,
        });
      }
    }
  }

  const newlyAssignedIds = [];

  for (const affId of normalizedIds) {
    const matching = existingByAffiliate.get(affId) || [];

    if (matching.length > 0) {
      const primary = matching[0];
      if (matching.length > 1) {
        const duplicateIds = matching.slice(1).map((m) => m.id);
        await BrandAffiliateAssociation.update({ id: duplicateIds }).set({
          isDeleted: true,
          isActive: false,
          updatedBy: actorId,
        });
      }

      if (isAutomatic && primary.status !== "accepted") {
        const hasActive = await BrandAffiliateAssociation.findOne({
          affiliate_id: affId,
          brand_id: brandId,
          isDeleted: false,
          isActive: true,
          id: { "!=": primary.id },
        });
        await BrandAffiliateAssociation.updateOne({ id: primary.id }).set({
          status: "accepted",
          accepted_at: new Date(),
          isActive: !hasActive,
          updatedBy: actorId,
        });
      } else if (
        !isAutomatic &&
        ["removed", "rejected"].includes(primary.status)
      ) {
        await BrandAffiliateAssociation.updateOne({ id: primary.id }).set({
          status: "pending",
          isActive: false,
          updatedBy: actorId,
        });
      }
    } else {
      const payload = {
        affiliate_id: affId,
        campaign_id: campaignId,
        brand_id: brandId,
        addedBy: actorId,
        source: "campaign",
      };

      if (isAutomatic) {
        const hasActive = await BrandAffiliateAssociation.findOne({
          affiliate_id: affId,
          brand_id: brandId,
          isDeleted: false,
          isActive: true,
        });
        payload.status = "accepted";
        payload.accepted_at = new Date();
        payload.isActive = !hasActive;
      }

      await BrandAffiliateAssociation.create(payload);
      newlyAssignedIds.push(affId);
    }
  }

  for (const current_affiliate_id of newlyAssignedIds) {
    await Notifications.create({
      send_to: current_affiliate_id,
      title: `Campaign | ${Services.Utils.title_case(campaignName)} | ${Services.Utils.title_case(actorFullName || "")}`,
      message: `You have a new campaign request from ${Services.Utils.title_case(actorFullName || "")}`,
      type: "campaign",
      addedBy: actorId,
      campaign_id: campaignId,
    });
  }
};

exports.addCampaign = async (req, res) => {
  try {
    // if (req.identity.role !== "brand") {
    //     throw constants.COMMON.UNAUTHORIZED;
    // }

    let user_id = req.identity.id;

    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
    if (loggedInUser && loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            //account_manager: get_account_manager_detail.role
          });
        } else {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }

        if (!isPermissionExists) {
          throw "Permission not exists";
        }
      }
    }

    // return;
    let validation_result = await Validations.CampaignValidations.addCampaign(
      req,
      res,
    );

    if (validation_result && !validation_result.success) {
      throw validation_result.message;
    }
    let { event_type } = req.body;

    let get_campaign = await Campaign.findOne({
      name: req.body.name,
      isDeleted: false,
    });
    if (get_campaign) {
      throw constants.CAMPAIGN.ALREADY_EXIST;
    }

    req.body.addedBy = req.identity.id;
    let brand_id = req.body.brand_id;
    let get_brand = await Users.findOne({ id: brand_id, isDeleted: false });
    if (!get_brand) {
      return response.failed(
        null,
        constants.CAMPAIGN.INVALID_BRAND_ID,
        req,
        res,
      );
    }

    if (req.body.isDefault) {
      //make all other campaigns non-default
      await Campaign.update({ brand_id: brand_id, isDefault: true }).set({
        isDefault: false,
      });
    } else {
      let defaultCampaign = await Campaign.findOne({
        brand_id: brand_id,
        isDefault: true,
        isDeleted: false,
      });
      if (!defaultCampaign) {
        req.body.isDefault = true;
      }
    }

    if (req.body.affiliate_id === null) {
      delete req.body.affiliate_id;
    }

    req.body.campaign_unique_id = generateRandom8DigitNumber();
    let affiliate_id_list;
    if (req.body.access_type === "private") {
      affiliate_id_list = Array.isArray(req.body.affiliate_id) ? [...req.body.affiliate_id] : [];
    } else {
      affiliate_id_list = await Users.find({
        role: "affiliate",
        isDeleted: false,
      });
      affiliate_id_list = affiliate_id_list.map((affiliate) => affiliate.id);
    }
    let add_campaign = await Campaign.create(req.body).fetch();

    if (add_campaign) {
      if (req.body.access_type === "private") {
        await syncPrivateCampaignAffiliates({
          campaignId: add_campaign.id,
          brandId: brand_id,
          affiliateIds: affiliate_id_list,
          actorId: req.identity.id,
          actorFullName: req.identity.fullName,
          campaignName: add_campaign.name,
          campaignType: add_campaign.campaign_type,
          removeUnlisted: false,
        });
      } else {
        //Create entries for all these affiliates in PublicPrivateCampaigns table
        let createPPCampaignsPromises = affiliate_id_list.map((id) => {
          return BrandAffiliateAssociation.create({
            affiliate_id: id,
            campaign_id: add_campaign.id,
            brand_id: brand_id,
            addedBy: req.identity.id,
          });
        });

        // Wait for all the promises to resolve
        await Promise.all(createPPCampaignsPromises);
        for (let current_affiliate_id of affiliate_id_list) {
          let notification_payload = {};
          notification_payload.send_to = current_affiliate_id;
          notification_payload.title = `Campaign | ${Services.Utils.title_case(add_campaign.name)} | ${Services.Utils.title_case(req.identity.fullName)}`;
          notification_payload.message = `You have a new campaign request from ${Services.Utils.title_case(req.identity.fullName)}`;
          notification_payload.type = "campaign";
          notification_payload.addedBy = req.identity.id;
          notification_payload.campaign_id = add_campaign.id;
          let create_notification =
            await Notifications.create(notification_payload).fetch();
        }
      }
      //------------------------Create Logs here -------------------------------
      if (add_campaign) {
        if (["operator", "super_user"].includes(req.identity.role)) {
          let get_account_manager = await Users.findOne({
            id: req.identity.addedBy,
            isDeleted: false,
          });
          await Services.activityHistoryServices.create_activity_history(
            req.identity.id,
            "campaign",
            "created",
            add_campaign,
            add_campaign,
            get_account_manager.id ? get_account_manager.id : null,
          );
        } else if (["brand"].includes(req.identity.role)) {
          let get_all_admin = await Services.UserServices.get_users_with_role([
            "admin",
          ]);
          let get_account_manager = get_all_admin[0].id;
          await Services.activityHistoryServices.create_activity_history(
            req.identity.id,
            "campaign",
            "created",
            add_campaign,
            add_campaign,
            get_account_manager ? get_account_manager.id : null,
          );
        }
      }
      // Return the persisted record (including its id) so the client can load
      // the same campaign through GET /campaign?id=<id>.
      return response.success(add_campaign, constants.CAMPAIGN.ADDED, req, res);
    }
    throw constants.COMMON.SERVER_ERROR;
  } catch (error) {
    return response.failed(null, `${error}`, req, res);
  }
};

exports.editCampaign = async (req, res) => {
  try {
    let user_id = req.identity.id;

    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
    if (loggedInUser && loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            //account_manager: get_account_manager_detail.role
          });
        } else {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }

        if (!isPermissionExists) {
          throw "Permission not exists";
        }
      }
    }

    let validation_result = await Validations.CampaignValidations.editCampaign(
      req,
      res,
    );

    if (validation_result && !validation_result.success) {
      throw validation_result.message;
    }

    let { id } = req.body;

    let get_campaign = await Campaign.findOne({ id: id, isDeleted: false });
    if (!get_campaign) {
      throw constants.CAMPAIGN.INVALID_ID;
    }

    if (![get_campaign.brand_id].includes(req.identity.id)) {
      throw constants.COMMON.UNAUTHORIZED;
    }

    if (req.body.isDefault) {
      //make all other campaigns non-default
      req.body.isDefault = req.body.isDefault === "true" ? true : false;
      if (req.body.isDefault)
        await Campaign.update({
          brand_id: req.body.brand_id,
          isDefault: true,
        }).set({ isDefault: false });
    }

    const hasAffiliateArray = Array.isArray(req.body.affiliate_id);
    const incomingAffiliateIds = hasAffiliateArray
      ? [...req.body.affiliate_id]
      : null;

    if (req.body.affiliate_id === null || hasAffiliateArray) {
      delete req.body.affiliate_id;
    }
    req.body.updatedBy = req.identity.id;
    let edit_campaign = await Campaign.updateOne({ id: id }).set(req.body);
    if (edit_campaign) {
      if (hasAffiliateArray) {
        const effectiveAccessType =
          edit_campaign.access_type || get_campaign.access_type;
        await syncPrivateCampaignAffiliates({
          campaignId: id,
          brandId: get_campaign.brand_id,
          affiliateIds: incomingAffiliateIds,
          actorId: req.identity.id,
          actorFullName: req.identity.fullName,
          campaignName: edit_campaign.name || get_campaign.name,
          campaignType:
            edit_campaign.campaign_type || get_campaign.campaign_type,
          removeUnlisted: effectiveAccessType === "private",
        });
      }
      if (["operator", "super_user"].includes(req.identity.role)) {
        let get_account_manager = await Users.findOne({
          id: req.identity.addedBy,
          isDeleted: false,
        });

        await Services.activityHistoryServices.create_activity_history(
          req.identity.id,
          "campaign",
          "created",
          edit_campaign,
          get_campaign,
          get_account_manager.id ? get_account_manager.id : null,
        );
      } else if (["brand"].includes(req.identity.role)) {
        let get_all_admin = await Services.UserServices.get_users_with_role([
          "admin",
        ]);
        let get_account_manager = get_all_admin[0].id;

        await Services.activityHistoryServices.create_activity_history(
          req.identity.id,
          "campaign",
          "created",
          edit_campaign,
          get_campaign,
          get_account_manager ? get_account_manager.id : null,
        );
      }
      return response.success(null, constants.CAMPAIGN.UPDATED, req, res);
    }
    throw constants.COMMON.SERVER_ERROR;
  } catch (error) {
    return response.failed(null, `${error}`, req, res);
  }
};

exports.listPublicCampaignsOfAllBrands = async (req, res) => {
  try {
    let campaigns = await Campaign.find({
      access_type: "public",
      isDeleted: false,
    }).populate("brand_id");
    return response.success(
      campaigns,
      constants.CAMPAIGN.FETCHED_ALL,
      req,
      res,
    );
  } catch (err) {
    return response.failed(null, `${err}`, req, res);
  }
};

// exports.getAllCampaignRequestsForAffiliate = async (req, res) => {
//     try {
//         let user_id = req.identity.id;
//         let { category, sub_category, category_type, sub_child_category, region, search, isDeleted, status, sortBy, brand_id, affiliate_id } = req.query

//         let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
//         if (loggedInUser.addedBy) {

//             let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
//             if (get_account_manager_detail && get_account_manager_detail.role) {
//                 if (loggedInUser.role === 'brand' || loggedInUser.role === 'affiliate') {
//                     var isPermissionExists = await Permissions.findOne({
//                         role: loggedInUser.role,
//                         //account_manager: get_account_manager_detail.role
//                     });
//                 }
//                 else {
//                     var isPermissionExists = await Permissions.findOne({
//                         role: loggedInUser.role,
//                         account_manager: get_account_manager_detail.role
//                     });
//                 }
//                 if (!isPermissionExists) {
//                     throw "Permission not exists";
//                 }
//             }
//         }

//         let query = {};
//         let new_query = {}
//         let count = req.param('count') || 10;
//         let page = req.param('page') || 1;
//         let skipNo = (Number(page) - 1) * Number(count);

//         // if (search) {
//         //     search = Services.Utils.remove_special_char_exept_underscores(search);
//         //     query.$or = [

//         //     ]
//         //     new_query.$or = [
//         //         { "campaign_name": { $regex: search, '$options': 'i' } }

//         //     ]
//         // }

//         if (search && search.trim()) {
//             search = Services.Utils.remove_special_char_exept_underscores(search.trim());

//             new_query.$or = [
//                 { "campaign_name": { $regex: search, '$options': 'i' } }
//             ];
//         }

//         query.isDeleted = false;

//         if (status) {
//             query.$or = [
//                 { source: "campaign", status: status }
//             ];
//             // if(status != 'accepted') {
//             //     query.$or = [
//             //         {source: "campaign", status: status}
//             //     ];
//             // }
//         } else {
//             query.$or = [
//                 { source: "campaign", status: "accepted" },
//                 { source: "campaign", status: "rejected" },
//                 { source: "campaign", status: "pending" },
//                 { source: "campaign", status: "requested" },
//                 { source: "campaign", status: "removed" },
//                 { source: "invite", status: "accepted" },
//                 { source: "make_offer", status: "accepted" },
//                 { source: "affiliate_request", status: "accepted" }
//             ]
//         }

//         if (brand_id) {
//             query.campaign_detail.brand_id = new ObjectId(brand_id);
//         }

//         if (affiliate_id) {
//             query.affiliate_id = new ObjectId(affiliate_id);
//         }
//         // new_query.campaign_commission = { $gt: 0 }
//         let sortquery = {};

//         if (sortBy && typeof sortBy === 'string') {
//             const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
//             const field = rawField || 'createdAt';
//             const sortType = rawOrder?.toLowerCase() === 'asc' ? 1 : -1;
//             sortquery[field] = sortType;
//         } else {
//             sortquery = { updatedAt: -1 };
//         }

//         if (sub_category) {
//             // query.sub_category_id = new ObjectId(sub_category_id);
//             sub_category = await Services.Utils.string_to_array(sub_category);
//             new_query.sub_category = { $in: sub_category }
//         }
//         if (category) {
//             category = await Services.Utils.string_to_array(category);
//             new_query.category = { $in: category }
//         }
//         if (category_type) {
//             category_type = await Services.Utils.string_to_array(category_type);
//             new_query.category_type = { $in: category_type }
//         }
//         if (sub_child_category) {
//             sub_child_category = await Services.Utils.string_to_array(sub_child_category);
//             new_query.sub_child_category = { $in: sub_child_category }
//         }
//         if (region) {
//             region = await Services.Utils.string_to_array(region);
//             new_query.region = { $in: region }
//         }
//         // Pipeline Stages
//         // console.log(new_query,'new_query')
//         // console.log(query,'query')
//         let pipeline = [
//             {
//                 $lookup: {
//                     from: "campaign",
//                     localField: "campaign_id",
//                     foreignField: "_id",
//                     as: "campaign_detail"
//                 }
//             },
//             {
//                 $unwind: {
//                     path: '$campaign_detail',
//                     preserveNullAndEmptyArrays: true
//                 }
//             },
//             {
//                 $lookup: {
//                     from: "users",
//                     localField: "brand_id",
//                     foreignField: "_id",
//                     as: "brand_detail"
//                 }
//             },
//             {
//                 $unwind: {
//                     path: '$brand_detail',
//                     preserveNullAndEmptyArrays: true
//                 }
//             },
//             // lookups for categories
//             {
//                 $lookup: {
//                     from: "commoncategories",
//                     localField: "campaign_detail.category",
//                     foreignField: "_id",
//                     as: "category_detail"
//                 }
//             },
//             {
//                 $unwind: {
//                     path: '$category_detail',
//                     preserveNullAndEmptyArrays: true
//                 }
//             },

//             {
//                 $lookup: {
//                     from: "commoncategories",
//                     localField: "campaign_detail.sub_category",
//                     foreignField: "_id",
//                     as: "sub_category_detail"
//                 }
//             },
//             {
//                 $unwind: {
//                     path: '$sub_category_detail',
//                     preserveNullAndEmptyArrays: true
//                 }
//             },

//             {
//                 $lookup: {
//                     from: "subchildcategory",
//                     localField: "campaign_detail.sub_child_category",
//                     foreignField: "_id",
//                     as: "sub_child_category_detail"
//                 }
//             },
//             {
//                 $unwind: {
//                     path: '$sub_child_category_detail',
//                     preserveNullAndEmptyArrays: true
//                 }
//             },

//             {
//                 $match: query
//             },
//             {
//                 $project: {
//                     affiliate_id: 1,
//                     campaign_id: 1,
//                     campaign_detail: "$campaign_detail",
//                     campaign_commission: "$campaign_detail.commission",
//                     campaign_name:  { $toLower: "$campaign_detail.name" },
//                     brand_id: 1,
//                     brand_detail: 1,
//                     brand_name: { $toLower: "$brand_detail.fullName" },
//                     isDeleted: 1,
//                     status: 1,
//                     deletedBy: 1,
//                     deletedAt: 1,
//                     updatedBy: 1,
//                     addedBy: 1,
//                     createdAt: 1,
//                     accepted_at: 1,
//                     updatedAt: 1,
//                     isActive: 1,
//                     category_detail: "$category_detail",
//                     sub_category_detail: "$sub_category_detail",
//                     sub_child_category_detail: "$sub_child_category_detail",
//                     category: "$campaign_detail.category",
//                     sub_category: "$campaign_detail.sub_category",
//                     category_type: "$campaign_detail.category_type",
//                     sub_child_category: "$campaign_detail.sub_child_category",
//                     region: "$campaign_detail.region",
//                     region_continents: "$campaign_detail.region_continents",
//                     lead_amount: "$campaign_detail.lead_amount",
//                     campaign_type: "$campaign_detail.campaign_type",
//                 }
//             },
//             { $match: new_query }
//         ];

//         let totalresult = await db.collection('brandaffiliateassociation').aggregate(pipeline).toArray();
//         pipeline.push({
//             $sort: sortquery,
//         });
//         pipeline.push({
//             $skip: Number(skipNo)
//         });
//         pipeline.push({
//             $limit: Number(count)
//         });

//         let result = await db.collection("brandaffiliateassociation").aggregate(pipeline).toArray();
//         let resData = {
//             total_count: totalresult ? totalresult.length : 0,
//             data: result ? result : [],
//         }
//         if (!req.param('page') && !req.param('count')) {
//             resData.data = totalresult ? totalresult : [];
//         }
//         return response.success(resData, constants.CAMPAIGN.FETCHED_ALL, req, res);

//     } catch (err) {
//         return response.failed(null, `${err}`, req, res);
//     }
// }
exports.getAllCampaignRequestsForAffiliate = async (req, res) => {
  try {
    let user_id = req.identity.id;
    let {
      category,
      sub_category,
      category_type,
      sub_child_category,
      region,
      search,
      isDeleted,
      status,
      sortBy,
      brand_id,
      affiliate_id,
    } = req.query;

    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });

    if (loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        let isPermissionExists;
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
          });
        } else {
          isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }
        if (!isPermissionExists) throw "Permission not exists";
      }
    }

    let query = { isDeleted: false };
    let new_query = {};

    let count = Number(req.query.count) || 10;
    let page = Number(req.query.page) || 1;
    let skipNo = (page - 1) * count;

    if (search && search.trim()) {
      search = Services.Utils.remove_special_char_exept_underscores(
        search.trim(),
      );
      new_query.$or = [{ campaign_name: { $regex: search, $options: "i" } }];
    }

    if (status) {
      query.$or = [{ status: status }];
    } else {
      query.$or = [
        { source: "campaign", status: "accepted" },
        { source: "campaign", status: "rejected" },
        { source: "campaign", status: "pending" },
        { source: "campaign", status: "requested" },
        { source: "campaign", status: "removed" },
        { source: "invite", status: "accepted" },
        { source: "make_offer", status: "accepted" },
        { source: "affiliate_request", status: "accepted" },
      ];
    }

    if (brand_id) {
      query["campaign_detail.brand_id"] = new ObjectId(brand_id);
    }

    if (affiliate_id) {
      query.affiliate_id = new ObjectId(affiliate_id);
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

    if (sub_category) {
      sub_category = await Services.Utils.string_to_array(sub_category);
      new_query.sub_category = { $in: sub_category };
    }
    if (category) {
      category = await Services.Utils.string_to_array(category);
      new_query.category = { $in: category };
    }
    if (category_type) {
      category_type = await Services.Utils.string_to_array(category_type);
      new_query.category_type = { $in: category_type };
    }
    if (sub_child_category) {
      sub_child_category =
        await Services.Utils.string_to_array(sub_child_category);
      new_query.sub_child_category = { $in: sub_child_category };
    }
    if (region) {
      region = await Services.Utils.string_to_array(region);
      new_query.region = { $in: region };
    }

    let basePipeline = [
      {
        $lookup: {
          from: "campaign",
          localField: "campaign_id",
          foreignField: "_id",
          as: "campaign_detail",
        },
      },
      {
        $unwind: {
          path: "$campaign_detail",
          preserveNullAndEmptyArrays: false,
        },
      },
      {
        $lookup: {
          from: "users",
          localField: "brand_id",
          foreignField: "_id",
          as: "brand_detail",
        },
      },
      {
        $unwind: {
          path: "$brand_detail",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: "commoncategories",
          localField: "campaign_detail.category",
          foreignField: "_id",
          as: "category_detail",
        },
      },
      {
        $unwind: {
          path: "$category_detail",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: "commoncategories",
          localField: "campaign_detail.sub_category",
          foreignField: "_id",
          as: "sub_category_detail",
        },
      },
      {
        $unwind: {
          path: "$sub_category_detail",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: "subchildcategory",
          localField: "campaign_detail.sub_child_category",
          foreignField: "_id",
          as: "sub_child_category_detail",
        },
      },
      {
        $unwind: {
          path: "$sub_child_category_detail",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $match: query,
      },
      {
        $project: {
          affiliate_id: 1,
          campaign_id: 1,
          campaign_detail: 1,
          campaign_commission: "$campaign_detail.commission",
          campaign_name: { $toLower: "$campaign_detail.name" },
          brand_id: 1,
          brand_detail: 1,
          brand_name: { $toLower: "$brand_detail.fullName" },
          isDeleted: 1,
          status: 1,
          deletedBy: 1,
          deletedAt: 1,
          updatedBy: 1,
          addedBy: 1,
          createdAt: 1,
          accepted_at: 1,
          updatedAt: 1,
          isActive: 1,
          category_detail: 1,
          sub_category_detail: 1,
          sub_child_category_detail: 1,
          category: "$campaign_detail.category",
          sub_category: "$campaign_detail.sub_category",
          category_type: "$campaign_detail.category_type",
          sub_child_category: "$campaign_detail.sub_child_category",
          region: "$campaign_detail.region",
          region_continents: "$campaign_detail.region_continents",
          lead_amount: "$campaign_detail.lead_amount",
          campaign_type: "$campaign_detail.campaign_type",
          source: 1,
        },
      },
      {
        $match: new_query,
      },
      {
        $addFields: {
          _dedupIsActiveRank: { $cond: [{ $eq: ["$isActive", true] }, 1, 0] },
          _dedupStatusRank: {
            $switch: {
              branches: [
                { case: { $eq: ["$status", "accepted"] }, then: 5 },
                { case: { $eq: ["$status", "requested"] }, then: 4 },
                { case: { $eq: ["$status", "pending"] }, then: 3 },
                { case: { $eq: ["$status", "rejected"] }, then: 2 },
              ],
              default: 1,
            },
          },
        },
      },
      {
        $sort: {
          _dedupIsActiveRank: -1,
          _dedupStatusRank: -1,
          updatedAt: -1,
          createdAt: -1,
          _id: -1,
        },
      },
      {
        $group: {
          _id: {
            affiliate_id: "$affiliate_id",
            campaign_id: "$campaign_id",
          },
          doc: { $first: "$$ROOT" },
        },
      },
      {
        $replaceRoot: { newRoot: "$doc" },
      },
      {
        $project: {
          _dedupIsActiveRank: 0,
          _dedupStatusRank: 0,
        },
      },
    ];

    let totalResult = await db
      .collection("brandaffiliateassociation")
      .aggregate(basePipeline, { allowDiskUse: true })
      .toArray();

    const paginatedPipeline = [
      ...basePipeline,
      { $sort: sortquery },
      { $skip: skipNo },
      { $limit: count },
    ];

    const result = await db
      .collection("brandaffiliateassociation")
      .aggregate(paginatedPipeline, { allowDiskUse: true })
      .toArray();

    const responseItems = req.query.page || req.query.count ? result : totalResult;
    await hydrateCampaignCategoryDetails(responseItems);

    const resData = {
      total_count: totalResult.length || 0,
      data: responseItems,
    };

    return response.success(resData, constants.CAMPAIGN.FETCHED_ALL, req, res);
  } catch (err) {
    return response.failed(null, `${err}`, req, res);
  }
};

exports.getAllCampaignsForBrand = async (req, res) => {
  try {
    let user_id = req.identity.id;
    let {
      category,
      sub_category,
      category_type,
      sub_child_category,
      region,
      status,
      isArchive,
      access_type,
      affiliate_ids,
    } = req.query;
    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
    if (loggedInUser && loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            //account_manager: get_account_manager_detail.role
          });
        } else {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }
        if (!isPermissionExists) {
          throw "Permission not exists";
        }
      }
    }

    let query = {};
    let new_query = {};
    let count = req.param("count") || 10;
    let page = req.param("page") || 1;
    let { search, sortBy, brand_id } = req.query;

    let skipNo = (Number(page) - 1) * Number(count);

    if (search && search.trim()) {
      search = Services.Utils.remove_special_char_exept_underscores(
        search.trim(),
      );

      new_query.$or = [
        { name: { $regex: search, $options: "i" } },
        { commissionToString: { $regex: search, $options: "i" } },
      ];
    }

    query.isDeleted = false;
    if (status) {
      query.status = status;
    }
    if (access_type) {
      query.access_type = access_type;
    }
    if (brand_id) {
      query.brand_id = new ObjectId(brand_id);
    }
    const brandObjectId = brand_id ? new ObjectId(brand_id) : new ObjectId(req.identity.id);

    let sortquery = {};
    if (sortBy && typeof sortBy === "string") {
      const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
      const field = rawField || "createdAt";
      const sortType = rawOrder?.toLowerCase() === "asc" ? 1 : -1;

      if (field === "event_type") {
        sortquery["event_type_length"] = sortType;
      } else {
        sortquery[field] = sortType;
      }
    } else {
      sortquery = { updatedAt: -1 };
    }

    if (sub_category) {
      // query.sub_category_id = new ObjectId(sub_category_id);
      sub_category =
        await Services.Utils.string_ids_toObjectIds_array(sub_category);
      query.sub_category = { $in: sub_category };
    }
    if (category) {
      query.category =
        await Services.Utils.string_ids_toObjectIds_array(category);
      query.category = { $in: category };
    }
    if (category_type) {
      category_type = await Services.Utils.string_to_array(category_type);
      query.category_type = { $in: category_type };
    }
    if (category_type) {
      sub_child_category =
        await Services.Utils.string_to_array(sub_child_category);
      query.sub_child_category = { $in: sub_child_category };
    }
    if (region) {
      query.region = { $in: [region] };
    }
    query.isArchive = isArchive == "true" ? true : false;

    let affiliateIdArray = [];
    if (affiliate_ids) {
      affiliateIdArray = affiliate_ids
        .split(",")
        .map((id) => new ObjectId(id.trim()));
    }

    // Pipeline Stages
    let pipeline = [
      {
        $lookup: {
          from: "commoncategories",
          let: { categoryIds: "$category" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: [
                    "$_id",
                    {
                      $map: {
                        input: "$$categoryIds",
                        as: "id",
                        in: { $toObjectId: "$$id" },
                      },
                    },
                  ],
                },
              },
            },
          ],
          as: "category_detail",
        },
      },

      // {
      //     $lookup: {
      //         from: "commoncategories",
      //         localField: "sub_category",
      //         foreignField: "_id",
      //         as: "sub_category_detail"
      //     }
      // },
      // {
      //     $unwind: {
      //         path: '$sub_category_detail',
      //         preserveNullAndEmptyArrays: true
      //     }
      // },
      {
        $lookup: {
          from: "commoncategories",
          let: { categoryIds: "$sub_category" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: [
                    "$_id",
                    {
                      $map: {
                        input: "$$categoryIds",
                        as: "id",
                        in: { $toObjectId: "$$id" },
                      },
                    },
                  ],
                },
              },
            },
          ],
          as: "sub_category_detail",
        },
      },

      // {
      //     $lookup: {
      //         from: "subchildcategory",
      //         localField: "sub_child_category",
      //         foreignField: "_id",
      //         as: "sub_child_category_detail"
      //     }
      // },
      // {
      //     $unwind: {
      //         path: '$sub_child_category_detail',
      //         preserveNullAndEmptyArrays: true
      //     }
      // },

      {
        $lookup: {
          from: "subchildcategory",
          let: { categoryIds: "$sub_child_category" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: [
                    "$_id",
                    {
                      $map: {
                        input: "$$categoryIds",
                        as: "id",
                        in: { $toObjectId: "$$id" },
                      },
                    },
                  ],
                },
              },
            },
          ],
          as: "sub_child_category_detail",
        },
      },

      {
        $lookup: {
          from: "brandaffiliateassociation",
          let: {
            brand_id: brandObjectId,
            campaign: "$_id",
            isDeleted: false,
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$brand_id", "$$brand_id"] },
                    { $eq: ["$campaign_id", "$$campaign"] },
                    { $eq: ["$status", "accepted"] },
                    { $eq: ["$isDeleted", "$$isDeleted"] },
                    { $ne: ["$affiliate_id", null] },
                  ],
                },
              },
            },
            {
              $group: {
                _id: "$affiliate_id",
              },
            },
          ],
          as: "affiliateCount",
        },
      },
      {
        $lookup: {
          from: "brandaffiliateassociation",
          let: {
            campaign_id: "$_id",
            brand_id: brandObjectId,
            affiliateIds: affiliateIdArray,
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$brand_id", "$$brand_id"] },
                    { $eq: ["$campaign_id", "$$campaign_id"] },
                    { $eq: ["$status", "accepted"] },
                    { $eq: ["$isActive", true] },
                    { $eq: ["$isDeleted", false] },
                    { $in: ["$affiliate_id", "$$affiliateIds"] }, // ← Correct filtering
                  ],
                },
              },
            },
          ],
          as: "filtered_affiliates",
        },
      },
      {
        $match: {
          ...(affiliateIdArray.length > 0
            ? { filtered_affiliates: { $ne: [] } }
            : {}),
        },
      },
      {
        $addFields: {
          event_type_length: { $size: { $ifNull: ["$event_type", []] } },
        },
      },

      {
        $match: query,
      },
      {
        $project: {
          _id: 1,
          brand_id: 1,
          parent_id: 1,
          parent_role: 1,
          name: { $toLower: "$name" },
          description: 1,
          images: 1,
          documents: 1,
          videos: 1,
          access_type: 1,
          amount: 1,
          event_type: 1,
          campaign_unique_id: 1,
          addedBy: 1,
          updatedBy: 1,
          createdAt: 1,
          updatedAt: 1,
          isDefault: 1,
          isDeleted: 1,
          commission: 1,
          commissionToString: { $toString: "$commission" },
          commission_event_type: 1,
          commission_type: 1,
          category: 1,
          sub_category: 1,
          category_type: 1,
          sub_child_category: 1,
          region: 1,
          region_continents: 1,
          category_detail: "$category_detail",
          sub_category_detail: "$sub_category_detail",
          sub_child_category_detail: "$sub_child_category_detail",
          lead_amount: 1,
          campaign_type: 1,
          currencies: 1,
          deDuplicate: 1,
          publisher: 1,
          ppc: 1,
          transaction: 1,
          legalTerm: 1,
          islegal: 1,
          status: 1,
          isArchive: 1,
          affiliateCount: { $size: "$affiliateCount" },
          event_type_length: 1,
          access_type: 1,
          affiliate_data: "$affiliate_data",
          customparameter :1,
          tier_calculation_type :1,
          tiers :1,
          lead_tiers: 1,
        },
      },
      {
        $match: new_query,
      },
      {
        $sort: sortquery,
      },
    ];
    let totalresult = await db
      .collection("campaign")
      .aggregate(pipeline)
      .toArray();
    pipeline.push({
      $skip: Number(skipNo),
    });
    pipeline.push({
      $limit: Number(count),
    });
    let result = await db.collection("campaign").aggregate(pipeline).toArray();
    const responseItems = (!req.param("page") && !req.param("count"))
      ? (totalresult ? totalresult : [])
      : (result ? result : []);
    await hydrateCampaignCategoryDetails(responseItems);

    let resData = {
      total_count: totalresult ? totalresult.length : 0,
      data: responseItems,
    };
    return response.success(resData, constants.CAMPAIGN.FETCHED_ALL, req, res);
  } catch (err) {
    return response.failed(null, `${err}`, req, res);
  }
};
exports.getAllCampaignsForAffiliate = async (req, res) => {
  try {
    if (req.query.campaign) {
      const { campaign } = req.query;

      if (!campaign || campaign.length === 0) {
        return res.status(400).json({ message: "No campaign provided." });
      }
      const idArray = campaign.split(",");

      const affiliateFetch = [];

      for (let campaignId of idArray) {
        const campaignData = await BrandAffiliateAssociation.find({
          where: {
            campaign_id: campaignId,
            isDeleted: false,
            status: "accepted",
          },
        }).populate("affiliate_id");

        if (!campaignData) {
          console.log(`Campaign with ID ${campaignId} not found. Skipping...`);
          continue;
        }
        affiliateFetch.push(...campaignData.map((item) => item.affiliate_id));
      }
      let data = {
        affiliateFetch,
      };
      return response.success(
        data,
        constants.CAMPAIGN.AFFILIATE_FETCH_IN_CAMPAIGN,
        req,
        res,
      );
    } else {
      let brandId = req.identity.id;
      const records = await BrandAffiliateAssociation.find({
        status: "accepted",
        isDeleted: false,
        brand_id: brandId,
      });

      const uniqueAffiliates = _.uniq(records.map((r) => r.affiliate_id));

      const validUsers = await Users.find({
        id: uniqueAffiliates,
        isDeleted: false,
      });
      let data = validUsers;

      return response.success(
        data,
        constants.CAMPAIGN.AFFILIATE_FETCH_IN_CAMPAIGN,
        req,
        res,
      );
    }
  } catch (err) {
    console.log("err", err);
    return response.failed(null, `${err}`, req, res);
  }
};
/*
exports.getAllCampaigns = async (req, res) => {
    try {

        let user_id = req.identity.id;
        console.log(req.identity);
        let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
        if (loggedInUser.addedBy) {

            let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
            if (get_account_manager_detail && get_account_manager_detail.role) {
                if(loggedInUser.role === 'brand' || loggedInUser.role === 'affiliate') {
                    var isPermissionExists = await Permissions.findOne({
                      role: loggedInUser.role,
                      //account_manager: get_account_manager_detail.role
                    });
                  }
                else {
                    var isPermissionExists = await Permissions.findOne({
                        role: loggedInUser.role,
                        account_manager: get_account_manager_detail.role
                });
                }
                if (!isPermissionExists) {
                    throw "Permission not exists";
                }
            }
        }

        let query = {};
        let count = req.param('count') || 10;
        let page = req.param('page') || 1;
        let { search, isDeleted, status, sortBy, brand_id, affiliate_id } = req.query;
        let skipNo = (Number(page) - 1) * Number(count);

        if (search) {
            search = Services.Utils.remove_special_char_exept_underscores(search);
            query.$or = [
                { name: { $regex: search, '$options': 'i' } }
            ]
        }

        if (isDeleted) {
            query.isDeleted = true;
        } else {
            query.isDeleted = false;
        }

        if (status) {
            query.status = status;
        }

        if (brand_id) {
            query.brand_id = new ObjectId(brand_id);
        }

        if (affiliate_id) {
            // query.affiliate_id = new ObjectId(affiliate_id);
            query.$or = [
                { affiliate_id: new ObjectId(affiliate_id) },
                { affiliate_id: null },
            ];
        }

        query.isActive = true;
        // console.log(query, "==query");

        let sortquery = {};
        if (sortBy) {
            let typeArr = [];
            typeArr = sortBy.split(" ");
            let sortType = typeArr[1];
            let field = typeArr[0];
            sortquery[field ? field : 'createdAt'] = sortType ? (sortType == 'desc' ? -1 : 1) : -1;
        } else {
            sortquery = { updatedAt: -1 }
        }
        // Pipeline Stages
        let pipeline = [
            {
                $lookup: {
                    from: "users",
                    localField: "affiliate_id",
                    foreignField: "_id",
                    as: "affiliate_id_details"
                }
            },
            {
                $unwind: {
                    path: '$affiliate_id_details',
                    preserveNullAndEmptyArrays: true
                }
            },
            {
                $lookup: {
                    from: "users",
                    localField: "brand_id",
                    foreignField: "_id",
                    as: "brand_id_details"
                }
            },
            {
                $unwind: {
                    path: '$brand_id_details',
                    preserveNullAndEmptyArrays: true
                }
            },
        ];
if(req.identity.role==="affiliate"){
    pipeline.push( {
        $lookup: {
            from: "publiccampaigns",
            let: {
                isDeleted: false,
                addedBy: new ObjectId(req.identity.id),
                campaign_id:"$_id"
            },
            pipeline: [
                {
                    $match: {
                        $expr: {
                            $and: [
                                { $eq: ["$addedBy", "$$addedBy"] },
                                { $eq: ["$isDeleted", "$$isDeleted"] },
                                { $eq: ["$campaign_id", "$$campaign_id"] },
                            ],
                        },
                    },
                },
            ],
            as: "campaign_details",
        },
    },
    {
        $unwind: {
            path: "$campaign_details",
            preserveNullAndEmptyArrays: true,
        },
    })
}   

        let projection = {
            $project: {
                id: "$_id",
                access_type: "$access_type",
                affiliate_id: "$affiliate_id",
                affiliate_name: "$affiliate_id_details.fullName",
                brand_id: "$brand_id",
                brand_name: "$brand_id_details.fullName",
                group_type: "$group_type",
                name: "$name",
                images: "$images",
                campaign_details:"$campaign_details",
                videos: "$videos",
                description: "$description",
                status: (req.identity.role === "affiliate")?"$campaign_details.status":"$status",
                reason: "$reason",
                amount: "$amount",
                event_type: "$event_type",
                campaign_link: "$campaign_link",
                campaign_unique_id: "$campaign_unique_id",
                addedBy: "$addedBy",
                updatedBy: "$updatedBy",
                isDefault: "$isDefault",
                isDeleted: "$isDeleted",
                createdAt: "$createdAt",
                updatedAt: "$updatedAt"
            }
        };

        pipeline.push(projection);
        pipeline.push({
            $match: query
        });
        pipeline.push({
            $sort: sortquery
        });
        // Pipeline Stages
        let totalresult = await db.collection('publicprivatecampaigns').aggregate(pipeline).toArray();
        pipeline.push({
            $skip: Number(skipNo)
        });
        pipeline.push({
            $limit: Number(count)
        });
        let result = await db.collection("publicprivatecampaigns").aggregate(pipeline).toArray();
        let resData = {
            total_count: totalresult ? totalresult.length : 0,
            data: result ? result : [],
        }
        if (!req.param('page') && !req.param('count')) {
            resData.data = totalresult ? totalresult : [];
        }
        return response.success(resData, constants.CAMPAIGN.FETCHED_ALL, req, res);


    } catch (err) {
        console.log(err);
        return response.failed(null, `${err}`, req, res);
    }
}
*/
exports.getCampaignById = async (req, res) => {
  //From brand's perspective
  try {
    let user_id = req.identity.id;

    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
    if (loggedInUser && loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            //account_manager: get_account_manager_detail.role
          });
        } else {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }
        if (!isPermissionExists) {
          throw "Permission not exists";
        }
      }
    }

    let id = req.param("id");
    if (!id) {
      throw constants.CAMPAIGN.ID_REQUIRED;
    }
    let get_campaign = await Campaign.findOne({
      id: id,
      isDeleted: false,
    }).populate("brand_id");
    if (!get_campaign) {
      throw constants.CAMPAIGN.INVALID_ID;
    }

    const [resolvedCategories, resolvedSubCategories, resolvedSubChildCategories] = await Promise.all([
      resolveCategoryEntriesFromMaster(
        get_campaign.category,
        "commoncategories",
        typeof CommonCategories !== "undefined" ? CommonCategories : null
      ),
      resolveCategoryEntriesFromMaster(
        get_campaign.sub_category,
        "commoncategories",
        typeof CommonCategories !== "undefined" ? CommonCategories : null
      ),
      resolveCategoryEntriesFromMaster(
        get_campaign.sub_child_category,
        "subchildcategory",
        typeof SubChildCategory !== "undefined" ? SubChildCategory : null
      ),
    ]);

    if (Array.isArray(get_campaign.category) && get_campaign.category.length > 0) {
      get_campaign.category = resolvedCategories;
    }

    if (Array.isArray(get_campaign.sub_category) && get_campaign.sub_category.length > 0) {
      get_campaign.sub_category = resolvedSubCategories;
    }

    if (Array.isArray(get_campaign.sub_child_category) && get_campaign.sub_child_category.length > 0) {
      get_campaign.sub_child_category = resolvedSubChildCategories;
    }

    const brandId =
      get_campaign.brand_id &&
      (get_campaign.brand_id.id || get_campaign.brand_id);
    const associationWhere = {
      campaign_id: get_campaign.id,
      isDeleted: false,
    };
    if (brandId) {
      associationWhere.brand_id = brandId;
    }

    let listOfAffiliates = await BrandAffiliateAssociation.find({
      where: associationWhere,
      select: ["affiliate_id", "status", "reason", "campaign_link", "isActive"],
    }).populate("affiliate_id");
    get_campaign.affiliate_id = listOfAffiliates;
    return response.success(get_campaign, constants.CAMPAIGN.FETCHED, req, res);
  } catch (error) {
    return response.failed(null, `${error}`, req, res);
  }
};

exports.changeCampaignStatus = async (req, res) => {
  try {
    // console.log("alpha test3 ")
    //To approve or reject campaign requests
    // added new code
    let user_id = req.identity.id;

    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
    if (loggedInUser && loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            //account_manager: get_account_manager_detail.role
          });
        } else {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }

        if (!isPermissionExists) {
          throw "Permission not exists";
        }
      }
    }

    let validation_result =
      await Validations.CampaignValidations.changeCampaignStatus(req, res);

    if (validation_result && !validation_result.success) {
      throw validation_result.message;
    }
    let { id } = req.body;

    let get_campaign = await BrandAffiliateAssociation.findOne({
      id: id,
      isDeleted: false,
    }).populate("campaign_id");
    // console.log("get_campaign",get_campaign)

    if (!get_campaign) {
      throw constants.CAMPAIGN.INVALID_ID;
    }

    if (!["pending", "requested"].includes(get_campaign.status)) {
      if (get_campaign.status === req.body.status) {
        return response.success(null, constants.CAMPAIGN.STATUS_UPDATE, req, res);
      }
      throw constants.CAMPAIGN.INVALID_ID;
    }

    if (get_campaign) {
      // if (!['affiliate'].includes(req.identity.role)) {
      //     throw constants.COMMON.UNAUTHORIZED;
      // }
      switch (req.body.status) {
        case "accepted":
          req.body.accepted_at = new Date();
          break;
        default:
          break;
      }
      req.body.addedBy = user_id;
      if (req.body.status === "accepted") {
        await BrandAffiliateAssociation.update({
          affiliate_id: req.body.affiliate_id,
          brand_id: get_campaign.brand_id,
        }).set({ isActive: false });
        await BrandAffiliateAssociation.updateOne({ id: id }).set({
          status: req.body.status,
          isActive: true,
          accepted_at: req.body.accepted_at,
        });
      } else if (req.body.status === "rejected") {
        await BrandAffiliateAssociation.updateOne({ id: get_campaign.id }).set({
          status: "rejected",
        });
      } else {
        return response.failed(
          null,
          constants.CAMPAIGN.INVALID_STATUS,
          req,
          res,
        );
      }

      // await PublicCampaigns.create({ affiliate_id: req.identity.id, campaign_id: get_campaign.id, brand_id: get_campaign.addedBy, addedBy: req.identity.id });
      //Email to brand when status of a campaign changes
      let email_payload = {
        affiliate_id: req.body.affiliate_id,
        brand_id: get_campaign.brand_id,
        status: req.body.status,
        campaign_id: get_campaign.campaign_id ? get_campaign.campaign_id.id : null,
        reason: req.body.reason ? req.body.reason : "",
      };
      let emailSentCheck = await EmailSentSetting.findOne({
        name: "campaigns",
        isDeleted: false,
      });

      if (emailSentCheck && emailSentCheck.emailSent == true) {
        await Emails.CampaignEmails.changeStatus(email_payload);
      } else {
        console.log("emailSent setting is false in campaign");
      }

      let notification_payload = {};
      notification_payload.type = "campaign";
      notification_payload.addedBy = req.identity.id;
      notification_payload.title = `Campaign ${Services.Utils.title_case(req.body.status)} | ${Services.Utils.title_case((get_campaign.campaign_id && get_campaign.campaign_id.name) || "")} | ${(req.identity && req.identity.fullName) || (loggedInUser && loggedInUser.fullName) || ""}`;
      notification_payload.message = `Your campaign request is ${Services.Utils.title_case(req.body.status)}`;
      notification_payload.send_to = get_campaign.brand_id;
      notification_payload.campaign_id = get_campaign.id;
      let brandDetail = await Users.findOne({
        id: get_campaign.brand_id,
        isDeleted: false,
      });
      let create_notification =
        await Notifications.create(notification_payload).fetch();
      // if (create_notification && brandDetail && brandDetail.device_token) {
      //     let fcm_payload = {
      //         device_token: brandDetail.device_token,
      //         title: req.identity.fullName,
      //         message: create_notification.message,
      //     }

      //     await Services.FCM.send_fcm_push_notification(fcm_payload)
      // }
      return response.success(null, constants.CAMPAIGN.STATUS_UPDATE, req, res);
    } else {
      return response.failed(null, constants.CAMPAIGN.NOT_FOUND);
    }
  } catch (error) {
    console.log("error", error);
    return response.failed(null, `${error}`, req, res);
  }
};

exports.deleteCampaign = async (req, res) => {
  try {
    let user_id = req.identity.id;

    let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
    if (loggedInUser && loggedInUser.addedBy) {
      let get_account_manager_detail = await Users.findOne({
        id: loggedInUser.addedBy,
        isDeleted: false,
      });
      if (get_account_manager_detail && get_account_manager_detail.role) {
        if (
          loggedInUser.role === "brand" ||
          loggedInUser.role === "affiliate"
        ) {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            //account_manager: get_account_manager_detail.role
          });
        } else {
          var isPermissionExists = await Permissions.findOne({
            role: loggedInUser.role,
            account_manager: get_account_manager_detail.role,
          });
        }

        if (!isPermissionExists) {
          throw "Permission not exists";
        }
      }
    }

    let id = req.param("id");
    if (!id) {
      throw constants.CAMPAIGN.ID_REQUIRED;
    }
    let brandAffiliateAssociation = await BrandAffiliateAssociation.find({
      campaign_id: id,
      isActive: true,
      status: "accepted",
    });
    if (brandAffiliateAssociation && brandAffiliateAssociation.length > 0) {
      return response.failed(
        null,
        constants.CAMPAIGN.NOT_ALLOWED_AFFS_EXIST,
        req,
        res,
      );
    }
    let campaign = await Campaign.findOne({ id: id });
    if (campaign.isDefault) {
      let campaignsForBrand = await Campaign.find({
        brand_id: campaign.brand_id,
        isDeleted: false,
      }).sort({ updatedAt: -1 });
      if (campaignsForBrand && campaignsForBrand.length > 0) {
        await Campaign.updateOne({ id: campaignsForBrand[0].id }).set({
          isDefault: true,
        });
      }
    }
    const update_campaign = await Campaign.updateOne({ id: id }).set({
      isDefault: false,
      isDeleted: true,
      updatedBy: req.identity.id,
    });
    await BrandAffiliateAssociation.update({ campaign_id: id }).set({
      isDeleted: true,
    });
    if (update_campaign) {
      return response.success(null, constants.CAMPAIGN.DELETED, req, res);
    }
    throw constants.CAMPAIGN.INVALID_ID;
  } catch (err) {
    return response.failed(null, `${err}`, req, res);
  }
};

exports.removeAffiliate = async (req, res) => {
  try {
    const { affiliate_id, brand_id, campaign_id } = req.body;
    if (!affiliate_id || !brand_id || !campaign_id) {
      return response.failed(null, "Payload missing", req, res);
    }
    const association = await BrandAffiliateAssociation.findOne({
      brand_id: brand_id,
      campaign_id: campaign_id,
      affiliate_id: affiliate_id,
    });
    if (association) {
      await BrandAffiliateAssociation.updateOne(
        { id: association.id },
        { status: "removed" },
      );
      return response.success(null, "Association removed", req, res);
    } else {
      return response.failed(null, "No Association found", req, res);
    }
  } catch (error) {
    return response.failed(null, error, req, res);
  }
};

exports.campaignAffiliates = async (req, res) => {
  try {
    let { brand, campaign, page, count } = req.query;

    if (!brand || !campaign) {
      return response.failed(null, "Payload missing", req, res);
    }

    page = parseInt(page) || 1;
    count = parseInt(count) || 20;
    const skip = (page - 1) * count;

    const rawAffiliates = await BrandAffiliateAssociation.find({
      brand_id: brand,
      campaign_id: campaign,
      status: "accepted",
      isDeleted: false,
    })
      .sort({ createdAt: -1 })
      .populate("affiliate_id");

    // Sort so active/most recently updated association wins when deduplicating by affiliate_id
    const sortedAffiliates = [...(rawAffiliates || [])].sort((a, b) => {
      const aActive = a?.isActive === true ? 1 : 0;
      const bActive = b?.isActive === true ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aTime = new Date(a?.updatedAt || a?.createdAt || 0).getTime();
      const bTime = new Date(b?.updatedAt || b?.createdAt || 0).getTime();
      return bTime - aTime;
    });

    const seenAffiliateIds = new Set();
    const uniqueAffiliates = [];
    for (const assoc of sortedAffiliates) {
      if (!assoc || assoc.isDeleted === true) continue;
      const affObj = assoc.affiliate_id;
      const affId =
        affObj && typeof affObj === "object"
          ? String(affObj.id || affObj._id || "")
          : String(affObj || "");
      if (!affId || seenAffiliateIds.has(affId)) continue;
      seenAffiliateIds.add(affId);
      uniqueAffiliates.push(assoc);
    }

    const total = uniqueAffiliates.length;
    const affiliates = uniqueAffiliates.slice(skip, skip + count);

    const data = {
      total,
      data: affiliates,
    };

    return response.success(
      data,
      "Affiliates fetched with pagination",
      req,
      res,
    );
  } catch (error) {
    console.error("Error fetching campaign affiliates:", error);
    return response.failed(null, "Internal Server Error", req, res);
  }
};
