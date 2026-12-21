const Joi = require('joi');
const Validate = require('./Validate').validate;

const affiliatePaymentMethodSchema = Joi.alternatives().try(
    Joi.array().items(Joi.string().valid("bank_transfer", "paypal")),
    Joi.string().valid("bank_transfer", "paypal", "both", "")
).optional().allow(null);

const bankDetailsSchema = Joi.object({
    account_holder_name: Joi.string().optional().allow("", null),
    bank_name: Joi.string().optional().allow("", null),
    account_number: Joi.string().optional().allow("", null),
    ifsc_code: Joi.string().optional().allow("", null),
    swift_bic_code: Joi.string().optional().allow("", null),
    branch_name: Joi.string().optional().allow("", null),
}).optional().allow(null);

const paypalDetailsSchema = Joi.object({
    paypal_email: Joi.string().trim().email().optional().allow("", null),
}).optional().allow(null);

exports.register = async (req, res, next) => {

    const schema = Joi.object({

        company_name: Joi.string().optional().allow("", null),
        company_registration_number: Joi.string().optional().allow("", null),
        company_url: Joi.string().optional().allow("", null),
        billing_email: Joi.string().optional().allow("", null),
        taxId: Joi.string().optional().allow("", null),
        industry: Joi.string().optional().allow("", null),
        sub_domain: Joi.string().optional().allow("", null),
        tracking_hostname: Joi.string().optional().allow("", null),
        white_label_address: Joi.object().optional().allow(null),
        white_label_progress: Joi.object({
            a: Joi.boolean().optional(),
            b: Joi.boolean().optional(),
            c: Joi.boolean().optional(),
            d: Joi.boolean().optional()
        }).optional(),
        stripe_key: Joi.string().optional().allow("", null),
        stripe_environment: Joi.string().optional().allow("", null),
        stripe_currency: Joi.string().optional().allow("", null),
        stripe_statement_descriptor: Joi.string().optional().allow("", null),
        company_email: Joi.string().optional().allow("", null),
        company_address: Joi.string().optional().allow("", null),
        company_country_code: Joi.string().optional().allow("", null),
        company_dial_code: Joi.string().optional().allow("", null),
        company_mobile_no: Joi.string().optional().allow("", null).min(5).max(12),

        firstName: Joi.string().optional().min(3).max(50).allow(""),
        lastName: Joi.string().optional().allow("").max(50),
        fullName: Joi.string().optional().allow("").min(3).max(50),
        brand_name: Joi.string().optional().allow("").min(3).max(50).messages({
            'string.min': 'Your brand name is too short. Please ensure it contains at least 3 characters.'
        }),
        email: Joi.string().required(),
        password: Joi.string().required(),
        role: Joi.string().optional().valid("brand", "affiliate", "admin", "customer", "white_lable"),
        countryCode: Joi.string().optional().allow(""),
        dialCode: Joi.string().optional().allow(""),
        address: Joi.string().optional().allow(""),
        country: Joi.string().optional().allow(""),
        state: Joi.string().optional().allow(""),
        city: Joi.string().optional().allow(""),
        pincode: Joi.string().optional().allow("").max(12),
        parter_manager_id: Joi.string().optional().allow(null),
        account_executive_id: Joi.string().optional().allow(null),
        refferedBy: Joi.string().optional().valid('active', 'deactive'),
        status: Joi.string().optional().valid('active', 'deactive'),
        labels: Joi.string().optional().allow(""),
        currency: Joi.string().optional().allow(""),
        allow_notification: Joi.boolean().optional(),
        is_enable_mediacost: Joi.boolean().optional(),
        createdByBrand: Joi.string().optional().allow(null),
        affiliate_group: Joi.string().optional().allow("", null),
        isSetPasswordManually: Joi.boolean().optional(),
        campaign_unique_id: Joi.string().optional().allow(""),
        payment_method: Joi.string().optional(),
        paymentMethodType: Joi.string().optional().allow("", null),
        affiliate_payment_method: affiliatePaymentMethodSchema,
        bank_details: bankDetailsSchema,
        paypal_details: paypalDetailsSchema,
        device_token: Joi.string().optional().allow(""),
        referral_code: Joi.string().optional().allow(""),
        propertyType: Joi.array().optional().allow(null),
        defaultCurrency : Joi.string().optional().allow(""),
        userName: Joi.string().optional(),
        request_status : Joi.string().optional().valid('accepted','pending').allow("",null),
        brand_id : Joi.string().optional().allow("",null),
        paymentMethodType: Joi.string().optional().allow("", null),
        logo1 : Joi.string().optional().allow("",null),
        affiliateSignupText : Joi.string().optional().allow("",null),
        payout_amount : Joi.string().optional().allow("",null),
        job_title: Joi.string().optional().allow("",null),
        termandconditon: Joi.boolean().optional(),
        mobileNo: Joi.string().optional().allow("").min(5).max(12),

    });
    return await Validate(schema, req, res);

}

