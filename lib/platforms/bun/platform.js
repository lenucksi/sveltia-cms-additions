import { createTaskRunner } from '../../core/tasks.js';
import { forgejo, gitea } from '../../git/gitea/index.js';
import { github } from '../../git/github/index.js';
import { gitlab } from '../../git/gitlab/index.js';
import { createPlatformBase } from '../platform-base.js';

import { createRateLimits } from './rate-limits.js';
import { createBunScheduler } from './scheduler.js';
import { getTenantId, TENANT_KEY } from './tenant-env.js';

export { getTenantId, TENANT_KEY };

/**
 * Git providers the Bun platform supports, the default first.
 */
export const GIT_PROVIDERS = [github, gitea, forgejo, gitlab];

/**
 * Request header with which the server tells the platform the URL a tenant is reached at, as the
 * Cloudflare Worker does.
 */
export const BASE_URL_HEADER = 'x-additions-base-url';

/**
 * Create the platform services that serve tenants on Bun: each request’s tenant database, rate
 * limits, tasks run once or in the background, the scheduled jobs and the capability interfaces.
 * @param {object} options Options.
 * @param {ReturnType<import('./registry.js').createRegistry>} options.registry Tenant registry.
 * @param {ReturnType<import('./tenant-databases.js').createTenantDatabaseStore>} options.tenantDatabases
 * Tenant databases.
 * @param {Record<string, any>} [options.env] Base application bindings, including `ADMIN_SECRET`.
 * @param {import('../../core/git-provider.js').GitProvider[]} [options.gitProviders] Git providers.
 * @param {{ dispatch: (tenant: string, context?: any) => Promise<boolean | null> } | null}
 * [options.rebuildDispatcher] Scheduled rebuild dispatcher, if any.
 * @param {object} [options.schedulerOptions] Options of the scheduler.
 * @returns {{ platform: import('../../types.js').Platform,
 * tasks: ReturnType<typeof createTaskRunner>,
 * scheduler: ReturnType<typeof createBunScheduler> }} Platform, task runner and scheduler.
 */
export const createBunPlatform = ({
  registry,
  tenantDatabases,
  env = {},
  gitProviders = GIT_PROVIDERS,
  rebuildDispatcher = null,
  schedulerOptions = {},
}) => {
  const tasks = createTaskRunner();
  /**
   * Get the database of the request’s tenant, or `null` for a request that isn’t for a tenant.
   * @param {any} requestEnv Platform bindings.
   * @returns {import('node:sqlite').DatabaseSync | null} Database.
   */
  const getTenantDatabase = (requestEnv) => {
    const tenant = requestEnv?.[TENANT_KEY];

    return tenant ? tenantDatabases.get(tenant).database : null;
  };
  const rateLimits = createRateLimits({ registryDatabase: registry.database, getTenantDatabase });
  /**
   * Dispatch a scheduled rebuild with the configured dispatcher, if any.
   * @param {any} requestEnv Bindings, with the tenant.
   * @param {{ db: any, adminSecret: string | undefined }} context Job context.
   * @returns {Promise<boolean | null>} Result.
   */
  const dispatchRebuild = rebuildDispatcher
    ? (requestEnv, context) => rebuildDispatcher.dispatch(getTenantId(requestEnv), context)
    : undefined;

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
       * @param {any} requestEnv Bindings, with the tenant.
       * @returns {Promise<void>}
       */
      ensureSchema: async (requestEnv) => {
        await tenantDatabases.ensure(getTenantId(requestEnv));
      },
      /**
       * Get the tenant’s database.
       * @param {any} requestEnv Bindings, with the tenant.
       * @returns {import('../../types.js').TenantContext} Tenant.
       */
      getTenant: (requestEnv) => tenantDatabases.getContext(getTenantId(requestEnv)),
      tasks,
    }),
    rateLimits,
    scheduler: {
      /**
       * Ask for the background jobs to run by a time.
       * @returns {Promise<void>}
       */
      wakeAt: async () => {},
    },
    // Live updates arrive with TASK-175.3; until then the CMS polls.
    realtime: null,
    // Email needs a sender configuration (Resend or Postmark settings still work through the core).
    mailer: null,
    ...(dispatchRebuild ? { dispatchRebuild } : {}),
  };

  const scheduler = createBunScheduler({
    platform,
    registry,
    tenantDatabases,
    env,
    gitProviders,
    ...schedulerOptions,
  });

  platform.scheduler = {
    /**
     * Ask for the background jobs to run by a time.
     * @param {any} requestEnv Bindings, with the tenant.
     * @param {number} at Time.
     * @returns {Promise<void>}
     */
    wakeAt: (requestEnv, at) => scheduler.wakeAt(requestEnv, at),
  };

  return { platform, tasks, scheduler };
};
