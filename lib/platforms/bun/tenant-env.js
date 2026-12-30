import { DEFAULT_TENANT } from '../tenants.js';

/**
 * Key under which the Bun server puts the tenant a request is for into the app’s environment.
 */
export const TENANT_KEY = Symbol('sveltia-cms-additions:tenant');

/**
 * Key under which the Bun server puts the original request and Bun server into the app’s
 * environment, for WebSocket upgrades.
 */
export const REQUEST_CONTEXT_KEY = Symbol('sveltia-cms-additions:request-context');

/**
 * Get the tenant a request is for from its environment.
 * @param {Record<string, any>} env Platform bindings.
 * @returns {string} Tenant ID.
 */
export const getTenantId = (env) => env?.[TENANT_KEY] ?? DEFAULT_TENANT;