exports.registerBrandWithPlan = async (req, res, next) => {

    const schema = Joi.object({

        company_name: Joi.string().optional().allow("", null),
        company_registration_number: Joi.string().optional().allow("", null),
        company_url: Joi.string().optional().allow("", null),
        billing_email: Joi.string().optional().allow("", null),
        taxId: Joi.string().optional().allow("", null),
        industry: Joi.string().optional().allow("", null),
        sub_domain: Joi.string().optional().allow("", null),
        tracking_hostname: Joi.string().optional().allow("", null),
        white_label_address: Joi.object().optional().allow(null),
        white_label_progress: Joi.object({
            a: Joi.boolean().optional(),
            b: Joi.boolean().optional(),
            c: Joi.boolean().optional(),
            d: Joi.boolean().optional()
        }).optional(),
        stripe_key: Joi.string().optional().allow("", null),
        stripe_environment: Joi.string().optional().allow("", null),
        stripe_currency: Joi.string().optional().allow("", null),
        stripe_statement_descriptor: Joi.string().optional().allow("", null),
        company_email: Joi.string().optional().allow("", null),
        company_address: Joi.string().optional().allow("", null),
        company_country_code: Joi.string().optional().allow("", null),
        company_dial_code: Joi.string().optional().allow("", null),
        company_mobile_no: Joi.string().optional().allow("", null).min(5).max(12),

        firstName: Joi.string().optional().min(3).max(50).allow(""),
        lastName: Joi.string().optional().allow("").max(50),
        fullName: Joi.string().optional().allow("").min(3).max(50),
        brand_name: Joi.string().optional().allow("").min(3).max(50).messages({
            'string.min': 'Your brand name is too short. Please ensure it contains at least 3 characters.'
        }),
        email: Joi.string().required(),
        password: Joi.string().optional(),
        role: Joi.string().optional().valid("brand", "registerBrandWithPlan", "white_lable"),
        countryCode: Joi.string().optional().allow(""),
        dialCode: Joi.string().optional().allow(""),
        address: Joi.string().optional().allow(""),
        country: Joi.string().optional().allow(""),
        state: Joi.string().optional().allow(""),
        city: Joi.string().optional().allow(""),
        pincode: Joi.string().optional().allow("").max(12),
        parter_manager_id: Joi.string().optional().allow(null),
        account_executive_id: Joi.string().optional().allow(null),
        refferedBy: Joi.string().optional().valid('active', 'deactive'),
        status: Joi.string().optional().valid('active', 'deactive'),
        labels: Joi.string().optional().allow(""),
        currency: Joi.string().optional().allow(""),
        allow_notification: Joi.boolean().optional(),
        is_enable_mediacost: Joi.boolean().optional(),
        createdByBrand: Joi.string().optional().allow(null),
        affiliate_group: Joi.string().optional().allow("", null),
        isSetPasswordManually: Joi.boolean().optional(),
        campaign_unique_id: Joi.string().optional().allow(""),
        payment_method: Joi.string().optional(),
        paymentMethodType: Joi.string().optional().allow("", null),
        affiliate_payment_method: affiliatePaymentMethodSchema,
        bank_details: bankDetailsSchema,
        paypal_details: paypalDetailsSchema,
        device_token: Joi.string().optional().allow(""),
        referral_code: Joi.string().optional().allow(""),
        plan_id: Joi.string().required(),
        special_plan_id: Joi.string().optional().allow(null),
        network_plan_amount: Joi.number().required(),
        managed_services_plan_amount: Joi.number().optional(),
        interval: Joi.string().required(),
        interval_count: Joi.number().required(),
        isSpecial: Joi.boolean().required(),
        promoId: Joi.string().optional().allow(""),
        timezone: Joi.string().optional().allow(""),
        userName: Joi.string().optional(),
         logo1 : Joi.string().optional().allow("",null),
        affiliateSignupText : Joi.string().optional().allow("",null),
        payout_amount : Joi.string().optional().allow("",null),
        job_title: Joi.string().optional().allow("",null),
        termandconditon: Joi.boolean().optional(),
        mobileNo: Joi.string().optional().allow("").min(5).max(12),


    }).options({ allowUnknown: true });
    return await Validate(schema, req, res);

}

