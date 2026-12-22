/**
 * WhiteLabelShopifyStores.js
 *
 * @description :: Stores tenant-scoped Shopify OAuth connections.
 *                 Access tokens are stored encrypted in `encrypted_access_token` (AES-256-GCM)
 *                 and never returned in API responses or logs.
 */

module.exports = {
  tableName: 'whitelabel_shopify_stores',
  schema: true,
  migrate: 'safe',
  attributes: {
    tenant_id: {
      type: 'string',
      required: true,
    },
    user_id: {
      type: 'string',
      allowNull: true,
    },
    shop_domain: {
      type: 'string',
      required: true,
    },
    shopify_shop_id: {
      type: 'string',
      allowNull: true,
    },
    shop_name: {
      type: 'string',
      allowNull: true,
    },
    shop_email: {
      type: 'string',
      allowNull: true,
    },
    primary_domain: {
      type: 'string',
      allowNull: true,
    },
    currency: {
      type: 'string',
      defaultsTo: 'USD',
    },
    country_code: {
      type: 'string',
      allowNull: true,
    },
    plan_name: {
      type: 'string',
      allowNull: true,
    },
    merchant_id: {
      type: 'string',
      allowNull: true,
    },
    connection_status: {
      type: 'string',
      isIn: ['pending', 'connected', 'disconnected', 'error'],
      defaultsTo: 'pending',
    },
    encrypted_access_token: {
      type: 'string',
      allowNull: true,
    },
    token_key_version: {
      type: 'string',
      defaultsTo: 'v1',
    },
    requested_scopes: {
      type: 'json',
      defaultsTo: [],
    },
    granted_scopes: {
      type: 'json',
      defaultsTo: [],
    },
    connected_at: {
      type: 'ref',
      columnType: 'datetime',
    },
    last_synced_at: {
      type: 'ref',
      columnType: 'datetime',
    },
    disconnected_at: {
      type: 'ref',
      columnType: 'datetime',
    },
    disconnected_by: {
      type: 'string',
      allowNull: true,
    },
    isDeleted: {
      type: 'boolean',
      defaultsTo: false,
    },
  },
};
