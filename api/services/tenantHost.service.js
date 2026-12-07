/**
 * api/services/tenantHost.service.js
 *
 * @description :: Host parsing and domain resolution matching the reference architecture:
 *                 - Distinguishes platform/root domains from tenant subdomains and custom CNAME domains
 *                 - Drops invalid or reserved hostnames
 *                 - Builds white-label portal URLs
 */

let localConfig = {};
try {
  localConfig = require('../../config/local');
} catch (e) {
  localConfig = {};
}

const RESERVED_SUBDOMAINS = new Set([
  'admin', 'api', 'app', 'www', 'mail', 'smtp', 'ftp', 'status', 'support',
  'help', 'docs', 'blog', 'cdn', 'static', 'track', 'click', 'dashboard',
  'login', 'billing', 'upfilly', 'upfillyapi', 'upfillyadmin', 'master', 'root', 'dev', 'staging'
]);

function extractHostname(value) {
  if (!value) return '';
  return String(value)
    .trim()
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split(':')[0]
    .toLowerCase()
    .trim();
}

function splitCsvHosts(value) {
  if (!value) return [];
  return String(value).split(',').map(extractHostname).filter(Boolean);
}

function isLocalOrIp(host) {
  return host === 'localhost' || host === '127.0.0.1' || /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
}

/**
 * Resolve configured platform domains & hosts dynamically from env, sails.config, and config/local.js
 * so staging/custom platform hosts (e.g. BACK_WEB_URL, ADMIN_WEB_URL, FRONT_WEB_URL) are not
 * misclassified as unregistered tenant custom domains.
 */
function getPlatformHostConfig() {
  const sailsCfg = (typeof sails !== 'undefined' && sails.config) ? sails.config : {};
  const frontHost = extractHostname(process.env.FRONT_WEB_URL || sailsCfg.FRONT_WEB_URL || localConfig.FRONT_WEB_URL);
  const normalizedFront = (frontHost && !isLocalOrIp(frontHost))
    ? (frontHost.startsWith('www.') ? frontHost.slice(4) : frontHost)
    : '';
  const configuredBase = extractHostname(sailsCfg.APP_BASE_DOMAIN || localConfig.APP_BASE_DOMAIN);
  const primaryBase = configuredBase || normalizedFront || extractHostname(process.env.APP_BASE_DOMAIN) || 'upfilly.com';

  const baseDomains = new Set([primaryBase, 'upfilly.com']);
  const rootHosts = new Set(splitCsvHosts(process.env.PLATFORM_ROOT_HOSTS || sailsCfg.PLATFORM_ROOT_HOSTS || localConfig.PLATFORM_ROOT_HOSTS));
  const adminHosts = new Set(splitCsvHosts(process.env.PLATFORM_ADMIN_HOSTS || sailsCfg.PLATFORM_ADMIN_HOSTS || localConfig.PLATFORM_ADMIN_HOSTS));

  if (frontHost && !isLocalOrIp(frontHost)) {
    rootHosts.add(frontHost);
    if (normalizedFront) {
      rootHosts.add(normalizedFront);
      baseDomains.add(normalizedFront);
    }
  }

  for (const base of baseDomains) {
    rootHosts.add(base);
    rootHosts.add(`www.${base}`);
    adminHosts.add(`admin.${base}`);
    adminHosts.add(`api.${base}`);
  }

  const configuredAdminUrls = [
    process.env.BACK_WEB_URL || sailsCfg.BACK_WEB_URL || localConfig.BACK_WEB_URL,
    process.env.ADMIN_WEB_URL || sailsCfg.ADMIN_WEB_URL || localConfig.ADMIN_WEB_URL,
    process.env.CHAT_WEB_URL || sailsCfg.CHAT_WEB_URL || localConfig.CHAT_WEB_URL
  ];
  for (const url of configuredAdminUrls) {
    const host = extractHostname(url);
    if (host && !isLocalOrIp(host)) {
      adminHosts.add(host);
    }
  }

  return { primaryBase, baseDomains, rootHosts, adminHosts };
}

module.exports = {
  /**
   * Parse incoming HTTP Host header
   * @param {string} rawHost - e.g. "acme.upfilly.com:6043", "partners.acmecorp.com", "upfilly.com"
   * @returns {Object} { kind: 'root'|'platform-admin'|'tenant'|'custom_domain', subdomain?: string, customDomain?: string, host: string }
   */
  parseTenantHost: function (rawHost) {
    if (!rawHost) {
      return { kind: 'root', host: '' };
    }

    const host = extractHostname(rawHost);

    // Check localhost, IP, or standard local dev hostnames
    if (isLocalOrIp(host)) {
      return { kind: 'root', host, isDev: true };
    }

    const { baseDomains, rootHosts, adminHosts } = getPlatformHostConfig();

    // Platform admin or API root hostnames
    if (adminHosts.has(host)) {
      return { kind: 'platform-admin', host };
    }

    // Exact match on platform root / frontend hostnames
    if (rootHosts.has(host)) {
      return { kind: 'root', host };
    }

    // Check if host is a subdomain of any configured platform base domain
    for (const baseDomain of baseDomains) {
      const baseSuffix = `.${baseDomain}`;
      if (host.endsWith(baseSuffix)) {
        const sub = host.slice(0, -baseSuffix.length).toLowerCase().trim();

        // Check for nested subdomains (e.g. foo.bar.upfilly.com -> take rightmost segment before baseDomain)
        const parts = sub.split('.');
        const candidateSub = parts[parts.length - 1];

        if (RESERVED_SUBDOMAINS.has(candidateSub)) {
          return { kind: 'platform-admin', host, subdomain: candidateSub };
        }

        return {
          kind: 'tenant',
          subdomain: candidateSub,
          host
        };
      }
    }

    // If host doesn't match any platform host or base domain, it is a custom white-label domain
    return {
      kind: 'custom_domain',
      customDomain: host,
      host
    };
  },

  /**
   * Helper to check if a subdomain is reserved
   */
  isReservedSubdomain: function (subdomain) {
    if (!subdomain) return true;
    return RESERVED_SUBDOMAINS.has(String(subdomain).toLowerCase().trim());
  },

  /**
   * Return the active primary platform base domain (e.g. from FRONT_WEB_URL or APP_BASE_DOMAIN)
   */
  getPrimaryBaseDomain: function () {
    return getPlatformHostConfig().primaryBase;
  },

  /**
   * Construct full tenant portal URL
   */
  buildPortalUrl: function (tenant, path = '') {
    const { primaryBase } = getPlatformHostConfig();
    if (!tenant) return `https://${primaryBase}`;
    const cleanPath = path.startsWith('/') ? path : `/${path}`;

    if (tenant.custom_domain && tenant.cname_status === 'verified') {
      return `https://${tenant.custom_domain}${cleanPath}`;
    }
    return `https://${tenant.subdomain}.${primaryBase}${cleanPath}`;
  }
};