exports.addUser = async (req, res, next) => {
    const schema = Joi.object({

        company_name: Joi.string().optional().allow("", null),
        company_registration_number: Joi.string().optional().allow("", null),
        company_url: Joi.string().optional().allow("", null),
        billing_email: Joi.string().optional().allow("", null),
        taxId: Joi.string().optional().allow("", null),
        industry: Joi.string().optional().allow("", null),
        sub_domain: Joi.string().optional().allow("", null),
        tracking_hostname: Joi.string().optional().allow("", null),
        white_label_address: Joi.object().optional().allow(null),
        white_label_progress: Joi.object({
            a: Joi.boolean().optional(),
            b: Joi.boolean().optional(),
            c: Joi.boolean().optional(),
            d: Joi.boolean().optional()
        }).optional(),
        stripe_key: Joi.string().optional().allow("", null),
        stripe_environment: Joi.string().optional().allow("", null),
        stripe_currency: Joi.string().optional().allow("", null),
        stripe_statement_descriptor: Joi.string().optional().allow("", null),
        company_email: Joi.string().optional().allow("", null),
        company_address: Joi.string().optional().allow("", null),
        company_country_code: Joi.string().optional().allow("", null),
        company_dial_code: Joi.string().optional().allow("", null),
        company_mobile_no: Joi.string().optional().allow("", null).min(5).max(12),

        firstName: Joi.string().optional().min(3).max(50).allow(""),
        lastName: Joi.string().optional().allow("").max(50),
        fullName: Joi.string().optional().allow("").min(3).max(50),
        email: Joi.string().required(),
        password: Joi.string().optional(),
        languages: Joi.string().optional(),
        bio: Joi.string().optional().allow(""),
        description: Joi.string().optional().allow(""),
        website: Joi.string().optional().allow(""),
        about_content: Joi.string().optional().allow(""),
        mobileNo: Joi.string().optional().allow("").min(5).max(12),
        image: Joi.string().optional().allow(""),
        role: Joi.string().required().valid('brand', 'affiliate', 'team', 'customer', 'users', 'affiliate', 'operator', 'analyzer', 'publisher', 'staff', 'white_lable'),
        category_id: Joi.string().optional().allow(null),
        gender: Joi.string().optional(),
        country: Joi.string().optional().allow(""),
        state: Joi.string().optional().allow(""),
        city: Joi.string().optional().allow(""),
        pincode: Joi.string().optional().allow("").max(12),
        social_media_platforms: Joi.array().optional().items(
            Joi.string().optional().allow("").valid("youtube", "tiktok", "twitter", "instagram", "linkedin",)
        ),

        instagram_username: Joi.string().optional().allow(""),
        instagram_profile_link: Joi.string().optional().allow(""),

        youtube_username: Joi.string().optional().allow(""),
        youtube_profile_link: Joi.string().optional().allow(""),

        twitter_username: Joi.string().optional().allow(""),
        twitter_profile_link: Joi.string().optional().allow(""),

        linkedin_username: Joi.string().optional().allow(""),
        linkedin_profile_link: Joi.string().optional().allow(""),

        tags: Joi.array().optional().items(
            Joi.string().optional()
        ),

        lat: Joi.string().optional(),
        lng: Joi.string().optional(),

        permissions: Joi.object({
            affiliate_disabled: Joi.boolean().optional(),
            affiliate_read: Joi.boolean().optional(),
            affiliate_write: Joi.boolean().optional(),

            brand_disabled: Joi.boolean().optional(),
            brand_read: Joi.boolean().optional(),
            brand_write: Joi.boolean().optional(),

            is_admin_access: Joi.boolean().optional(),
        }),
        isTrusted: Joi.boolean().optional(),
        isFeatured: Joi.boolean().optional(),
        countryCode: Joi.string().optional().allow(""),
        dialCode: Joi.string().optional().allow(""),
        address: Joi.string().optional().allow(""),
        labels: Joi.string().optional().allow(""),
        currency: Joi.string().optional().allow(""),
        createdByBrand: Joi.string().optional().allow(null),
        reffering_affiliate: Joi.string().optional(),
        affiliate_code: Joi.string().optional(),
        reffer_domain: Joi.string().optional(),

        //Extra keys for affiliate
        address2: Joi.string().optional().allow(""),
        auto_invoice: Joi.boolean().optional(),
        is_hide_invoice: Joi.boolean().optional(),
        billing_frequency: Joi.string().optional(),
        payment_method: Joi.string().optional(),
        paymentMethodType: Joi.string().optional().allow("", null),
        affiliate_payment_method: affiliatePaymentMethodSchema,
        bank_details: bankDetailsSchema,
        paypal_details: paypalDetailsSchema,
        tax_detail: Joi.string().optional().allow(""),
        default_invoice_setting: Joi.string().optional(),
        title: Joi.string().optional(),
        time_zone: Joi.string().optional(),
        instant_messaging: Joi.string().optional(),
        language: Joi.string().optional(),
        work_phone: Joi.string().optional().allow("").min(5),
        isSendActivationEmail: Joi.boolean().optional(),
        isSetPasswordManually: Joi.boolean().optional(),
        affiliate_group: Joi.string().optional().allow("", null),
        refferedBy: Joi.string().optional().valid('active', 'deactive'),
        cellDialCode: Joi.string().optional().allow(""),

        parter_manager_id: Joi.string().optional().allow(null),
        account_executive_id: Joi.string().optional().allow(null),
        status: Joi.string().optional().valid('active', 'deactive'),
        allow_notification: Joi.boolean().optional(),
        is_enable_mediacost: Joi.boolean().optional(),
        device_token: Joi.string().optional().allow(""),
        //Bank details
        // accountholder_name: Joi.string().optional(),
        // routing_number: Joi.string().optional().min(9),
        // account_number: Joi.string().optional(),
        // ssn_number: Joi.string().optional().min(9),

        // dob: Joi.object({
        //     day: Joi.number().optional(),
        //     month: Joi.number().optional(),
        //     year: Joi.number().optional(),
        // }).optional(),

        front_image: Joi.string().optional(),
        back_image: Joi.string().optional(),
        // company_name: Joi.string().required(),


        federal_text_classification: Joi.string().optional().valid("individual", "s_corporation", "c_corporation", "patnership", "limited_liability",),
        social_security_number: Joi.string().optional(),
        tax_classification: Joi.string().optional(),
        tax_name: Joi.string().optional(),
        is_us_citizen: Joi.boolean().optional(),
        trade_name: Joi.string().optional().allow(""),
        ein: Joi.string().optional().allow(""),
        consent_agreed: Joi.boolean().optional(),
        signature: Joi.string().optional().allow(""),
        timezone: Joi.string().optional().allow(""),
        signature_date: Joi.date().optional().allow(""),
        propertyType: Joi.array().optional().allow(null),
        defaultCurrency : Joi.string().optional().allow(""),
        userName: Joi.string().optional(),
         logo1 : Joi.string().optional().allow("",null),
        affiliateSignupText : Joi.string().optional().allow("",null),

        payout_amount : Joi.string().optional().allow("",null),
        job_title: Joi.string().optional().allow("",null),
        termandconditon: Joi.boolean().optional(),



    });
    return await Validate(schema, req, res);

}

