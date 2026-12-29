import { createTaskRunner } from '../../core/tasks.js';
import { createPlatformBase } from '../platform-base.js';
import { DEFAULT_TENANT } from '../tenants.js';

import { createRateLimits } from './rate-limits.js';

/**
 * Key under which the Bun server puts the tenant a request is for into the app’s environment.
 */
export const TENANT_KEY = Symbol('sveltia-cms-additions:tenant');

/**
 * Request header with which the server tells the platform the URL a tenant is reached at, as the
 * Cloudflare Worker does.
 */
export const BASE_URL_HEADER = 'x-additions-base-url';

/**
 * Get the tenant a request is for from its environment.
 * @param {Record<string, any>} env Platform bindings.
 * @returns {string} Tenant ID.
 */
export const getTenantId = (env) => env?.[TENANT_KEY] ?? DEFAULT_TENANT;

/**
 * Create the platform services that serve tenants on Bun: each request’s tenant database, rate
 * limits, tasks run once or in the background, and the capability interfaces.
 * @param {object} options Options.
 * @param {ReturnType<import('./registry.js').createRegistry>} options.registry Tenant registry.
 * @param {ReturnType<import('./tenant-databases.js').createTenantDatabaseStore>} options.tenantDatabases
 * Tenant databases.
 * @returns {{ platform: import('../../types.js').Platform,
 * tasks: ReturnType<typeof createTaskRunner> }} Platform and task runner.
 */
export const createBunPlatform = ({ registry, tenantDatabases }) => {
  const tasks = createTaskRunner();
  /**
   * Get the database of the request’s tenant, or `null` for a request that isn’t for a tenant.
   * @param {any} env Platform bindings.
   * @returns {import('node:sqlite').DatabaseSync | null} Database.
   */
  const getTenantDatabase = (env) => {
    const tenant = env?.[TENANT_KEY];

    return tenant ? tenantDatabases.get(tenant).database : null;
  };
  const rateLimits = createRateLimits({ registryDatabase: registry.database, getTenantDatabase });

  /** @type {import('../../types.js').Platform} */
  const platform = {
    name: 'bun',
    /**
     * Get the URL the tenant is reached at: its origin, followed by its path if it has one.
     * @param {Request} request Request.
     * @returns {string} URL.
     */
    getBaseURL: (request) => request.headers.get(BASE_URL_HEADER) ?? new URL(request.url).origin,
    ...createPlatformBase({
      /**
       * Migrate the tenant’s database before its first use.
       * @param {any} env Bindings, with the tenant.
       * @returns {Promise<void>}
       */
      ensureSchema: async (env) => {
        await tenantDatabases.ensure(getTenantId(env));
      },
      /**
       * Get the tenant’s database.
       * @param {any} env Bindings, with the tenant.
       * @returns {import('../../types.js').TenantContext} Tenant.
       */
      getTenant: (env) => tenantDatabases.getContext(getTenantId(env)),
      tasks,
    }),
    rateLimits,
    scheduler: {
      /**
       * Ask for the background jobs to run by a time.
       * @returns {Promise<void>}
       */
      wakeAt: async () => {
        // TODO(TASK-175.2): persist wake-up times and run due jobs on a timer.
      },
    },
    // Live updates arrive with TASK-175.3; until then the CMS polls.
    realtime: null,
    // Email needs a sender configuration (Resend or Postmark settings still work through the core).
    mailer: null,
  };

  return { platform, tasks };
};
