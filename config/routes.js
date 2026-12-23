/**
 * Route Mappings
 * (sails.config.routes)
 *
 * Your routes tell Sails what to do each time it receives a request.
 *
 * For more information on configuring custom routes, check out:
 * https://sailsjs.com/anatomy/config/routes-js
 */

module.exports.routes = {
  /***************************************************************************
   *                                                                          *
   * Make the view located at `views/homepage.ejs` your home page.            *
   *                                                                          *
   * (Alternatively, remove this and add an `index.html` file in your         *
   * `assets` directory)                                                      *
   *                                                                          *
   ***************************************************************************/

  "/": { view: "pages/homepage" },

  /***************************************************************************
   *                                                                          *
   * More custom routes here...                                               *
   * (See https://sailsjs.com/config/routes for examples.)                    *
   *                                                                          *
   * If a request to a URL doesn't match any of the routes in this file, it   *
   * is matched against "shadow routes" (e.g. blueprint routes).  If it does  *
   * not match any of those, it is matched against static assets.             *
   *                                                                          *
   ***************************************************************************/

  /**
   * @PlatformSaaS Multi-Tenancy & White-Label Onboarding
   */
  "post /platform/register": "PlatformController.registerBusiness",
  "get /platform/plans": "PlatformController.getPlans",
  "post /platform/checkout-session": "PlatformController.createCheckoutSession",
  "post /platform/webhook": "PlatformController.stripeWebhook",
  "get /platform/tenant/status": "PlatformController.getTenantStatus",
  "put /platform/tenant/custom-domain": "PlatformController.configureCustomDomain",

  /**
   * Super Admin White-Label Management Tab Endpoints
   */
  "get /admin/dashboard": "WhiteLabelAdminController.getDashboardStats",
  "get /admin/whitelabel/dashboard": "WhiteLabelAdminController.getDashboardStats",
  "get /admin/whitelabel/tenants": "WhiteLabelAdminController.listTenants",
  "get /admin/whitelabel/tenant/:id": "WhiteLabelAdminController.getTenantDetails",
  "put /admin/whitelabel/tenant/:id": "WhiteLabelAdminController.updateTenant",
  "put /admin/whitelabel/tenant/:id/status": "WhiteLabelAdminController.updateTenantStatus",
  "put /admin/whitelabel/tenant/:id/approval": "WhiteLabelAdminController.updateTenantApproval",
  "put /admin/whitelabel/tenant/:id/request-status": "WhiteLabelAdminController.updateTenantApproval",
  "delete /admin/whitelabel/tenant/:id": "WhiteLabelAdminController.softDeleteTenant",
  "put /admin/whitelabel/tenant/:id/delete": "WhiteLabelAdminController.softDeleteTenant",
  "post /admin/whitelabel/tenant/provision": "WhiteLabelAdminController.provisionTenant",
  "put /admin/whitelabel/tenant/:id/complete-call": "WhiteLabelAdminController.completeAssistedCall",
  "get /admin/whitelabel/plans": "WhiteLabelAdminController.listWhiteLabelPlans",
  "get /admin/whitelabel/plans/:id": "WhiteLabelAdminController.getWhiteLabelPlanDetails",
  "get /admin/whitelabel/plan/:id": "WhiteLabelAdminController.getWhiteLabelPlanDetails",
  "post /admin/whitelabel/plans": "WhiteLabelAdminController.createWhiteLabelPlan",
  "put /admin/whitelabel/plans/:id": "WhiteLabelAdminController.updateWhiteLabelPlan",
  "get /admin/whitelabel/subscriptions": "WhiteLabelAdminController.listWhiteLabelSubscriptions",
  "get /admin/whitelabel/transactions": "WhiteLabelAdminController.listWhiteLabelTransactions",

  /**
   * White-Label 4-Step Resumable Onboarding Flow Endpoints
   */
  "get /platform/subdomain/check": "WhiteLabelOnboardingController.checkSubdomainAvailability",
  "post /platform/onboarding/step-a": "WhiteLabelOnboardingController.onboardingStepA",
  "post /platform/onboarding/step-b": "WhiteLabelOnboardingController.onboardingStepB",
  "post /platform/onboarding/step-c": "WhiteLabelOnboardingController.onboardingStepC",
  "post /platform/onboarding/step-d": "WhiteLabelOnboardingController.onboardingStepD",
  "get /platform/onboarding/resume": "WhiteLabelOnboardingController.resumeOnboarding",
  "post /platform/domain/verify-cname": "WhiteLabelOnboardingController.verifyTrackingDomainCname",

  /**
   * White-Label Shopify OAuth Connection, Sync, Tracking & Webhook Endpoints
   */
  "post /api/whitelabel/shopify/connect": "WhiteLabelShopifyController.connect",
  "get /api/whitelabel/shopify/callback": "WhiteLabelShopifyController.callback",
  "get /api/whitelabel/shopify/status": "WhiteLabelShopifyController.status",
  "delete /api/whitelabel/shopify/disconnect": "WhiteLabelShopifyController.disconnect",
  "post /api/whitelabel/shopify/sync": "WhiteLabelShopifyController.sync",
  "get /api/whitelabel/shopify/sync-status": "WhiteLabelShopifyController.syncStatus",
  "post /api/whitelabel/shopify/sync/products": "WhiteLabelShopifyController.syncProducts",
  "post /api/whitelabel/shopify/sync/orders": "WhiteLabelShopifyController.syncOrders",
  "get /api/whitelabel/shopify/products": "WhiteLabelShopifyController.listProducts",
  "get /api/whitelabel/shopify/orders": "WhiteLabelShopifyController.listOrders",
  "post /api/whitelabel/shopify/tracking/events": "WhiteLabelShopifyController.trackEvent",
  "get /api/whitelabel/shopify/tracking/status": "WhiteLabelShopifyController.trackingStatus",
  "put /api/whitelabel/shopify/tracking/settings": "WhiteLabelShopifyController.updateTrackingSettings",
  "post /api/whitelabel/shopify/webhooks/register": "WhiteLabelShopifyController.registerWebhooks",
  "post /api/whitelabel/shopify/webhooks": "WhiteLabelShopifyController.webhook",

  "post /api/shopify/connect": "WhiteLabelShopifyController.connect",
  "get /api/shopify/callback": "WhiteLabelShopifyController.callback",
  "get /api/shopify/status": "WhiteLabelShopifyController.status",
  "delete /api/shopify/disconnect": "WhiteLabelShopifyController.disconnect",
  "post /api/shopify/sync": "WhiteLabelShopifyController.sync",
  "get /api/shopify/sync-status": "WhiteLabelShopifyController.syncStatus",
  "post /api/shopify/sync/products": "WhiteLabelShopifyController.syncProducts",
  "post /api/shopify/sync/orders": "WhiteLabelShopifyController.syncOrders",
  "get /api/shopify/products": "WhiteLabelShopifyController.listProducts",
  "get /api/shopify/orders": "WhiteLabelShopifyController.listOrders",
  "post /api/shopify/tracking/events": "WhiteLabelShopifyController.trackEvent",
  "get /api/shopify/tracking/status": "WhiteLabelShopifyController.trackingStatus",
  "put /api/shopify/tracking/settings": "WhiteLabelShopifyController.updateTrackingSettings",
  "post /api/shopify/webhooks/register": "WhiteLabelShopifyController.registerWebhooks",
  "post /api/shopify/webhooks": "WhiteLabelShopifyController.webhook",

  /**
   * Super Admin Shopify Monitoring Endpoints
   */
  "get /admin/whitelabel/shopify/integrations": "WhiteLabelAdminController.listShopifyIntegrations",
  "get /admin/whitelabel/shopify/integrations/:tenantId": "WhiteLabelAdminController.getShopifyIntegrationDetails",
  "get /api/admin/shopify/integrations": "WhiteLabelAdminController.listShopifyIntegrations",
  "get /api/admin/shopify/integrations/:tenantId": "WhiteLabelAdminController.getShopifyIntegrationDetails",

  /**
   * @Onboarding
   */
  "post /admin/signin": "UsersController.adminSignin",
  "put /change/password": "UsersController.changePassword",
  "post /register": "UsersController.register",
  "post /user/signin": "UsersController.userSignin",
  "post /user/verify-email": "UsersController.verifyUserEmail",
  "post /forgot/password": "UsersController.forgotPassword",
  "post /forgot/password/users": "UsersController.forgotPasswordFrontend",
  "put /reset/password": "UsersController.resetPassword",
  "post /add/user": "UsersController.addUser",
  "get /users/list": "UsersController.getAllUsers",
  "get /invite/users-list": "UsersController.getAllInvitedUsers",
  "delete /remove/user": "UsersController.deleteUser",
  "get /profile": "UsersController.userProfileData",
  "get /user/detail": "UsersController.userDetail",
  "put /edit/profile": "UsersController.editProfile",
  "get /verifyUser": "UsersController.verifyUser",
  "post /user/auto-login": "UsersController.userAutoLogin",
  "get /sample/user": "UsersController.sampleFile",
  "get /getAllAffiliateForBrand": "UsersController.getAllAffiliateForBrand",
  "get /getAllBrandForAffiliate": "UsersController.getAllBrandForAffiliate",
  "post /import/brand": "UsersController.importBrand",
  "put /user/basic-detail": "UsersController.updateBasicDetails",
  "get /user/find-by-email": "UsersController.getUserByEmail",
  // 'get /user/dashboard': 'UsersController.getUserDashboard',
  // 'get /admin/dashboard': 'UsersController.getAdminDashboard',
  // 'get /admin/users-graph': 'UsersController.getUsersGraphData',
  "post /user/social-lggin": "UsersController.userSocialLogin",
  "post /user/resendotp": "UsersController.resendOtp",
  "get /user/reverify": "UsersController.reverifyUser",
  "delete /remove/user": "UsersController.deleteUser",
  "delete /destroy/user": "UsersController.deleteUserWithoutAuth",
  "get /google/login/authentication":
    "UsersController.googleLoginAuthentication",
  "post /google/login": "UsersController.googleLogin",
  "put /user/account-request-status": "UsersController.updateRequestStatus",
  "put /affiliate/approval": "UsersController.updateRequestStatus",
  "post /register/brand": "UsersController.registerBrandWithPlan",
  "get/affiliate/detail": "UsersController.affiliateDetail",
  "get /userName/list": "UsersController.getAllUserName",
  "post /userName/check": "UsersController.userNameCheck",
  "post /userRegisterByBrandId": "UsersController.registerWithBrandId",


  /**
   * @CommonAPIs
   */
  "post /upload/image": "CommonController.uploadImage",
  "post /upload/image/multiple": "CommonController.uploadMultipleImage",
  "put /change/status": "CommonController.changeStatus",
  "post /upload/document/multiple": "CommonController.multipleUploadDocument", //For Upload Multiple Documetns
  "post /upload/document": "CommonController.uploadSingleDocument", //For Upload Multiple Documents
  "delete /delete/image": "CommonController.deleteImage",
  "delete /delete/image/multiple": "CommonController.deleteMultipleImages",
  "delete /delete/document": "CommonController.deleteDocument",
  "post /upload/video/multiple": "CommonController.uploadMultipleVideos",
  "delete /delete/video": "CommonController.deleteVideo",
  "delete /delete": "CommonController.commonDelete",

  /**
   * @Features
   */

  "post /feature": "FeaturesController.addFeatures",
  "put /feature": "FeaturesController.editfeature",
  "get /features": "FeaturesController.getAllFeatures",
  "get /feature": "FeaturesController.findSingleFeature",

  /**
   * @SubscriptionPlans
   */

  "post /subscription-plan": "SubscriptionPlansController.addSubscriptionPlan",
  "put /subscription-plan": "SubscriptionPlansController.editSubscriptionPlan",
  "get /subscription-plan/all":
    "SubscriptionPlansController.getAllSubscriptionPlans",
  "get /subscription-plan":
    "SubscriptionPlansController.getSubscriptionPlanById",
  "delete /subscription-plan":
    "SubscriptionPlansController.deleteSubscriptionPlan",
  "post /subscribe": "SubscriptionPlansController.payNowOnStripe",
  "put /cancel-subscription": "SubscriptionPlansController.cancelSubscription",
  "get /active-subscription":
    "SubscriptionPlansController.myActiveSubscription",
  "get /subscribe/show-discount":
    "SubscriptionPlansController.showDiscountAtSubscribe",
  "get /subscription/graph":
    "SubscriptionPlansController.getSubscriptionsGraphData",
  "get /recommend-plans": "SubscriptionPlansController.getRecommendedPlans",
  "post /hook": "SubscriptionPlansController.webhook",
  /**
   * @Braintree
   */
  //With 3rd party- Braintree
  /*
  "post /subscription-plan/braintree":
    "SubscriptionPlansController.addSubscriptionPlanBraintree",
  "post /subscribe/braintree":
    "SubscriptionPlansController.subscribeOnBraintree",
*/
  /**
   * @Transactions
   */
  "get /transaction/all": "TransactionsController.getAllTransactions",
  "get /transaction": "TransactionsController.getTransactionById",
  "post /transaction/download-invoice":
    "TransactionsController.downloadInvoice",
  "get /transaction/contract-all":
    "TransactionsController.getAllTransactionsContracts",
  "get /transaction/graph": "TransactionsController.getTransactionsGraphData",
  "get /transactionGraph": "TransactionsController.transactionGraph",
  "get /payableMonthlyTransactions": "TransactionsController.monthlyPendingTransactions",
  "get /payableMonthlyTransactionsAdmin": "TransactionsController.monthlyPendingTransactionsAdmin",
  "put /adminCommissionPay": "TransactionsController.payCommissionAdmin",



  /**
   * @Cards
   *
   */
  "post /card": "StripeController.addCard",
  "put /card/set-primary": "StripeController.setPrimaryCard",
  "get /card/all": "StripeController.getAllCards",
  "get /card": "StripeController.getCardById",
  "delete /card": "StripeController.deleteCard",
  // "post /hook": "StripeController.webhook",
  "post /create/session": "StripeController.createCheckoutSession",
  "post /pay/commission/to/admin": "StripeController.payToAdmin",

  /**
   * @SMTP
   */
  "get /smtp": "SmtpController.smtp",
  "put /smtp": "SmtpController.edit",
  "put /smtp-test": "SmtpController.testSMTP",

  /**
   * @Notifications
   */
  "put /notification/change-status": "NotificationsController.ReadUnread",
  "put /notification/change-status-all":
    "NotificationsController.ReadUnreadAll",
  "delete /notification": "NotificationsController.deleteNotification",
  "get /notification/all": "NotificationsController.getAllNotifications",
  "delete /notification/all": "NotificationsController.deleteAllNotification",

  /**
   * @CommonCategory
   */
  "post /common-category": "CommonCategoryController.addCommonCategory",
  "get /common-category": "CommonCategoryController.getById",
  "put /common-category": "CommonCategoryController.editCommonCategory",
  "delete /common-category": "CommonCategoryController.deleteCommonCategory",
  "get /categoryWithSub": "CommonCategoryController.getCategoryWithSub",
  "get /sub-category/all": "CommonCategoryController.getAllSubsCommonCategory",
  "get /main-category/all": "CommonCategoryController.getAllMainCommonCategory",
  "post /common-category/multiple":
    "CommonCategoryController.addMultipleCommonCategories",
  "put /common/toggle-key": "CommonCategoryController.updateToggleKeys",

  /**
   * @FAQ
   */
  "post /faq": "FaqController.addFaq",
  "put /faq": "FaqController.editFaq",
  "get /faq": "FaqController.faqDetail",
  "get /faq/all": "FaqController.getAllFaqs",
  "delete /faq": "FaqController.deleteFaq",

  /**
   * @CommonDeletes
   */

  "post /common-delete": "CommonDeletesController.deleteCommonData",

  /**
   * @Countries
   */
  "get /country/all": "CountriesController.getAllCountries",

  /**
   * @Reviews
   */
  "post /reviews": "ReviewsController.addReviews",
  "put /reviews": "ReviewsController.editReviews",
  "get /reviews": "ReviewsController.getById",
  "get /reviews/by-contract": "ReviewsController.getReviewByContractId",
  "get /reviews/all": "ReviewsController.getAllReviews",
  "delete /reviews": "ReviewsController.deleteReviews",

  /**
   * @Settings
   */
  "get /settings": "SettingsController.getSettings",
  "put /settings": "SettingsController.editSettings",

  /**
   * @Permissions
   */
  "put /permission": "PermissionsController.editPermission",
  "get /permission/all": "PermissionsController.getAllPermissions",
  "get /permission/user-base": "PermissionsController.getPermissionByUserId",

  /**
   * @Discounts
   */
  "post /discount": "DiscountController.addDiscount",
  // "post /discount-braintree": "DiscountBraintreeController.addDiscountOnBraintree", //Braintree
  "get /discount": "DiscountController.getByIdDiscount",
  "get /discounts": "DiscountController.getAllDiscount",
  "put /discount": "DiscountController.editDiscount",

  /**
   * @ContentManagement
   */
  "post /content": "ContentManagementController.addContent",
  "get /content/all": "ContentManagementController.getAllContents",
  "put /content": "ContentManagementController.editContent",
  "get /content": "ContentManagementController.getContent",

  /**
   * @AuditTrails
   */

  "get /audit-trails": "AuditTrialsController.getAllAuditTrials",
  "get /audit-trail": "AuditTrialsController.getAuditTrialById",

  /**
   * @Script
   */
  "post /script": "ScriptController.addScript",
  "get /script": "ScriptController.getById",
  "get /scripts": "ScriptController.getAllScript",
  "put /script": "ScriptController.editScript",

  /**
   * @Blog
   */
  "post /blog": "BlogController.addBlog",
  "put /blog": "BlogController.editBlog",
  "get /blog": "BlogController.getById",
  "get /blog/all": "BlogController.getAllBlogs",
  "delete /blog": "BlogController.deleteBlog",
  "put /blog/publish": "BlogController.publishBlog",

  /**
   * @Campaign
   */
  "post /campaign": "CampaignController.addCampaign",
  "get /campaign": "CampaignController.getCampaignById",
  "put /campaign": "CampaignController.editCampaign",
  "get /campaign/affiliate/all":
    "CampaignController.getAllCampaignRequestsForAffiliate",
  "get /campaign/brand/all": "CampaignController.getAllCampaignsForBrand",
  "put /campaign/change-status": "CampaignController.changeCampaignStatus",
  "delete /campaign": "CampaignController.deleteCampaign",
  "get /campaign/public/all":
    "CampaignController.listPublicCampaignsOfAllBrands",
  "post /campaign/remove": "CampaignController.removeAffiliate",
  "get /campaign/all/affiliates": "CampaignController.campaignAffiliates",
  "get /campaign/affiliate": "CampaignController.getAllCampaignsForAffiliate",

  /**
   * @Proposals
   */
  // "post /proposal": "ProposalController.addproposal",
  // "get /proposal": "ProposalController.findSingleProposal",
  // "get /proposals": "ProposalController.getAllProposals",
  // "put /update/proposal/status": "ProposalController.changeStatus",

  /**
   * @AffiliateManagementController
   */
  "post /affiliate-group": "AffiliateManagementController.addAffiliateGroup",
  "get /affiliate-group": "AffiliateManagementController.getAffiliateGroupById",
  "get /affiliate-groups": "AffiliateManagementController.getAllAffiliateGroup",
  "put /affiliate-group": "AffiliateManagementController.editAffiliateGroup",
  "get /default/affiliate-group":
    "AffiliateManagementController.getDefaultAffiliateGroup",
  "get /campaign-data": "AffiliateManagementController.getCampaignsByAffiliate",

  /**
   * @PaypalController
   */

  // 'post /subscription-plan/paypal': "PaypalController.addSubscriptionPlanOnpaypal",
  // 'post /product/paypal': "PaypalController.createProduct",
  // 'post /api': "PaypalController.api",

  // 'post /token': "PaypalController.generateToken",
  // 'post /create/product': "PaypalController.addProductsAxios",
  // 'post /addSubscription': "PaypalController.createSubscriptionPlan",
  // 'post /Create/plan': "PaypalController.ProductPlan",
  // 'post /Create/subscription': "PaypalController.createSubscription",
  // 'post /Create/subscription/card': "PaypalController.createPlanWithCard",

  /**
   * @BraintreeController
   */
  // 'post /createproduct': "BraintreeController.createProduct",
  // 'post /createplan': "BraintreeController.createSubscriptionPlan",
  // 'post /createCustomer': "BraintreeController.createCustomer",
  // 'post /newplan': "BraintreeController.NewPlan",
  // 'get /paymentToken': "BraintreeController.paymenttoken",
  // 'post /Create/Subscriptionnew': "BraintreeController.CreateSubscriptionNew",
  // 'post /paymentMethodNonce': "BraintreeController.paymentMethodNonce",
  // 'post /customerWithCards': "BraintreeController.customerWithCards",
  // 'post /customerwithplantran': "BraintreeController.TestApi",
  // 'post /createproduct': "BraintreeController.createProduct",

  // //discounts
  // 'post /creatediscount/braintree': "BraintreeController.creatediscountapi",
  // 'get /getAlldiscount': "BraintreeController.getAlldiscounts",

  /**
   * @CommissionsManagementController
   */
  "post /commission": "CommissionsManagementController.addCommission",
  "get /commission": "CommissionsManagementController.getCommissionById",
  "get /commissions": "CommissionsManagementController.getAllCommission",
  "put /commission": "CommissionsManagementController.editCommssion",

  /**
   * @TrackingManagementController
   */
  "post /tracking": "TrackingManagementController.addTracking",
  "get /tracking": "TrackingManagementController.getAllTracking",
  "put /generate/tracking": "TrackingManagementController.generateTrackingLink",

  /**
   * @StripeController
   */
  "post /upload/front/image": "StripeController.uploadFrontImage",
  "post /upload/back/image": "StripeController.uploadBackImage",
  "post /verify/images": "StripeController.uploadStripeVerificationDocument",
  "post /bank": "StripeController.addBank",
  "post /bank/transfer": "StripeController.stripeAccountTransfer",

  /**
   * @Dashboard
   */

  "get /total-users": "DashboardController.totalUsers",
  "get /my-total-users": "DashboardController.myTotalUsers",
  "get /total-campaigns": "DashboardController.totalCampaigns",
  "get /recent-users": "DashboardController.recentUser",
  "get /dashboard/campaign-request":
    "DashboardController.totalCampaignsRequests",

  /**
   * @Product
   */
  "post /product": "ProductController.addProduct",
  "get /product": "ProductController.ProductById",
  "put /product": "ProductController.editProduct",
  "get /product/all": "ProductController.ProductList",
  // 'put /campaign/change-status': "ProductController.changeCampaignStatus",
  // 'delete /campaign': "ProductController.deleteCampaign",

  /**
   * @AssignProduct
   */
  "post /make-offer": "MakeOfferController.makeOfferToAffiliate",
  "get /make-offers": "MakeOfferController.getAllOffers",
  "get /make-offer": "MakeOfferController.getOfferById",
  "put /offer/change-status": "MakeOfferController.changeOfferStatus",

  /**
   * @Invites
   */
  "post /invite": "InviteController.addInvite",
  "get /invites": "InviteController.getAllInvite",
  "get /invite": "InviteController.getById",
  "get /getallaffiliatelisting": "InviteController.getAllAffiliateListing",
  "get /associated/brands": "InviteController.getAllAssociatedBrandListing",
  /**
   * @AffiliateLink
   */
  "post /get-link": "AffiliateLinkController.generateLink",
  "get /get-affilaite-link": "AffiliateLinkController.generateLinkOfAffiliate",
  // 'put /shorturl': 'AffiliateLinkController.shorturl',
  // 'get /:shortUrl': 'AffiliateLinkController.getOriginalUrl',

  /**
   * @Cookies
   */
  "post /saved-cookies": "CookiesController.savedCookies",

  /**
   * @trackingCustomers
   */
  "get /tracking-customers": "TrackCustomerController.getAllTrackingCustomer",
  "get /tracking-customer": "TrackCustomerController.getByIdTrackingCustomer",

  /**@unTrackSales */

  "post /addsales": "UntrackSalesController.addsales",
  "get /getTrackingById": "UntrackSalesController.getTrackingById",
  "put /updateSales": "UntracksaleSController.updateSales",
  "delete /removeSales": "UntrackSalesController.removeSales",
  "get /getallSalesDetails": "UntrackSalesController.getallSalesDetails",
  "put /update/status": "UntrackSalesController.changeStatus",

  /**@NewTax */
  "post /addTax": "NewTaxController.addTax",
  "put /updateTax": "NewTaxController.updateTax",


  /**@AffiliateInvite */

  "post /addInvite": "AffiliateInviteController.addInvite",
  "get /getInviteById": "AffiliateInviteController.getInviteById",
  "put /updateInvite": "AffiliateInviteController.updateInvite",
  "delete /deleteInvite": "AffiliateInviteController.deleteInvite",
  "get /getAllInviteDetails": "AffiliateInviteController.getAllInviteDetails",
  "put /update/status": "AffiliateInviteController.changeStatus",

  /**
   * @ChildSubCategory
   */
  "post /sub-child-category": "SubChildCategoryController.addSubChildCategory",
  "get /sub-child-category":
    "SubChildCategoryController.getAllSubChildCommonCategory",
  "get /view/sub-child-category": "SubChildCategoryController.getById",
  "put /sub-child-category": "SubChildCategoryController.editSubChildCategory",
  "delete /sub-child-category":
    "SubChildCategoryController.deleteSubChildCommonCategory",

  /**
   * @Banner
   */
  "post /banner": "Banner.addBanner",
  "get /banners": "Banner.getAllBanner",
  "get /banner": "Banner.getById",
  "put /banner": "Banner.editBanner",
  "delete /banner": "Banner.deleteBanner",

  /**
   * @CommissionsController
   */
  "post /add-commission": "Commission.addCommission",
  "get /get-commission": "Commission.getCommissionById",
  "get /get-commissions": "Commission.getAllCommission",
  "put /edit-commission": "Commission.editCommission",

  /**
   * @InviteUserController
   */

  "post /addinviteuser": "InviteUserController.addInviteUser",
  "put /changeactiveuser": "InviteUserController.changeActiveUser",
  "delete /deleteinviteuser": "InviteUserController.deleteInviteUser",
  "get /getallactivities": "InviteUserController.getAllActivities",
  "get /getallassociatedusers": "InviteUserController.getAllAssociatedUsers",
  "put /updateInviteUser": "InviteUserController.updateInviteUser",
  "get /getinviteuser": "InviteUserController.getInviteUser",
  "get /getAllInvitedUsers": "InviteUserController.getAllInvitedUsers",
  "put /changeStatus": "InviteUserController.changeStatus",

  /**
   * @AffiliateBrandInviteController
   *
   */

  // "post /brand/applyrequest": "AffiliateBrandInviteController.sendApplyRequest",
  // "get /brand/getallrequests": "AffiliateBrandInviteController.getAllRequests",
  // "get /brand/getrequestdetails":
  //   "AffiliateBrandInviteController.getRequestDetail",
  // "put /brand/changerequeststatus":
  //   "AffiliateBrandInviteController.changeRequestStatus",

  /**
   * @CouponController
   *
   */
  "post /coupon/add": "CouponController.addCoupon",
  "get /coupon/get": "CouponController.getByIdCoupon",
  "get /coupon/getAll": "CouponController.getAllCoupon",
  "put /coupon/edit": "CouponController.editCoupon",
  "delete /coupon/delete": "CouponController.deleteCoupon",

  /**
   * @CSVImportController
   *
   */

  "post /csv/import": "DataSetController.importCsvData",
  "post /dataset/send": "DataSetController.sendDataSets",
  "get /dataset/list": "DataSetController.listOfDataSet",
  "get /dataset/view": "DataSetController.importCsvDataHttp",
  "get /listDataSets": "DataSetController.ListDataFeedsBrand",
  "get /csv": "DataSetController.viewCSVAffiliate",
  /**
   * @EmailMessageTemplate
   *
   */
  "post /emailmessage/send": "DataSetController.sendEmailMessage",
  "get /emailmessage/list": "DataSetController.listOfEmailMessage",
  "get /emailmessage": "DataSetController.getEmailMessage",
  /**
   * @EmailTemplate
   *
   */

  "POST /emailtemplate": "EmailTemplateController.create",
  "GET /emailtemplate": "EmailTemplateController.read",
  "GET /emailtemplate/getAll": "EmailTemplateController.getAll",
  "PUT /emailtemplate": "EmailTemplateController.update",
  "DELETE /emailtemplate": "EmailTemplateController.delete",
  "get /getUserEmailTemplate": "EmailTemplateController.getUserEmailTemplate",
  "get /affiliate/count": "EmailTemplateController.affiliateCount",

  "get /affiliate/banners": "BannerController.getAllAffiliateBanner",

  "POST /affiliatelink": "AffiliateLinkController.create",
  "GET /affiliatelink/all": "AffiliateLinkController.find",
  "GET /findGraph": "AffiliateLinkController.findGraph",
  "GET /affiliatelink": "AffiliateLinkController.findOne",
  "PUT /affiliatelink": "AffiliateLinkController.update",
  "DELETE /affiliatelink": "AffiliateLinkController.destroy",
  "get /affiliatelink/report": "AffiliateLinkController.report",
  "put /update/commission/status": "AffiliateLinkController.updateCommission",
  "GET /affiliatelink/all/admin": "AffiliateLinkController.find_2_admin",
  "GET /admin/affiliate-order/detail": "AffiliateLinkController.affiliateOrderDetail",



  /**
   * @FirstPromoter
   */

  "GET /firstpromoterdata/listing":
    "FirstpromoterController.firstPromoterDataListing",
  "GET /firstpromoterdata/detail":
    "FirstpromoterController.firstPromoterDataDetail",
  "GET /firstpromoterdata":
    "FirstpromoterController.firstPromoterDataDetail",
  "DELETE /firstpromoter/delete": "FirstpromoterController.removeFirstPromoter",
  "PUT /firstpromoter/update": "FirstpromoterController.updateFirstPromoter",
  "POST /firstpromoterdata/export":
    "FirstpromoterController.exportFirstPromoterData",
  "POST /scalenutdata/export": "FirstpromoterController.exportScalenutData",

  "POST /promoters/create": "FirstpromoterController.addFirstPromoter",
  "PUT /promoters/edit": "FirstpromoterController.editFirstPromoter",
  "GET /promoters/get": "FirstpromoterController.firstPromoterDetail",
  "GET /promoters/getAll": "FirstpromoterController.getAllFirstPromoters",
  "DELETE /promoters/delete": "FirstpromoterController.deleteFirstPromoter",
  "POST /promoters/import": "FirstpromoterController.importFirstPromoter",

  /**
   * @ActivityHistory
   */

  "get /activity-logs": "ActivityHistoryController.getAllActivityHistory",
  "get /activity-log": "ActivityHistoryController.getActivityHistoryById",

  /**
   * @Analytics
   */

  "get /analytics-sales": "AnalyticsController.salesAnalytics",
  "get /analytics-reports": "AnalyticsController.reportAnalytics",
  "get /analytics-click": "AnalyticsController.clickAnalytics",

  /**
   * @GeneralPurposeTracking
   */

  "post /gptrack": "GeneralPurposeTrackingController.addGPT",
  "get /gptrack": "GeneralPurposeTrackingController.getGPTById",
  "get /gptrack/list": "GeneralPurposeTrackingController.getAllGPT",
  "delete /gptrack/delete": "GeneralPurposeTrackingController.deleteGPTById",

  /**
   * @CampaignRequestByAffiliate
   */
  "post /campaign-request":
    "CampaignRequestByAffiliateController.sendCampaignRequestToBrand",
  "get /campaign-request":
    "CampaignRequestByAffiliateController.getRequestById",
  "get /campaign-requests":
    "CampaignRequestByAffiliateController.getAllRequestsForBrand",
  //  "get /campaign-request/public-campaigns": "CampaignRequestByAffiliateController.getAllPublicCampaigns",
  "put /campaign-request/change-status":
    "CampaignRequestByAffiliateController.changeRequestStatus",

  /*
   * @BankAccount
   */
  "post /account/create": "BankAccountController.createAccount",
  "post /account/update/status": "BankAccountController.updateAccountStatus",
  "get /account/transfer/listing": "BankAccountController.transferListing",
  "get /account/transfer/detail": "BankAccountController.transferDetail",
  "post /account/webhook": "BankAccountController.webhook",
  "get /account/retrieve": "BankAccountController.retriveAccount",
  "post /account/link/regenerate":
    "BankAccountController.regenrateOnBoardingLink",
  "delete /account/delete": "BankAccountController.deleteAccount",
  /**
   * @BankAccountController
   */

  "post /transfer/payment": "BankAccountController.transferPayment",

  // new api which take only link
  "get /link/:link": "CookiesController.getLink",

  /**
   * @EmailSentSettingController
   */
  "post /email/setting/add": "EmailSentSettingController.addEmailSentSetting",
  "put /email/setting/update":
    "EmailSentSettingController.updateEmailSentSetting",
  "get /email/setting/list":
    "EmailSentSettingController.getAllEmailSentSettingList",
  "get /email/setting/detail": "EmailSentSettingController.getById",
  "delete /email/setting/delete": "EmailSentSettingController.deleteEmailSent",

  /**
   * @LinkGenerateController
   */
  "post /link/generate/add": "LinkGenerateController.addLinkGenerate",
  "put /link/generate/update": "LinkGenerateController.updateLinkGenerate",
  "get /link/generate/detail": "LinkGenerateController.getByIdLinkGenerate",
  "get /link/generate/listing": "LinkGenerateController.getAllLinkGenerate",
  "delete /link/generate/delete": "LinkGenerateController.deleteLinkGenerate",

  /**
   * @ExportController
   */
  "get /reports/performance/export": "ExportController.exportPerformanceReport",

  /**
   * @CommissionCronController
   */
   // Monthly commission invoice routes
  "post /commission/generate-monthly-invoices": "CommissionCronController.generateSingleMonthlyInvoice",
  'get /commission/monthly-invoices/admin/list': 'CommissionCronController.listMonthlyInvoices',
  'get /commission/monthly-invoices/list': 'CommissionCronController.getMonthlyInvoice',
  'put /commission/monthly-invoices/update/status': 'CommissionCronController.getMonthlyInvoiceStatus',

  /**
   * @PostbackUrlController
   */
  "post /postback-url/add": "PostbackUrlController.addPostbackUrl",
  "get /postback-url/add-get": "PostbackUrlController.addPostbackUrlGet",
  "get /postback-url/detail": "PostbackUrlController.getPostbackUrlById",
  "get /postback-url/list": "PostbackUrlController.getAllPostbackUrls",
  "put /postback-url/update": "PostbackUrlController.updatePostbackUrl",
  "delete /postback-url/delete": "PostbackUrlController.deletePostbackUrl",
  "get /postback-url/my": "PostbackUrlController.getMyPostbackUrl",

};