exports.userName = async (req, res, next) => {
    const schema = Joi.object({
      userName: Joi.string().required(),
    });
    return await Validate(schema, req, res);

}

exports.editProfile = async (req, res, next) => {

    const schema = Joi.object({
        id: Joi.string().required(),
        firstName: Joi.string().optional().min(3).max(50).allow(""),
        lastName: Joi.string().optional().allow("").max(50),
        fullName: Joi.string().optional().allow("").min(3).max(50),
        brand_name: Joi.string().optional().allow("").min(3).messages({
            'string.min': 'Your brand name is too short. Please ensure it contains at least 3 characters.'
        }),
        email: Joi.string().optional(),
        affiliate_type: Joi.string().optional().valid("individual", "business"),
        password: Joi.string().optional(),
        description: Joi.string().optional().allow(""),
        website: Joi.string().optional().allow(""),
        bio: Joi.string().optional().allow(""),
        about_content: Joi.string().optional().allow(""),
        countryCode: Joi.string().optional().allow(""),
        dialCode: Joi.string().optional().allow(""),
        mobileNo: Joi.string().optional().allow("").min(5).max(12),
        image: Joi.string().optional().allow(""),
        gender: Joi.string().optional().allow(null),
        baseImg: Joi.string().optional().allow(""),
        address: Joi.string().optional().allow(""),
        country: Joi.string().optional().allow(""),
        state: Joi.string().optional().allow(""),
        city: Joi.string().optional().allow(""),
        pincode: Joi.string().optional().allow("").max(12),
        updated_password: Joi.string().optional(),
        social_media_platforms: Joi.array().optional().items(
            Joi.string().optional().allow("").valid("youtube", "tiktok", "twitter", "instagram", "linkedin",)
        ),

        instagram_username: Joi.string().optional().allow(""),
        instagram_profile_link: Joi.string().optional().allow(""),

        youtube_username: Joi.string().optional().allow(""),
        youtube_profile_link: Joi.string().optional().allow(""),

        twitter_username: Joi.string().optional().allow(""),
        twitter_profile_link: Joi.string().optional().allow(""),

        linkedin_username: Joi.string().optional().allow(""),
        linkedin_profile_link: Joi.string().optional().allow(""),

        tags: Joi.array().optional().items(
            Joi.string().optional()
        ),

        lat: Joi.string().optional(),
        lng: Joi.string().optional(),

        company_email: Joi.string().optional().allow(""),
        company_address: Joi.string().optional().allow(""),
        company_country_code: Joi.string().optional().allow(""),
        company_dial_code: Joi.string().optional().allow(""),
        company_mobile_no: Joi.string().optional().allow("").min(5).max(12),
        budget_from: Joi.number().optional().min(0),


        //Extra keys for affiliate
        address2: Joi.string().optional().allow(""),
        auto_invoice: Joi.boolean().optional(),
        is_hide_invoice: Joi.boolean().optional(),
        billing_frequency: Joi.string().optional(),
        payment_method: Joi.string().optional(),
        paymentMethodType: Joi.string().optional().allow("", null),
        affiliate_payment_method: affiliatePaymentMethodSchema,
        bank_details: bankDetailsSchema,
        paypal_details: paypalDetailsSchema,
        tax_detail: Joi.string().optional().allow(""),
        default_invoice_setting: Joi.string().optional(),
        title: Joi.string().optional(),
        time_zone: Joi.string().optional(),
        instant_messaging: Joi.string().optional(),
        language: Joi.string().optional(),
        work_phone: Joi.string().optional().allow("").min(5),
        isSendActivationEmail: Joi.boolean().optional(),
        isSetPasswordManually: Joi.boolean().optional(),
        affiliate_group: Joi.string().optional().allow("", null),
        refferedBy: Joi.string().optional().valid('active', 'deactive'),
        cellDialCode: Joi.string().optional().allow(""),

        parter_manager_id: Joi.string().optional().allow(null),
        account_executive_id: Joi.string().optional().allow(null),
        status: Joi.string().optional().valid('active', 'deactive'),
        labels: Joi.string().optional(),
        allow_notification: Joi.boolean().optional(),
        is_enable_mediacost: Joi.boolean().optional(),

        permissions: Joi.object({
            id: Joi.string().required(),
            affiliate_disabled: Joi.boolean().optional(),
            affiliate_read: Joi.boolean().optional(),
            affiliate_write: Joi.boolean().optional(),

            brand_disabled: Joi.boolean().optional(),
            brand_read: Joi.boolean().optional(),
            brand_write: Joi.boolean().optional(),

            is_admin_access: Joi.boolean().optional(),
        }),
        isTrusted: Joi.boolean().optional(),
        isFeatured: Joi.boolean().optional(),

        category_id: Joi.alternatives().try(Joi.array(), Joi.string().valid("")).optional().allow(null),
        sub_category_id: Joi.alternatives().try(Joi.array(), Joi.string().valid("")).optional().allow(null),
        sub_child_category_id: Joi.alternatives().try(Joi.array(), Joi.string().valid("")).optional().allow(null),
        affiliate_website: Joi.array().allow(null),

        step: Joi.number().optional().min(1).max(4),
        profile_status: Joi.string().optional().valid('pending', 'completed'),

        accountholder_name: Joi.string().optional(),
        routing_number: Joi.string().optional().min(9),
        account_number: Joi.string().optional(),
        // first_name: Joi.string().optional(),
        // last_name: Joi.string().optional(),
        // mobile: Joi.string().optional(),
        ssn_number: Joi.string().optional().min(9),

        // dob: Joi.object({
        //     day: Joi.number().optional(),
        //     month: Joi.number().optional(),
        //     year: Joi.number().optional(),
        // }).optional(),

        // address: Joi.object({
        //     line1: Joi.string().optional(),
        //     city: Joi.string().optional(),
        //     state: Joi.string().optional(),
        //     postal_code: Joi.string().optional()
        // }).optional(),

        // frontdoc: Joi.string().optional(),
        // backdoc: Joi.string().optional(),
        company_name: Joi.string().optional(),
        company_registration_number: Joi.string().optional().allow(""),
        company_url: Joi.string().optional().allow(""),
        billing_email: Joi.string().optional().allow(""),
        taxId: Joi.string().optional().allow(""),
        industry: Joi.string().optional().allow(""),
        sub_domain: Joi.string().optional().allow(""),
        tracking_hostname: Joi.string().optional().allow(""),
        white_label_address: Joi.object().optional().allow(null),
        white_label_progress: Joi.object({
            a: Joi.boolean().optional(),
            b: Joi.boolean().optional(),
            c: Joi.boolean().optional(),
            d: Joi.boolean().optional()
        }).optional(),
        stripe_key: Joi.string().optional().allow(""),
        stripe_environment: Joi.string().optional().allow(""),
        stripe_currency: Joi.string().optional().allow(""),
        stripe_statement_descriptor: Joi.string().optional().allow(""),
        federal_text_classification: Joi.string().optional().valid("individual", "s_corporation", "c_corporation", "patnership", "limited_liability",),
        social_security_number: Joi.string().optional(),
        tax_classification: Joi.string().optional(),
        tax_name: Joi.string().optional(),
        is_us_citizen: Joi.boolean().optional(),
        trade_name: Joi.string().optional().allow(""),
        ein: Joi.string().optional().allow(""),
        consent_agreed: Joi.boolean().optional(),
        signature: Joi.string().optional().allow(""),
        timezone: Joi.string().optional().allow(""),
        signature_date: Joi.date().optional().allow(""),
        currencies: Joi.array().optional().allow(null),
        propertyType: Joi.array().optional().allow(null),
        defaultCurrency : Joi.string().optional().allow(""),
        userName: Joi.string().optional(),
         logo1 : Joi.string().optional().allow("",null),
        affiliateSignupText : Joi.string().optional().allow("",null),
        payout_amount : Joi.string().optional().allow("",null),
        job_title: Joi.string().optional().allow("",null),
        termandconditon: Joi.boolean().optional(),
        brand_name: Joi.string().optional().allow("").min(3).max(50).messages({
            'string.min': 'Your brand name is too short. Please ensure it contains at least 3 characters.'
        }),
        role: Joi.string().optional().valid("brand", "affiliate", "admin", "customer", "white_lable"),
        currency: Joi.string().optional().allow(""),
        createdByBrand: Joi.string().optional().allow(null),
        campaign_unique_id: Joi.string().optional().allow(""),
        device_token: Joi.string().optional().allow(""),
        referral_code: Joi.string().optional().allow(""),
        request_status : Joi.string().optional().valid('accepted','pending').allow("",null),
        brand_id : Joi.string().optional().allow("",null),
        paymentMethodType: Joi.string().optional().allow("", null),

    });
    return await Validate(schema, req, res);

}

