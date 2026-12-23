/**
 * Policy Mappings
 * (sails.config.policies)
 *
 * Policies are simple functions which run **before** your actions.
 *
 * For more information on configuring policies, check out:
 * https://sailsjs.com/docs/concepts/policies
 */


module.exports.policies = {

  /***************************************************************************
  *                                                                          *
  * Default policy for all controllers and actions, unless overridden.       *
  * (`true` allows public access)                                            *
  *                                                                          *
  ***************************************************************************/

  '*': 'isAuthorized',

  PlatformController: {
    '*': true,
  },

  WhiteLabelOnboardingController: {
    '*': true,
  },

  WhiteLabelShopifyController: {
    callback: true,
    webhook: true,
    trackEvent: true,
  },


  UsersController: {
    // 'adminSignin': true,
    'registerBrandWithPlan': true,    
    'register': true,
    'userSignin': true,
    'verifyUser': true,
    'checkEmail': true,
    'forgotPassword': true,
    'resetPassword': true,
    'adminSignin': true,
    'userDetails': true,
    "forgotPasswordFrontend": true,
    "registerWithBrandId" : true,
    "userDetail" : true,
    userAutoLogin: true,
    getUserByEmail: true,
    userSocialLogin: true,
    verifyUserEmail: true,
    reverifyUser: true,
    deleteUserWithoutAuth: true,
    userDetail: true,
    googleLoginAuthentication: true,
    googleLogin: true,
    userNameCheck:true,
  },
  BankAccountController: {
    webhook: true
  },
  SubscriptionPlansController: {
    getAllSubscriptionPlans: true,
    //payNowOnStripe: true,
    //subscribeOnBraintree: true,
    webhook: true
  },
  StripeController: {
    webhook: true,
    addCard: true,
    createCheckoutSession: true
  },
  FaqController: {
    getAllFaqs: true,
    faqDetail: true,
  },
  ContentManagementController: {
    getAllContents: true,
    getContent: true,
  },
  BlogController: {
    getAllBlogs: true,
    getById: true,
  },
  CountriesController: {
    getAllCountries: true,
  },
  ReviewsController: {
    getAllReviews: true,
  },
  SettingsController: {
    getSettings: true,
  },
  // PaypalController: {
  //   generateToken: true,
  //   addProductsAxios: true
  // },
  // BraintreeController: {
  //   NewPlan: true
  // }
  CardBraintreeController: {
    addCard: true
  },
  TrackingManagementController: {
    addTracking: true
  },
  CookiesController: {
    savedCookies: true,
    getLink: true,
  },
  
  // AffiliateLinkController: {
  //   shorturl: true,
  //   getOriginalUrl: true

  // }
  AffiliateLinkController:{

    create:true
  },
  FirstpromoterController:{
    removeFirstPromoter:true,
    updateFirstPromoter:true,
    exportScalenutData:true
  },
  GeneralPurposeTrackingController: {
    addGPT: true
  },
  ScriptController : {
    getById : true
  },
  CouponController : {
    getAllCoupon : true
  },
};
