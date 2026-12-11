/**
 * isAuthorized
 *
 * @description :: Policy to check if user is authorized with JSON web token
 * @help        :: See http://sailsjs.org/#!/documentation/concepts/Policies
 * @CreatedBy   :: Amit Kumar on 24 Oct 2021
 */

module.exports = async function (req, res, next) {
  
    var token;

    if (req.headers && req.headers.authorization) {
        var parts = req.headers.authorization.split(' ');
        if (parts.length == 2) {
            var scheme = parts[0],
                credentials = parts[1];

            if (/^Bearer$/i.test(scheme)) {
                token = credentials;
            }
        } else {
            return res.status(401).json({
                "success": false,
                "code": 401,
                "message": "authorization"
            });
        }
    } else if (req.query.access_token) {
        token = req.query.access_token;
        // We delete the token from param to not mess with blueprints
        delete req.query.access_token;
    } else {
        return res.status(401).json({
            "success": false,
            "error":{"code": 401, "message": "authorization"}
        });
    }
    var jwtObj = jwt.decode(token)
   
    if(jwtObj == null){
        return res.status(401).json({
            "success": false,
            "error":{"code": 401, "message": "authorization"}
        });
    }

    jwt.verify(token, jwtObj, async function (err, token) {
        if (err) {
            return res.status(401).json({
                "success": false,
                "error":{"code": 401, "message": "Your session has expired. Please login"}
            });
        } else if (token && token.user_id) {
            let user = null;
            if (req.tenantDb) {
                // Multi-tenant: query the active tenant's dedicated database
                const { ObjectId } = require('mongodb');
                const query = ObjectId.isValid(token.user_id)
                    ? { $or: [{ _id: new ObjectId(token.user_id) }, { id: token.user_id }] }
                    : { id: token.user_id };
                user = await req.tenantDb.collection('users').findOne(query);
                if (user && user._id) {
                    user.id = user._id.toString();
                }
            } else {
                // Master / Legacy fallback
                user = await Users.findOne({ id: token.user_id });
                if (!user) {
                    const multiTenant = require('../utils/multiTenant');
                    const masterDb = await multiTenant.getMasterDb();
                    if (masterDb) {
                        const { ObjectId } = require('mongodb');
                        try { user = await masterDb.collection('users').findOne({ _id: new ObjectId(token.user_id) }); } catch(e) {}
                        if (!user) user = await masterDb.collection('users').findOne({ id: token.user_id });
                        if (user && user._id) {
                            user.id = user._id.toString();
                        }
                    }
                }
            }

            if (!user) {
                return res.status(401).json({
                    success: false,
                    error: {
                        code: 401,
                        message: req.tenantDb
                            ? "User not found in tenant workspace. Please login again."
                            : "User not found. Please login again or pass x-tenant-domain header for tenant access."
                    }
                });
            }

            const constants = require('../../config/constants').constants;
            const userStatus = String(user.request_status || '').toLowerCase().trim();
            const tenantStatus = String((req.tenant && req.tenant.request_status) || '').toLowerCase().trim();
            if (user.isDeleted === true || userStatus === 'rejected' || tenantStatus === 'rejected') {
                return res.status(401).json({
                    success: false,
                    error: {
                        code: 401,
                        message: constants.user.ACCOUNT_REJECTED
                    }
                });
            }

            const invalidatedAtSec = user.token_invalidated_at ? Math.floor(new Date(user.token_invalidated_at).getTime() / 1000) : 0;
            const issuedAtSec = token.iat ? Number(token.iat) : 0;
            if (invalidatedAtSec && (!issuedAtSec || issuedAtSec < invalidatedAtSec)) {
                return res.status(401).json({
                    success: false,
                    error: {
                        code: 401,
                        message: "Your session has expired. Please login"
                    }
                });
            }

            req.identity = user;
        }
      
        // req.token = token; // This is the decrypted token or the payload you provided
        next();
    });





};