exports.verifyUserEmail = async (req, res, next) => {
    const schema = Joi.object({
        id: Joi.string().required(),
        verificationCode: Joi.string().required(),
    });
    return await Validate(schema, req, res);
}
exports.resendOtp = async (req, res, next) => {
    const schema = Joi.object({
        id: Joi.string().required(),
    });
    return await Validate(schema, req, res);
}

// exports.editUser = async (req, res, next) => {
//     const schema = Joi.object({
//         id: Joi.string().required(),
//         firstName: Joi.string().optional().min(3).max(50).allow(""),
//         lastName: Joi.string().optional().allow("").max(50),
//         fullName: Joi.string().optional().allow("").min(3).max(50),
//         email: Joi.string().optional(),
//         password: Joi.string().optional(),
//         description: Joi.string().optional().allow(""),
//         website: Joi.string().optional().allow(""),
//         bio: Joi.string().optional().allow(""),
//         about_content: Joi.string().optional().allow(""),
//         countryCode: Joi.string().optional().allow(""),
//         dialCode: Joi.string().optional().allow(""),
//         mobileNo: Joi.string().optional().allow("").min(5).max(12),
//         image: Joi.string().optional().allow(""),
//         gender: Joi.string().optional().allow(null),
//         address: Joi.string().optional().allow(""),
//         country: Joi.string().optional().allow(""),
//         state: Joi.string().optional().allow(""),
//         city: Joi.string().optional().allow(""),
//         pincode: Joi.string().optional().allow("").max(12),
//         social_media_platforms: Joi.array().optional().items(
//             Joi.string().optional().allow("").valid("youtube", "tiktok", "twitter", "instagram", "linkedin",)
//         ),

