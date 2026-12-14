/**
 * InviteUserController
 *
 * @description :: Server-side actions for handling incoming requests.
 * @help        :: See https://sailsjs.com/docs/concepts/actions
 */

const bcrypt = require("bcrypt-nodejs");
var constantObj = sails.config.constants;
var constant = require("../../config/local.js");
const db = sails.getDatastore().manager;
const ObjectId = require("mongodb").ObjectId;
const constants = require("../../config/constants.js").constants;
const Emails = require("../Emails/index");
const response = require("../services/Response.js");
const credentials = require("../../config/local.js");
const Services = require("../services/index");
const Validations = require("../Validations/index");
const { generatePassword } = require("../services/CommonServices.js");

module.exports = {
  addInviteUser: async (req, res) => {
    try {
      let id = req.identity.id;

      let loggedInUser = await Users.findOne({ id: id, isDeleted: false });
      if (loggedInUser.addedBy) {

        let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
        if (get_account_manager_detail && get_account_manager_detail.role) {
          if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(loggedInUser.role) || !loggedInUser.addedBy) {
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

      // if (!isPermissionExists.user_add) {
      //   throw "User not allowed to invite user";
      // }
      let validation_result = await Validations.InviteUserValidation.addInvite(
        req,
        res
      );
      let user = {};
      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }
      const {
        firstName,
        lastName,
        email,
        role,
        description,
        language,
        brand_id,
      } = req.body;

      // Check if an invite already exists
      const existingInvite = await InviteUsers.findOne({
        email: email.toLowerCase(),
        addedBy: req.identity.id,
        isDeleted: false,
      });

      if (existingInvite) {
        throw constants.USERINVITE.INVITE_ALREADY_EXISTS;
      }

      // Check if user already exists
      const existingUser = await Users.findOne({ email, isDeleted: false });
      if (existingUser) {
        let password = await generatePassword();
        // throw constants.user.EMAIL_EXIST;
        user = await InviteUsers.create({
          firstName: firstName.toLowerCase(),
          lastName: lastName.toLowerCase(),
          email: email,
          role: role,
          description: description,
          user_id: existingUser.id,
          brand_id: brand_id,
          language: language,
          addedBy: req.identity.id,
          updatedBy: req.identity.id,
        }).fetch();
        const emailpayload = {
          email: email,
          full_name: firstName + " " + lastName,
          password: password,
          logged_in_user: user,
          user_id: existingUser.id
        };

        await Emails.InviteUser.invite_user_email(emailpayload);
      } else {
        let password = await generatePassword();
        // Create new user
        let newUser = await Users.create({
          firstName: firstName,
          lastName: lastName,
          email: email,
          role: role,
          password: password,
          isVerified: "Y",
          addedBy: req.identity.id,
          updatedBy: req.identity.id,
          request_status: "accepted"
        }).fetch();

        user = await InviteUsers.create({
          firstName: firstName,
          lastName: lastName,
          email: email,
          role: role,
          description: description,
          user_id: newUser.id,
          language: language,
          brand_id: brand_id,
          addedBy: req.identity.id,
          updatedBy: req.identity.id,
        }).fetch();
        const emailpayload = {
          email: email,
          full_name: firstName + " " + lastName,
          password: password,
          logged_in_user: user,
          user_id: newUser.id
        };

        await Emails.InviteUser.invite_user_email(emailpayload);
      }

      return response.success(user, constants.USERINVITE.USERINVITED, req, res);
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  changeActiveUser: async (req, res) => {
    try {
      let user_id = req.identity ? req.identity.id : req.body.id;

      let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
      if (!loggedInUser) {
        const multiTenant = require('../utils/multiTenant');
        const db = req.tenantDb || await multiTenant.getMasterDb();
        if (db) {
          const { ObjectId } = require('mongodb');
          try { loggedInUser = await db.collection('users').findOne({ _id: new ObjectId(user_id), isDeleted: { $ne: true } }); } catch(e) {}
          if (!loggedInUser) loggedInUser = await db.collection('users').findOne({ id: user_id, isDeleted: { $ne: true } });
        }
      }

      if (loggedInUser && loggedInUser.addedBy) {
        let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
        if (get_account_manager_detail && get_account_manager_detail.role) {
          if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(loggedInUser.role) || !loggedInUser.addedBy) {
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
      const id = req.body.id;

      if (!id || id == undefined) {
        return res.status(400).json({
          success: false,
          error: { code: 400, message: constants.user.INVALID_ID },
        });
      }

      let userExists = await Users.findOne({ id: id, isDeleted: false });
      if (!userExists) {
        const multiTenant = require('../utils/multiTenant');
        const db = req.tenantDb || await multiTenant.getMasterDb();
        if (db) {
          const { ObjectId } = require('mongodb');
          try { userExists = await db.collection('users').findOne({ _id: new ObjectId(id), isDeleted: { $ne: true } }); } catch(e) {}
          if (!userExists) userExists = await db.collection('users').findOne({ id: id, isDeleted: { $ne: true } });
        }
      }

      if (!userExists) {
        throw constants.user.USER_NOT_FOUND;
      }
      let activeUser = {};
      const isPrimaryOwner = (
        ['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(userExists.role) ||
        !userExists.addedBy
      );

      if (isPrimaryOwner) {
        activeUser = await Users.updateOne({ id: id }, { activeUser: id });
        if (!activeUser) {
          const multiTenant = require('../utils/multiTenant');
          const db = req.tenantDb || await multiTenant.getMasterDb();
          if (db) {
            const { ObjectId } = require('mongodb');
            try {
              await db.collection('users').updateOne({ _id: new ObjectId(id) }, { $set: { activeUser: id } });
              activeUser = await db.collection('users').findOne({ _id: new ObjectId(id) });
            } catch(e) {
              await db.collection('users').updateOne({ id: id }, { $set: { activeUser: id } });
              activeUser = await db.collection('users').findOne({ id: id });
            }
          }
        }
      } else {
        let superUser = await Users.findOne({
          id: userExists.addedBy,
          isDeleted: false,
        });

        if (!superUser) {
          // If parent cannot be found, fall back to self
          activeUser = await Users.updateOne({ id: id }, { activeUser: id });
        } else {
          activeUser = await Users.updateOne(
            { id: superUser.id },
            { activeUser: userExists.id }
          );
        }
      }
      return res.status(200).json({
        success: true,
        message: constants.user.ACTIVE_USER_CHANGED,
        data: activeUser,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  },

  deleteInviteUser: async (req, res) => {
    try {
      let user_id = req.identity.id;


      let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
      if (loggedInUser.addedBy) {

        let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
        if (get_account_manager_detail && get_account_manager_detail.role) {
          if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(loggedInUser.role) || !loggedInUser.addedBy) {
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

      const id = req.query.id;

      if (!id || id == undefined) {
        return res.status(400).json({
          success: false,
          error: { code: 400, message: constants.user.INVALID_ID },
        });
      }
      // console.log(id);
      let userExists = await Users.findOne({ id: id, isDeleted: false });

      if (!userExists) {
        throw constants.user.USER_NOT_FOUND;
      }
      let deletedUser = {};

      deletedUser = await InviteUsers.update(
        { user_id: id, addedBy: req.identity.id },
        { isDeleted: true }
      );

      await Users.update({ activeUser: id }, { activeUser: null }); //here we are removing that active user from every other brand where it is active

      return res.status(200).json({
        success: true,
        message: constants.user.INVITED_USER_DELETED,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  },

  getAllActivities: async (req, res) => {
    try {
      let user_id = req.identity.id;


      let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
      if (loggedInUser.addedBy) {

        let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
        if (get_account_manager_detail && get_account_manager_detail.role) {
          if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(loggedInUser.role) || !loggedInUser.addedBy) {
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
      let count = req.param("count") || 10;
      let page = req.param("page") || 1;
      let { search, isDeleted, status, sortBy, addedBy, parentUserId } =
        req.query;
      let skipNo = (Number(page) - 1) * Number(count);

      if (search) {
        search = Services.Utils.remove_special_char_exept_underscores(
          search
        );
        query.$or = [{ name: { $regex: search, $options: "i" } }];
      }

      if (isDeleted) {
        if (isDeleted === "true") {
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
      if (sortBy && typeof sortBy === "string") {
        const [rawField, rawOrder] = sortBy.trim().split(/\s+/);
        const field = rawField || "createdAt";
        const sortType = rawOrder?.toLowerCase() === "asc" ? 1 : -1;
        sortquery[field] = sortType;
      } else {
        sortquery = { updatedAt: -1 };
      }

      if (addedBy) {
        query.user_id = new ObjectId(addedBy);
      }

      if (parentUserId) {
        query.parentUserId = new ObjectId(parentUserId);
      }
      // Pipeline Stages
      let pipeline = [
        {
          $lookup: {
            from: "users",
            localField: "parentUserId",
            foreignField: "_id",
            as: "parent_details",
          },
        },
        {
          $unwind: {
            path: "$parent_details",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "user_id",
            foreignField: "_id",
            as: "user_details",
          },
        },
        {
          $unwind: {
            path: "$user_details",
            preserveNullAndEmptyArrays: true,
          },
        },
      ];

      let projection = {
        $project: {
          id: "$_id",
          user_id: "$user_id",
          message: "$message",
          method: "$method",
          parentUserId: "$parentUserId",
          response_data: "$data",
          status: "$status",
          addedBy: "$addedBy",
          user_details: "$user_details",
          parent_details: "$parent_details",
          isDeleted: "$isDeleted",
          createdAt: "$createdAt",
          updatedAt: "$updatedAt",
        },
      };

      pipeline.push(projection);
      pipeline.push({
        $match: query,
      });
      pipeline.push({
        $sort: sortquery,
      });
      // Pipeline Stages
      let totalresult = await db
        .collection("activitylogs")
        .aggregate(pipeline)
        .toArray();
      pipeline.push({
        $skip: Number(skipNo),
      });
      pipeline.push({
        $limit: Number(count),
      });
      let result = await db
        .collection("activitylogs")
        .aggregate(pipeline)
        .toArray();
      let resData = {
        total_count: totalresult ? totalresult.length : 0,
        data: result ? result : [],
      };
      if (!req.param("page") && !req.param("count")) {
        resData.data = totalresult ? totalresult : [];
      }
      return response.success(
        resData,
        constants.ACTIVITY_LOGS.FETCHED_ALL,
        req,
        res
      );
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  getAllAssociatedUsers: async (req, res) => {
    try {
      let id = req.identity.id;
      let listOfOtherUsers = [];
      if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(req.identity.role) || !req.identity.addedBy) {
        listOfOtherUsers = await InviteUsers.find({
          addedBy: req.identity.id,
          isDeleted: false,
        });
        let current_user = {};
        current_user.createdAt = req.identity.createdAt;
        current_user.updatedAt = req.identity.updatedAt;
        current_user.id = req.identity.id;
        current_user.firstName = req.identity.firstName;
        current_user.lastName = req.identity.lastName;
        current_user.email = req.identity.email;
        current_user.role = req.identity.role;
        current_user.isDeleted = req.identity.isDeleted;
        current_user.user_id = req.identity.id;
        current_user.addedBy = req.identity.addedBy;
        current_user.updatedBy = req.identity.updatedBy;

        listOfOtherUsers.push(current_user);
        return response.success(
          listOfOtherUsers,
          constants.user.ALL_OTHER_USERS_FETCHED,
          req,
          res
        );
      } else {
        let listOfUsers = await InviteUsers.find({
          email: req.identity.email,
          isDeleted: false,
        });
        // console.log(listOfUsers.length)
        for (let otherUsers of listOfUsers) {
          // console.log("=============>",otherUsers.addedBy);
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
        current_user.createdAt = req.identity.createdAt;
        current_user.updatedAt = req.identity.updatedAt;
        current_user.id = req.identity.id;
        current_user.firstName = req.identity.firstName;
        current_user.lastName = req.identity.lastName;
        current_user.email = req.identity.email;
        current_user.role = req.identity.role;
        current_user.isDeleted = req.identity.isDeleted;
        current_user.user_id = req.identity.id;
        current_user.addedBy = req.identity.addedBy;
        current_user.updatedBy = req.identity.updatedBy;

        listOfOtherUsers.push(current_user);
        return response.success(
          listOfOtherUsers,
          constants.user.ALL_OTHER_USERS_FETCHED,
          req,
          res
        );
      }
    } catch (error) {
      return response.failed(null, `${error}`, req, res);
    }
  },

  updateInviteUser: async (req, res) => {
    try {
      let user_id = req.identity.id;


      let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
      if (loggedInUser.addedBy) {

        let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
        if (get_account_manager_detail && get_account_manager_detail.role) {
          if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(loggedInUser.role) || !loggedInUser.addedBy) {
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

      user_id = req.body.user_id;

      let userExists = await Users.findOne({ id: user_id, isDeleted: false });

      if (!userExists) {
        throw constants.user.USER_NOT_FOUND;
      }

      delete req.body.id;
      let updatedUser = await InviteUsers.updateOne(
        { user_id: req.body.user_id, brand_id: req.body.brand_id },
        req.body
      );
      if (updatedUser) {
        if (['super_user'].includes(req.identity.role)) {

          //----------------get main account manager---------------------
          let get_account_manager = await Users.findOne({ id: req.identity.addedBy, isDeleted: false })

          await Services.activityHistoryServices.create_activity_history(req.identity.id, 'users', 'updated', updatedUser, userExists, get_account_manager ? get_account_manager.id : null)
          //----------------get main account manager---------------------

        } else if (['brand', 'affiliate'].includes(req.identity.role)) {

          //----------------get main account manager---------------------
          let get_all_admin = await Services.UserServices.get_users_with_role(["admin"])
          let get_account_manager = get_all_admin[0].id

          await Services.activityHistoryServices.create_activity_history(req.identity.id, 'users', 'updated', updatedUser, userExists, get_account_manager ? get_account_manager : null)
          //----------------get main account manager---------------------
        }

      }

      // await Users.update({ activeUser: id }, { activeUser: null }); //here we are removing that active user from every other brand where it is active

      return res.status(200).json({
        success: true,
        message: constants.user.INVITED_USER_UPDATED,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  },
  getInviteUser: async (req, res) => {
    try {
      let user_id = req.identity.id;

      let loggedInUser = await Users.findOne({ id: user_id, isDeleted: false });
      if (loggedInUser.addedBy) {

        let get_account_manager_detail = await Users.findOne({ id: loggedInUser.addedBy, isDeleted: false });
        if (get_account_manager_detail && get_account_manager_detail.role) {
          if (['brand', 'affiliate', 'white_lable', 'white_label', 'admin', 'super_admin'].includes(loggedInUser.role) || !loggedInUser.addedBy) {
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

      user_id = req.query.user_id;

      brand_id = req.query.brand_id;

      let userExists = await Users.findOne({ id: user_id, isDeleted: false });

      if (!userExists) {
        throw constants.user.USER_NOT_FOUND;
      }
      let updatedUser = {};

      updatedUser = await InviteUsers.findOne({
        user_id: user_id,
        brand_id: brand_id,
        isDeleted: false,
      });

      // await Users.update({ activeUser: id }, { activeUser: null }); //here we are removing that active user from every other brand where it is active

      return res.status(200).json({
        success: true,
        message: constants.user.INVITED_USER_UPDATED,
        data: updatedUser,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  },
  getAllInvitedUsers: async (req, res) => {
    // getTasks: async (req, res) => {

    try {
      var search = req.param("search");
      var isDeleted = req.param("isDeleted");
      var page = req.param("page");
      var count = parseInt(req.param("count"));
      let sortBy = req.param("sortBy");
      let status = req.param("status");
      let brand_id = req.param("brand_id");
      let role = req.param("role")

      var date = new Date();
      var current_date = date.toISOString().substring(0, 10);

      var query = {};

      if (search) {
        query.$or = [{ event: { $regex: search, $options: "i" } }];
      }
      if (brand_id) {
        query.brand_id = new ObjectId(brand_id);
        query.user_id = { $ne: new ObjectId(req.identity.id) };
      } else if (req.identity.id) {
        query.brand_id = new ObjectId(req.identity.id);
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

      if (isDeleted) {
        query.isDeleted = isDeleted
          ? isDeleted === "true"
          : true
          ? isDeleted
          : false;
      }


      if (status) {
        query.status = status;
      }

      if (role) {
        query.role = role;
      }

      // console.log(query, "================test");

      const pipeline = [
        {
          $lookup: {
            from: "users",
            localField: "user_id",
            foreignField: "_id",
            as: "user_details",
          },
        },
        {
          $unwind: {
            path: "$user_details",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "brand_id",
            foreignField: "_id",
            as: "brand_details",
          },
        },
        {
          $unwind: {
            path: "$brand_details",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $project: {
            _id: "$_id",
            firstName: "$firstName",
            lastName: "$lastName",
            email: "$email",
            role: "$role",
            description: "$description",
            user_id: "$user_id",
            user_details: "$user_details",
            language: "$language",
            brand_details: "$brand_details",
            addedBy: "$addedBy",
            updatedBy: "$updatedBy",
            createdAt: "$createdAt",
            updatedAt: "$updatedAt",
            invitationAccepted: "$invitationAccepted",
            brand_id: "$brand_id",
            isDeleted: "$isDeleted",
            status: "$user_details.status",
          },
        },
        {
          $match: query,
        },
        {
          $sort: sortquery,
        },
      ];
      let totalResult = await db
        .collection("inviteusers")
        .aggregate([...pipeline])
        .toArray();

      if (page && count) {
        var skipNo = (page - 1) * count;
        pipeline.push(
          {
            $skip: Number(skipNo),
          },
          {
            $limit: Number(count),
          }
        );
      }

      let result = await db
        .collection("inviteusers")
        .aggregate([...pipeline])
        .toArray();

      return res.status(200).json({
        success: true,
        data: result,
        total: totalResult.length,
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  },
  changeStatus : async(req,res) =>{
    try {
      let validation_result = await Validations.InviteUserValidation.changeStatus(
        req,
        res
      );
      if (validation_result && !validation_result.success) {
        throw validation_result.message;
      }

      const { id, status } = req.body;
      const normalizedStatus = String(status || "").toLowerCase().trim();
      if (!["active", "deactive"].includes(normalizedStatus)) {
        return res.status(400).json({
          success: false,
          error: { code: 400, message: "Status must be 'active' or 'deactive'" },
        });
      }

      const get_invite_data = await InviteUsers.findOne({ id: id, isDeleted: false });
      const targetUserId = get_invite_data ? get_invite_data.user_id : id;
      const userData = targetUserId
        ? await Users.findOne({ id: targetUserId, isDeleted: false })
        : null;

      if (!get_invite_data && !userData) {
        return res.status(400).json({
          success: false,
          error: { code: 400, message: "No user or invite found" },
        });
      }

      if (userData) {
        const userUpdate = { status: normalizedStatus };
        if (normalizedStatus === "deactive") {
          userUpdate.token_invalidated_at = new Date();
          userUpdate.device_token = "";
        }
        await Users.updateOne({ id: userData.id }, userUpdate);
      }

      return res.status(200).json({
        success: true,
        message: "Status change successfully"
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: "" + err },
      });
    }
  }
};
