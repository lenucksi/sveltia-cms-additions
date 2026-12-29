import { getServiceToken } from './service-token.js';

/**
 * @import { RateLimitResult } from '../../types.js';
 * @import { Tenant } from './registry.js';
 */

export { DEFAULT_TENANT, resolveTenant, TENANT_ID_REGEX } from '../tenants.js';

/**
 * Tenant of a request, set by the Worker for the Durable Object. The Worker overwrites whatever a
 * client sends, and the Durable Object only trusts it along with the service token (see
 * `service-token.js`), as other Workers in the same Cloudflare account can reach it too.
 */
export const TENANT_HEADER = 'x-additions-tenant';

/**
 * URL the tenant is reached at, set by the Worker like {@link TENANT_HEADER}.
 */
export const BASE_URL_HEADER = 'x-additions-base-url';

/**
 * Get the Durable Object of a tenant, which holds its database, locks and background jobs.
 * @param {Record<string, any>} env Bindings.
 * @param {string} tenant Tenant ID.
 * @returns {DurableObjectStub<import('./durable-object.js').AdditionsDurableObject>} Stub.
 */
export const getTenantObject = (env, tenant) =>
  env.DURABLE_OBJECT.get(env.DURABLE_OBJECT.idFromName(`tenant:${tenant}`));

/**
 * Get the Durable Object that lists the tenants, and counts what has to be counted across all of
 * them, such as attempts at the admin secret every tenant shares.
 * @param {Record<string, any>} env Bindings.
 * @returns {DurableObjectStub<import('./durable-object.js').AdditionsDurableObject>} Stub.
 */
export const getRegistryObject = (env) =>
  env.DURABLE_OBJECT.get(env.DURABLE_OBJECT.idFromName('registry'));

/**
 * Call a method of a Durable Object as the service, giving it the service token.
 * @param {Record<string, any>} env Bindings.
 * @param {DurableObjectStub<any>} stub Durable Object.
 * @param {string} method Method name.
 * @param {...any} args Arguments, after the token.
 * @returns {Promise<any>} Result.
 */
const callAsService = async (env, stub, method, ...args) =>
  stub[method](await getServiceToken(env), ...args);

/**
 * Get the methods of a tenant’s Durable Object, called as the service.
 * @param {Record<string, any>} env Bindings.
 * @param {string} id Tenant ID.
 * @returns {{ hasTenant: () => Promise<boolean>, createTenant: (tenant: Tenant) => Promise<Tenant>,
 * deleteTenant: () => Promise<void> }} Methods.
 */
export const getTenant = (env, id) => {
  const stub = getTenantObject(env, id);

  return {
    /**
     * Check whether the tenant has been created.
     * @returns {Promise<boolean>} Result.
     */
    hasTenant: () => callAsService(env, stub, 'hasTenant'),
    /**
     * Create the tenant, unless it has been created already.
     * @param {Tenant} tenant Tenant.
     * @returns {Promise<Tenant>} The tenant as created, which is another one if it existed already.
     */
    createTenant: (tenant) => callAsService(env, stub, 'createTenant', tenant),
    /**
     * Delete the tenant with all its data.
     * @returns {Promise<void>}
     */
    deleteTenant: () => callAsService(env, stub, 'deleteTenant'),
  };
};

/**
 * Get the methods of the registry, called as the service.
 * @param {Record<string, any>} env Bindings.
 * @returns {{ listTenants: () => Promise<Tenant[]>, listsTenant: (id: string) => Promise<boolean>,
 * addTenant: (tenant: Tenant) => Promise<boolean>, updateTenant: (tenant: Tenant) => Promise<void>,
 * removeTenant: (id: string) => Promise<boolean>, refundRateLimit: (key: string) => Promise<void>,
 * consumeRateLimit: (key: string, limit: number, windowSeconds: number) =>
 * Promise<RateLimitResult> }} Methods.
 */
export const getRegistry = (env) => {
  const stub = getRegistryObject(env);

  return {
    /**
     * List the tenants.
     * @returns {Promise<Tenant[]>} Tenants, by ID.
     */
    listTenants: () => callAsService(env, stub, 'listTenants'),
    /**
     * Check whether a tenant is listed.
     * @param {string} id Tenant ID.
     * @returns {Promise<boolean>} Result.
     */
    listsTenant: (id) => callAsService(env, stub, 'listsTenant', id),
    /**
     * Add a tenant.
     * @param {Tenant} tenant Tenant.
     * @returns {Promise<boolean>} Whether it was added, rather than already there.
     */
    addTenant: (tenant) => callAsService(env, stub, 'addTenant', tenant),
    /**
     * Replace a listed tenant’s details.
     * @param {Tenant} tenant Tenant.
     * @returns {Promise<void>}
     */
    updateTenant: (tenant) => callAsService(env, stub, 'updateTenant', tenant),
    /**
     * Remove a tenant.
     * @param {string} id Tenant ID.
     * @returns {Promise<boolean>} Whether it was there.
     */
    removeTenant: (id) => callAsService(env, stub, 'removeTenant', id),
    /**
     * Take back a request counted against a rate limit shared by every tenant.
     * @param {string} key Counter key.
     * @returns {Promise<void>}
     */
    refundRateLimit: (key) => callAsService(env, stub, 'refundRateLimit', key),
    /**
     * Count a request against a rate limit shared by every tenant.
     * @param {string} key Counter key.
     * @param {number} limit Requests allowed per window.
     * @param {number} windowSeconds Window length.
     * @returns {Promise<RateLimitResult>} Result.
     */
    consumeRateLimit: (key, limit, windowSeconds) =>
      callAsService(env, stub, 'consumeRateLimit', key, limit, windowSeconds),
  };
};