//         instagram_username: Joi.string().optional().allow(""),
//         instagram_profile_link: Joi.string().optional().allow(""),

//         tiktok_username: Joi.string().optional().allow(""),
//         tiktok_profile_link: Joi.string().optional().allow(""),

//         youtube_username: Joi.string().optional().allow(""),
//         youtube_profile_link: Joi.string().optional().allow(""),

//         twitter_username: Joi.string().optional().allow(""),
//         twitter_profile_link: Joi.string().optional().allow(""),

//         linkedin_username: Joi.string().optional().allow(""),
//         linkedin_profile_link: Joi.string().optional().allow(""),

//         niches: Joi.array().optional().items(
//             Joi.string().optional()
//         ),
//         tags: Joi.array().optional().items(
//             Joi.string().optional()
//         ),

//         lat: Joi.string().optional(),
//         lng: Joi.string().optional(),
//         isFeatured: Joi.boolean().optional(),
//         permissions: Joi.object({
//             id: Joi.string().required(),
//             influencer_disabled: Joi.boolean().optional(),
//             influencer_read: Joi.boolean().optional(),
//             influencer_write: Joi.boolean().optional(),

//             brand_disabled: Joi.boolean().optional(),
//             brand_read: Joi.boolean().optional(),
//             brand_write: Joi.boolean().optional(),

