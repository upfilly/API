const nodemailer = require('nodemailer');
const smtpTransport = require('nodemailer-smtp-transport');
const multiTenant = require('../utils/multiTenant');

/**
 * Resolve SMTP settings from the active DB (tenant or master),
 * falling back to the Master DB when a tenant has no custom SMTP configured.
 */
exports.getSmtpConfig = async () => {
    let smtp = [];
    if (typeof Smtp !== 'undefined') {
        try {
            smtp = await Smtp.find({});
        } catch (e) {
            smtp = [];
        }
    }

    if (!smtp || smtp.length === 0) {
        const masterDb = await multiTenant.getMasterDb();
        if (masterDb) {
            smtp = await masterDb.collection('smtp').find({}).toArray();
        }
    }

    return (smtp && smtp.length > 0) ? smtp[0] : null;
};

exports.createTransporter = (smtpConfig) => {
    const port = Number(smtpConfig.port) || 587;
    return nodemailer.createTransport(smtpTransport({
        host: smtpConfig.host,
        port: port,
        secure: port === 465,
        debug: true,
        auth: {
            user: smtpConfig.user ? smtpConfig.user.trim() : smtpConfig.user,
            pass: smtpConfig.pass ? smtpConfig.pass.replace(/\s+/g, '') : smtpConfig.pass
        },
        tls: {
            rejectUnauthorized: false
        }
    }));
};

exports.test_smtp = async (to, subject, message, res) => {
    try {
        const smtpConfig = await exports.getSmtpConfig();
        if (smtpConfig) {
            const transport = exports.createTransporter(smtpConfig);
            let verify = await transport.verify();
            console.log(verify, '[verify]');
            return verify;
        }
        return false;
    } catch (error) {
        console.error('SMTP verification failed:', error);
        return false;
    }
};
