/**
 * CommonCategoryController
 *
 * @description :: Server-side actions for handling incoming requests.
 * @help        :: See https://sailsjs.com/docs/concepts/actions
 */

const response = require("../services/Response")
const constants = require('../../config/constants').constants;
const db = sails.getDatastore().manager
const Validations = require("../Validations/index");
const Services = require('../services/index');
const ObjectId = require('mongodb').ObjectId;
const multiTenant = require('../utils/multiTenant');

async function getMasterCategoryDb() {
    return (await multiTenant.getMasterDb()) || db;
}

exports.addCommonCategory = async (req, res) => {
    try {
        let validation_result = await Validations.CommonCategoryValidations.addCommonCategory(req, res);

        if (validation_result && !validation_result.success) {
            throw validation_result.message;
        }

        let { name, type, parent_id } = req.body;

        let query = {};
        query.name = name.toLowerCase();
        query.isDeleted = false;
        query.type = type;

        if (parent_id) {
            let get_category = await CommonCategories.findOne({ id: parent_id });
            if (get_category) {
                req.body.cat_type = get_category.cat_type
            }
        }
        if(parent_id){
            query.parent_id = parent_id
        }
        let get_category = await CommonCategories.findOne(query);
        if (get_category) {
            throw constants.COMMON_CATEGORIES.ALREADY_EXIST
        }

        req.body.addedBy = req.identity.id;
        req.body.name = req.body.name.toLowerCase();

        let add_category = await CommonCategories.create(req.body).fetch();
        if (add_category) {
            return response.success(null, constants.COMMON_CATEGORIES.ADDED, req, res);
        }
        throw constants.COMMON.SERVER_ERROR;

    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
};

exports.editCommonCategory = async (req, res) => {
    try {
        let validation_result = await Validations.CommonCategoryValidations.editCommonCategory(req, res);

        if (validation_result && !validation_result.success) {
            throw validation_result.message;
        }

        let { name, type, id, region_id, parent_id } = req.body;

        let query = {
            type: type,
            name: name.toLowerCase(),
            isDeleted: false,
            id: { "!=": id }
        }

        let name_exist = await CommonCategories.findOne(query);
        if (name_exist) {
            throw constants.COMMON_CATEGORIES.ALREADY_EXIST;
        }

        if (req.body.cat_type === "" || req.body.cat_type === null) {
            delete req.body.cat_type;
        }

        if (parent_id && !req.body.cat_type) {
            let parent_category = await CommonCategories.findOne({ id: parent_id, isDeleted: false });
            if (parent_category && parent_category.cat_type) {
                req.body.cat_type = parent_category.cat_type;
            }
        }

        req.body.updatedBy = req.identity.id;
        req.body.name = req.body.name.toLowerCase();
        delete req.body.type;
        delete req.body.main_category_name;

        let get_category = await CommonCategories.findOne({ id: id, isDeleted: false });
        if (!get_category) {
            throw constants.COMMON_CATEGORIES.INVALID_ID;
        }

        let edit_category = await CommonCategories.updateOne({ id: id }, req.body);
        if (edit_category) {
            if (type === 'main' && req.body.cat_type) {
                await CommonCategories.update(
                    { parent_id: id, isDeleted: false },
                    { cat_type: req.body.cat_type, updatedBy: req.identity.id }
                );
            }
            if (['team'].includes(req.identity.role)) {
                await Services.AuditTrial.create_audit_trial(req.identity.id, 'commoncategories', 'updated', edit_category, get_category)
            }
            return response.success(null, constants.COMMON_CATEGORIES.UPDATED, req, res);
        }
        throw constants.COMMON_CATEGORIES.INVALID_ID;
    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}

// exports.getAllCommonCategory = async (req, res) => {
//     try {
//         let query = {};
//         let count = req.param('count') || 10;
//         let page = req.param('page') || 1;
//         let { search, isDeleted, status, sortBy, type, cat_type } = req.query;
//         let skipNo = (Number(page) - 1) * Number(count);

//         if (search) {
//             search = Services.Utils.remove_special_char_exept_underscores(search);
//             query.$or = [
//                 { name: { $regex: search, '$options': 'i' } },
//             ]
//         }

//         if (isDeleted) {
//             if (isDeleted === 'true') {
//                 isDeleted = true;
//             } else {
//                 isDeleted = false;
//             }
//             query.isDeleted = isDeleted;
//         } else {
//             query.isDeleted = false;
//         }

//         if (status) {
//             query.status = status;
//         }

//         let sortquery = {};
//         if (sortBy) {
//             let typeArr = [];
//             typeArr = sortBy.split(" ");
//             let sortType = typeArr[1];
//             let field = typeArr[0];
//             sortquery[field ? field : 'createdAt'] = sortType ? (sortType == 'desc' ? -1 : 1) : -1;
//         } else {
//             sortquery = { updatedAt: -1 }
//         }

//         if (type) {
//             query.type = type;
//         }

//         if (cat_type) {
//             query.type = type;
//         }

//         // Pipeline Stages
//         let pipeline = [

//         ];

//         let projection = {
//             $project: {
//                 id: "$_id",
//                 type: "$type",
//                 // name: "$name",
//                 name: { $toLower: "$name" },
//                 cat_type: "$cat_type",
//                 status: "$status",
//                 addedBy: "$addedBy",
//                 updatedBy: "$updatedBy",
//                 updatedAt: "$updatedAt",
//                 isDeleted: "$isDeleted",
//                 createdAt: "$createdAt",
//                 updatedAt: "$updatedAt",
//             }
//         };

//         pipeline.push(projection);
//         pipeline.push({
//             $match: query
//         });
//         pipeline.push({
//             $sort: sortquery
//         });
//         // Pipeline Stages
//         db.collection('commoncategories').aggregate(pipeline).toArray((err, totalresult) => {
//             pipeline.push({
//                 $skip: Number(skipNo)
//             });
//             pipeline.push({
//                 $limit: Number(count)
//             });
//             db.collection("commoncategories").aggregate(pipeline).toArray((err, result) => {
//                 let resData = {
//                     total_count: totalresult ? totalresult.length : 0,
//                     data: result ? result : [],
//                 }
//                 if (!req.param('page') && !req.param('count')) {
//                     resData.data = totalresult ? totalresult : [];
//                 }
//                 return response.success(resData, constants.COMMON_CATEGORIES.FETCHED_ALL, req, res);

//             })
//         })
//     } catch (err) {
//         return response.failed(null, `${err}`, req, res);
//     }
// }

exports.getAllMainCommonCategory = async (req, res) => {
    try {
        let query = {};
        let count = req.param('count') || 10;
        let page = req.param('page') || 1;
        let { search, isDeleted, status, sortBy, type, cat_type, isPopular } = req.query;
        let skipNo = (Number(page) - 1) * Number(count);

        if (search) {
            search = Services.Utils.remove_special_char_exept_underscores(search);
            query.$or = [
                { name: { $regex: search, '$options': 'i' } },
            ]
        }

        if (isDeleted) {
            if (isDeleted === 'true') {
                isDeleted = true;
            } else {
                isDeleted = false;
            }
            query.isDeleted = isDeleted;
        } else {
            query.isDeleted = false;
        }

        if (status) {
            query.status = status;
        }

        
        let sortquery = {};
        if (sortBy && typeof sortBy === 'string') {
            const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
            const field = rawField || 'createdAt';
            const sortType = rawOrder?.toLowerCase() === 'asc' ? 1 : -1;
            sortquery[field] = sortType;
        } else {
            sortquery = { updatedAt: -1 };
        }

        query.type = "main";
        query.parent_id = null;

        if (cat_type) {
            query.type = type;
        }

        if (isPopular) {
            query.isPopular = isPopular ? isPopular === 'true' : true ? isPopular : false;
        }

        // Pipeline Stages
        let pipeline = [

        ];

        let projection = {
            $project: {
                id: "$_id",
                type: "$type",
                // name: "$name",
                name: { $toLower: "$name" },
                cat_type: "$cat_type",
                parent_id: "$parent_id",
                isPopular: "$isPopular",
                status: "$status",
                addedBy: "$addedBy",
                updatedBy: "$updatedBy",
                updatedAt: "$updatedAt",
                isDeleted: "$isDeleted",
                createdAt: "$createdAt",
                updatedAt: "$updatedAt",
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
        const categoryDb = await getMasterCategoryDb();
        let totalresult = await categoryDb.collection('commoncategories').aggregate(pipeline).toArray();
            pipeline.push({
                $skip: Number(skipNo)
            });
            pipeline.push({
                $limit: Number(count)
            });
          let result = await categoryDb.collection("commoncategories").aggregate(pipeline).toArray()
                let resData = {
                    total_count: totalresult ? totalresult.length : 0,
                    data: result ? result : [],
                }
                if (!req.param('page') && !req.param('count')) {
                    resData.data = totalresult ? totalresult : [];
                }
                return response.success(resData, constants.COMMON_CATEGORIES.FETCHED_ALL, req, res);

    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}

exports.getAllSubsCommonCategory = async (req, res) => {
    try {
        let query = {};
        let count = req.param('count') || 10;
        let page = req.param('page') || 1;
        let { search, isDeleted, status, sortBy, type, cat_type, parent_id } = req.query;
        let skipNo = (Number(page) - 1) * Number(count);

        if (search) {
            search = Services.Utils.remove_special_char_exept_underscores(search);
            query.$or = [
                { name: { $regex: search, '$options': 'i' } },
            ]
        }

        if (isDeleted) {
            if (isDeleted === 'true') {
                isDeleted = true;
            } else {
                isDeleted = false;
            }
            query.isDeleted = isDeleted;
        } else {
            query.isDeleted = false;
        }

        if (status) {
            query.status = status;
        }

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

        query.type = "sub";
        if (parent_id) {
            const rawIds = Array.isArray(parent_id)
                ? parent_id
                : String(parent_id).split(',').map((id) => id.trim()).filter(Boolean);
            const parentObjectIds = rawIds
                .filter((id) => ObjectId.isValid(id))
                .map((id) => new ObjectId(id));
            if (parentObjectIds.length === 1) {
                query.parent_id = parentObjectIds[0];
            } else if (parentObjectIds.length > 1) {
                query.parent_id = { $in: parentObjectIds };
            } else if (rawIds.length > 0) {
                throw constants.COMMON_CATEGORIES.INVALID_ID;
            }
        }

        if (cat_type) {
            query.type = type;
        }

        // Pipeline Stages
        let pipeline = [
            {
                $lookup: {
                    from: 'commoncategories',
                    localField: 'parent_id',
                    foreignField: '_id',
                    as: "categories_details"
                }
            },
            {
                $unwind: {
                    path: '$categories_details',
                    preserveNullAndEmptyArrays: true
                }
            },
        ];

        let projection = {
            $project: {
                id: "$_id",
                type: "$type",
                // name: "$name",
                name: { $toLower: "$name" },
                parent_cat_name: "$categories_details.name",
                cat_type: "$cat_type",
                parent_id: "$parent_id",
                status: "$status",
                addedBy: "$addedBy",
                updatedBy: "$updatedBy",
                updatedAt: "$updatedAt",
                isDeleted: "$isDeleted",
                createdAt: "$createdAt",
                updatedAt: "$updatedAt",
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
        const categoryDb = await getMasterCategoryDb();
        let totalresult = await categoryDb.collection('commoncategories').aggregate(pipeline).toArray();
            pipeline.push({
                $skip: Number(skipNo)
            });
            pipeline.push({
                $limit: Number(count)
            });
            let result = await categoryDb.collection("commoncategories").aggregate(pipeline).toArray();
                let resData = {
                    total_count: totalresult ? totalresult.length : 0,
                    data: result ? result : [],
                }
                if (!req.param('page') && !req.param('count')) {
                    resData.data = totalresult ? totalresult : [];
                }
                return response.success(resData, constants.COMMON_CATEGORIES.FETCHED_ALL, req, res);
    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}

// exports.getCategoryWithSub = async (req, res) => {
//     try {
//         let query = {};
//         let count = req.param('count') || 10;
//         let page = req.param('page') || 1;
//         let { search, isDeleted, status, sortBy, type, cat_type } = req.query;
//         let skipNo = (Number(page) - 1) * Number(count);

//         if (search) {
//             search = Services.Utils.remove_special_char_exept_underscores(search);
//             query.$or = [
//                 { name: { $regex: search, '$options': 'i' } },
//             ]
//         }

//         if (isDeleted) {
//             if (isDeleted === 'true') {
//                 isDeleted = true;
//             } else {
//                 isDeleted = false;
//             }
//             query.isDeleted = isDeleted;
//         } else {
//             query.isDeleted = false;
//         }

//         if (status) {
//             query.status = status;
//         }


//         // query.type = "sub";


//         let sortquery = {};
//         if (sortBy) {
//             let typeArr = [];
//             typeArr = sortBy.split(" ");
//             let sortType = typeArr[1];
//             let field = typeArr[0];
//             sortquery[field ? field : 'createdAt'] = sortType ? (sortType == 'desc' ? -1 : 1) : -1;
//         } else {
//             sortquery = { updatedAt: -1 }
//         }

//         if (type) {
//             query.type = type;
//         }
//         // if (cat_type) {
//         //     query.cat_type = cat_type;
//         // }
//         if (cat_type) {
//                 cat_type = await Services.Utils.string_to_array(cat_type);
//                 query.cat_type = {$in : cat_type}
//             }
      

//         // Pipeline Stages
//         let pipeline = [
//             {
//                 $lookup: {
//                     from: 'commoncategories',
//                     localField: 'parent_id',
//                     foreignField: '_id',
//                     as: "categories_details"
//                 }
//             },
//             {
//                 $unwind: {
//                     path: '$categories_details',
//                     preserveNullAndEmptyArrays: true
//                 }
//             },
//             {
//                 $lookup:
//                 {
//                     from: "subchildcategory",
//                     let: { category_id: "$parent_id", sub_category_id: "$_id", isDeleted: false },
//                     pipeline: [
//                         {
//                             $match:
//                             {
//                                 $expr:
//                                 {
//                                     $and:
//                                         [
//                                             { $eq: ["$category_id", "$$category_id"] },
//                                             { $eq: ["$sub_category_id", "$$sub_category_id"] },
//                                             { $eq: ["$isDeleted", "$$isDeleted"] }

//                                         ]
//                                 }
//                             }
//                         }
//                     ],
//                     as: "subchildcategory"
//                 }
//             }
//         ];

//         let projection = {
//             $project: {
//                 id: "$_id",
//                 type: "$type",
//                 parent_id: "$parent_id",
//                 name: { $toLower: "$name" },
//                 parent_cat_name: "$categories_details.name",
//                 cat_type: "$cat_type",
//                 subchildcategory: "$subchildcategory",

//                 status: "$status",
//                 addedBy: "$addedBy",
//                 updatedBy: "$updatedBy",
//                 updatedAt: "$updatedAt",
//                 isDeleted: "$isDeleted",
//                 createdAt: "$createdAt",
//                 updatedAt: "$updatedAt",
//             }
//         };

//         pipeline.push(projection);
//         pipeline.push({
//             $match: query
//         });
//         let group_stage = {
//             $group: {
//                 _id: "$parent_id",
//                 parent_cat_name: { $first: "$parent_cat_name" },
//                 cat_type: { $first: "$cat_type" },
//                 subCategories: {
//                     $push: {
//                         id: "$id",
//                         name: "$name",
//                         subchildcategory: "$subchildcategory"
//                     }
//                 }
//             },
//         };

//         pipeline.push(group_stage)
//         pipeline.push({
//             $sort: sortquery
//         });


//         // Pipeline Stages
//         let totalresult =await db.collection('commoncategories').aggregate(pipeline).toArray();
//             pipeline.push({
//                 $skip: Number(skipNo)
//             });
//             pipeline.push({
//                 $limit: Number(count)
//             });
//             let result =await  db.collection("commoncategories").aggregate(pipeline).toArray();
//                 let resData = {
//                     total_count: totalresult ? totalresult.length : 0,
//                     data: result ? result : [],
//                 }
//                 if (!req.param('page') && !req.param('count')) {
//                     resData.data = totalresult ? totalresult : [];
//                 }
//                 return response.success(resData, constants.COMMON_CATEGORIES.FETCHED_ALL, req, res);

//     } catch (err) {
//         return response.failed(null, `${err}`, req, res);
//     }
// }
exports.getCategoryWithSub = async (req, res) => {
    try {
        const cleanParam = (val) => {
            if (val === undefined || val === null) return '';
            const str = String(val).trim();
            return (str === '' || str === 'null' || str === 'undefined') ? '' : val;
        };

        let query = {};
        const rawCount = cleanParam(req.param('count'));
        const rawPage = cleanParam(req.param('page'));
        const hasCount = rawCount !== '' && Number.isFinite(Number(rawCount)) && Number(rawCount) > 0;
        const hasPage = rawPage !== '' && Number.isFinite(Number(rawPage)) && Number(rawPage) > 0;
        let count = hasCount ? Number(rawCount) : 10;
        let page = hasPage ? Number(rawPage) : 1;

        let search = cleanParam(req.query.search);
        let isDeleted = cleanParam(req.query.isDeleted);
        const status = cleanParam(req.query.status);
        const sortBy = cleanParam(req.query.sortBy);
        const type = cleanParam(req.query.type);
        const cat_type = cleanParam(req.query.cat_type);
        const parent_id = cleanParam(req.query.parent_id);
        let skipNo = (page - 1) * count;

        if (search) {
            search = Services.Utils.remove_special_char_exept_underscores(search);
            query.$or = [
                { name: { $regex: search, '$options': 'i' } },
            ];
        }

        if (isDeleted) {
            if (isDeleted === 'true') {
                isDeleted = true;
            } else {
                isDeleted = false;
            }
            query.isDeleted = isDeleted;
        } else {
            query.isDeleted = false;
        }

        if (status) {
            query.status = status;
        }

        let sortquery = {};
        if (sortBy) {
            let typeArr = sortBy.split(" ");
            let sortType = typeArr[1];
            let field = typeArr[0];
            sortquery[field ? field : 'createdAt'] = sortType ? (sortType == 'desc' ? -1 : 1) : -1;
        } else {
            sortquery = { updatedAt: -1 };
        }

        if (type) {
            query.type = type;
        }

        let catTypeFilter = null;
        if (cat_type) {
            catTypeFilter = await Services.Utils.string_to_array(cat_type);
        }

        if (parent_id) {
            query.parent_id = ObjectId.isValid(parent_id) ? new ObjectId(parent_id) : parent_id;
        }

        // Pipeline Stages
        let pipeline = [
            {
                $match: query // Apply initial filters
            },
            {
                $lookup: {
                    from: 'commoncategories',
                    localField: 'parent_id',
                    foreignField: '_id',
                    as: "categories_details"
                }
            },
            {
                $unwind: {
                    path: '$categories_details',
                    preserveNullAndEmptyArrays: true
                }
            },
        ];

        if (catTypeFilter && catTypeFilter.length > 0) {
            pipeline.push({
                $match: {
                    $expr: {
                        $in: [
                            {
                                $cond: {
                                    if: {
                                        $and: [
                                            { $ne: ["$parent_id", null] },
                                            { $ifNull: ["$categories_details.cat_type", false] }
                                        ]
                                    },
                                    then: "$categories_details.cat_type",
                                    else: "$cat_type"
                                }
                            },
                            catTypeFilter
                        ]
                    }
                }
            });
        }

        pipeline.push(
            {
                $lookup: {
                    from: "subchildcategory",
                    localField: "_id",
                    foreignField: "sub_category_id",
                    as: "subchildcategory"
                }
            },
            {
                $addFields: {
                    subchildcategory: {
                        $filter: {
                            input: { $ifNull: ["$subchildcategory", []] },
                            as: "sc",
                            cond: { $ne: ["$$sc.isDeleted", true] }
                        }
                    },
                    parent_cat_name: {
                        $cond: {
                            if: { $eq: ["$parent_id", null] },
                            then: { $toLower: "$name" },
                            else: { $toLower: { $ifNull: ["$categories_details.name", ""] } }
                        }
                    },
                    parent_details: {
                        $cond: {
                            if: { $eq: ["$parent_id", null] },
                            then: {
                                id: "$_id",
                                name: { $toLower: "$name" },
                                type: "$type",
                                status: "$status",
                                cat_type: "$cat_type",
                                createdAt: "$createdAt",
                                updatedAt: "$updatedAt",
                                addedBy: "$addedBy",
                                updatedBy: "$updatedBy",
                                isDeleted: "$isDeleted"
                            },
                            else: {
                                id: "$categories_details._id",
                                name: { $toLower: { $ifNull: ["$categories_details.name", ""] } },
                                type: "$categories_details.type",
                                status: "$categories_details.status",
                                cat_type: "$categories_details.cat_type",
                                createdAt: "$categories_details.createdAt",
                                updatedAt: "$categories_details.updatedAt",
                                addedBy: "$categories_details.addedBy",
                                updatedBy: "$categories_details.updatedBy",
                                isDeleted: "$categories_details.isDeleted"
                            }
                        }
                    }
                }
            }
        );

        let projection = {
            $project: {
                id: "$_id",
                type: "$type",
                parent_id: "$parent_id",
                name: { $toLower: "$name" },
                parent_cat_name: "$parent_cat_name",
                parent_details: "$parent_details",
                cat_type: "$cat_type",
                subchildcategory: "$subchildcategory",
                status: "$status",
                addedBy: "$addedBy",
                updatedBy: "$updatedBy",
                updatedAt: "$updatedAt",
                isDeleted: "$isDeleted",
                createdAt: "$createdAt"
            }
        };

        pipeline.push(projection);

        let group_stage = {
            $group: {
                _id: {
                    $cond: {
                        if: { $eq: ["$parent_id", null] },
                        then: "$id",
                        else: "$parent_id"
                    }
                },
                parent_cat_name: { $first: "$parent_cat_name" },
                parent_details: { $first: "$parent_details" },
                cat_type: { $first: "$cat_type" },
                subCategories: {
                    $push: {
                        $cond: {
                            if: { $eq: ["$type", "sub"] },
                            then: {
                                id: "$id",
                                name: "$name",
                                subchildcategory: "$subchildcategory"
                            },
                            else: "$$REMOVE"
                        }
                    }
                }
            }
        };

        pipeline.push(group_stage);
        pipeline.push({
            $sort: sortquery
        });

        // Ensure empty subCategories array when no subcategories exist
        pipeline.push({
            $addFields: {
                subCategories: {
                    $cond: {
                        if: { $eq: [{ $size: "$subCategories" }, 0] },
                        then: [],
                        else: "$subCategories"
                    }
                }
            }
        });

        // Clean up the output
        pipeline.push({
            $project: {
                _id: 1,
                parent_cat_name: 1,
                parent_details: 1,
                cat_type: 1,
                subCategories: 1
            }
        });

        // Execute pipeline against Master (Super Admin) DB
        const categoryDb = await getMasterCategoryDb();
        let totalresult = await categoryDb.collection('commoncategories').aggregate(pipeline).toArray();
        let result = totalresult;
        if (hasPage || hasCount) {
            pipeline.push({
                $skip: Number(skipNo)
            });
            pipeline.push({
                $limit: Number(count)
            });
            result = await categoryDb.collection("commoncategories").aggregate(pipeline).toArray();
        }

        // Hydrate subchildcategory reliably across ObjectId and string sub_category_id values
        if (Array.isArray(result) && result.length > 0) {
            const subObjectIds = [];
            const subStringIds = [];
            const seenSubIds = new Set();

            for (const cat of result) {
                if (!cat || !Array.isArray(cat.subCategories)) continue;
                for (const sub of cat.subCategories) {
                    const rawSubId = sub && (sub.id || sub._id);
                    if (!rawSubId) continue;
                    const strId = String(rawSubId);
                    if (seenSubIds.has(strId)) continue;
                    seenSubIds.add(strId);
                    subStringIds.push(strId);
                    if (ObjectId.isValid(strId)) {
                        subObjectIds.push(new ObjectId(strId));
                    }
                }
            }

            if (subStringIds.length > 0) {
                const subChildQuery = {
                    isDeleted: { $ne: true },
                    sub_category_id: { $in: [...subObjectIds, ...subStringIds] }
                };

                let subChildDocs = await categoryDb
                    .collection('subchildcategory')
                    .find(subChildQuery)
                    .toArray();

                if (subChildDocs.length === 0 && db && db !== categoryDb) {
                    try {
                        subChildDocs = await db
                            .collection('subchildcategory')
                            .find(subChildQuery)
                            .toArray();
                    } catch (e) {}
                }

                if (subChildDocs.length === 0 && req.tenantDb && req.tenantDb !== categoryDb && req.tenantDb !== db) {
                    try {
                        subChildDocs = await req.tenantDb
                            .collection('subchildcategory')
                            .find(subChildQuery)
                            .toArray();
                    } catch (e) {}
                }

                const subChildMap = new Map();
                for (const sc of subChildDocs) {
                    if (!sc || sc.sub_category_id === undefined || sc.sub_category_id === null) continue;
                    const key = String(sc.sub_category_id);
                    if (!subChildMap.has(key)) {
                        subChildMap.set(key, []);
                    }
                    subChildMap.get(key).push(
                        Object.assign({}, sc, { id: sc.id || (sc._id ? String(sc._id) : undefined) })
                    );
                }

                for (const cat of result) {
                    if (!cat || !Array.isArray(cat.subCategories)) continue;
                    for (const sub of cat.subCategories) {
                        const rawSubId = sub && (sub.id || sub._id);
                        if (!rawSubId) continue;
                        const matched = subChildMap.get(String(rawSubId));
                        if (matched && matched.length > 0) {
                            sub.subchildcategory = matched;
                        } else if (!Array.isArray(sub.subchildcategory)) {
                            sub.subchildcategory = [];
                        }
                    }
                }
            }
        }

        let resData = {
            total_count: totalresult ? totalresult.length : 0,
            data: result ? result : []
        };

        return response.success(resData, constants.COMMON_CATEGORIES.FETCHED_ALL, req, res);

    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}

exports.getById = async (req, res) => {
    try {

        let id = req.param("id")
        if (!id) {
            throw constants.COMMON_CATEGORIES.ID_REQUIRED;
        }
        let get_category = await multiTenant.runWithTenant({ tenant: null, isMaster: true }, async () => {
            const found = await CommonCategories.findOne({ id: id });
            if (found && found.parent_id) {
                const mainCat = await CommonCategories.findOne({ id: found.parent_id });
                if (mainCat) {
                    found.main_category_name = mainCat.name;
                }
            }
            return found;
        });
        if (get_category) {
            return response.success(get_category, constants.COMMON_CATEGORIES.FETCHED, req, res);
        }
        throw constants.COMMON_CATEGORIES.INVALID_ID;

    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}

exports.deleteCommonCategory = async (req, res) => {
    try {
        let id = req.param("id");
        if (!id) {
            throw constants.COMMON_CATEGORIES.ID_REQUIRED;
        }

        const update_category = await CommonCategories.updateOne({ id: id }, { isDeleted: true, updatedBy: req.identity.id });
        if (update_category) {
            return response.success(null, constants.COMMON_CATEGORIES.DELETED, req, res);
        }
        throw constants.COMMON_CATEGORIES.INVALID_ID;
    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}

exports.addMultipleCommonCategories = async (req, res) => {
    try {
        let validation_result = await Validations.CommonCategoryValidations.addMultipleCommonCategories(req, res);

        if (validation_result && !validation_result.success) {
            throw validation_result.message;
        }

        let { cultures, type, region_id } = req.body;
        let total_records = cultures ? cultures.length : 0;
        let addded_records = 0;

        if (cultures && cultures.length > 0) {
            for await (let item of cultures) {
                let query = {};
                query.name = item.name.toLowerCase();
                query.isDeleted = false;
                query.type = type;

                if (region_id) {
                    query.region_id = region_id;
                }

                let get_category = await CommonCategories.findOne(query);
                if (!get_category) {
                    req.body.addedBy = req.identity.id;
                    req.body.name = item.name.toLowerCase();
                    let obj = {
                        addedBy: req.identity.id,
                        name: item.name.toLowerCase(),
                        type: type,
                    }
                    if (region_id) {
                        obj.region_id = region_id;
                    }
                    let add_category = await CommonCategories.create(obj).fetch();
                    if (add_category) {
                        addded_records++;
                    }
                }
            }
        }

        let message = `${addded_records}/${total_records} ${constants.COMMON_CATEGORIES.ADDED}`;
        return response.success(null, message, req, res);
    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
};

exports.updateToggleKeys = async (req, res) => {
    try {
        let validation_result = await Validations.CommonCategoryValidations.updateToggleKeys(req, res);

        if (validation_result && !validation_result.success) {
            throw validation_result.message;
        }

        let { id, key, model } = req.body;
        let Model = sails.models[model];

        let query = {
            id: id
        }

        let get_category = await Model.findOne(query);
        if (!get_category) {
            throw constants.COMMON.INVALID_ID;
        }

        let update_payload = {
            updatedBy: req.identity.id
        }
        update_payload[key] = true
        if (get_category[key]) {
            update_payload[key] = false;
        }

        let edit_category = await Model.updateOne({ id: id }, update_payload);
        if (edit_category) {
            return response.success(null, constants.COMMON_CATEGORIES.UPDATED, req, res);
        }
        throw constants.COMMON.UNPROCESSABLE_DATA;
    } catch (err) {
        return response.failed(null, `${err}`, req, res);
    }
}