//             is_admin_access: Joi.boolean().optional(),
//         }),
//     });
//     return await Validate(schema, req, res);

// }


exports.changePassword = async (req, res, next) => {
    const schema = Joi.object({
        newPassword: Joi.string().required(),
        confirmPassword: Joi.string().optional(),
        currentPassword: Joi.string().required(),
    });
    return await Validate(schema, req, res);
}

exports.resetPassword = async (req, res, next) => {
    const schema = Joi.object({
        code: Joi.string().required(),
        newPassword: Joi.string().required(),
        confirmPassword: Joi.string().optional(),
    });
    return await Validate(schema, req, res);
}

exports.forgotPassword = async (req, res, next) => {
    const schema = Joi.object({
        email: Joi.string().required(),
        // newPassword: Joi.string().required(),
    });
    return await Validate(schema, req, res);
}

exports.userAutoLogin = async (req, res, next) => {
    const schema = Joi.object({
        id: Joi.string().required(),
        device_token: Joi.string().optional().allow(""),
    });
    return await Validate(schema, req, res);
}

exports.updateBasicDetails = async (req, res, next) => {

    const schema = Joi.object({
        id: Joi.string().required(),
        dialCode: Joi.string().optional().allow(""),
        mobileNo: Joi.string().optional().allow("").min(5).max(12),
        image: Joi.string().optional().allow(""),
        logo1: Joi.string().optional().allow(""),
        banner_image: Joi.string().optional().allow(""),
    });
    return await Validate(schema, req, res);

}

exports.userSignin = async (req, res, next) => {
    const schema = Joi.object({
        email: Joi.string().required(),
        password: Joi.string().required(),
        device_token: Joi.string().optional().allow(""),
        remember: Joi.any().optional(),
    });
    return await Validate(schema, req, res);
}

exports.adminSignin = async (req, res, next) => {
    const schema = Joi.object({
        email: Joi.string().required(),
        password: Joi.string().required(),
        device_token: Joi.string().optional().allow(""),
        remember: Joi.any().optional(),
    });
    return await Validate(schema, req, res);
}

exports.userSocialLogin = async (req, res, next) => {
    const schema = Joi.object({

        company_name: Joi.string().optional().allow("", null),
        company_registration_number: Joi.string().optional().allow("", null),
        company_url: Joi.string().optional().allow("", null),
        billing_email: Joi.string().optional().allow("", null),
        taxId: Joi.string().optional().allow("", null),
        industry: Joi.string().optional().allow("", null),
        sub_domain: Joi.string().optional().allow("", null),
        tracking_hostname: Joi.string().optional().allow("", null),
        white_label_address: Joi.object().optional().allow(null),
        white_label_progress: Joi.object({
            a: Joi.boolean().optional(),
            b: Joi.boolean().optional(),
            c: Joi.boolean().optional(),
            d: Joi.boolean().optional()
        }).optional(),
        stripe_key: Joi.string().optional().allow("", null),
        stripe_environment: Joi.string().optional().allow("", null),
        stripe_currency: Joi.string().optional().allow("", null),
        stripe_statement_descriptor: Joi.string().optional().allow("", null),
        company_email: Joi.string().optional().allow("", null),
        company_address: Joi.string().optional().allow("", null),
        company_country_code: Joi.string().optional().allow("", null),
        company_dial_code: Joi.string().optional().allow("", null),
        company_mobile_no: Joi.string().optional().allow("", null).min(5).max(12),

        role: Joi.string().required().valid("brand", "affiliate", "customer", "white_lable"),
        email: Joi.string().optional().allow(""),
        facebook_auth_id: Joi.string().optional().allow(""),
        google_auth_id: Joi.string().optional().allow(""),
        firstName: Joi.string().optional().min(3).max(50).allow(""),
        lastName: Joi.string().optional().allow("").max(50),
        fullName: Joi.string().optional().allow("").min(3).max(50),
        gender: Joi.string().optional(),
        device_token: Joi.string().optional().allow(""),
    });
    return await Validate(schema, req, res);
}
