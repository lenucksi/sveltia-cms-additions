/**
 * @import { Platform, TenantContext } from '../types.js';
 * @import { createTaskRunner } from '../core/tasks.js';
 */

/**
 * Create the platform services that serve a tenant the same way: the tenant, with its database
 * migrated, and the tasks run once or in the background. A platform that serves several tenants
 * picks the one in `env`, or serves its single tenant and ignores it.
 * @param {object} args Arguments.
 * @param {(env?: any) => Promise<void>} args.ensureSchema Function that migrates the tenant’s
 * database before its first use.
 * @param {(env?: any) => TenantContext} args.getTenant Function that gets the tenant’s database, as
 * the core and Better Auth take it.
 * @param {ReturnType<typeof createTaskRunner>} args.tasks Task runner.
 * @returns {Pick<Platform, 'resolveTenant' | 'runOnce' | 'runInBackground'>} Services.
 */
export const createPlatformBase = ({ ensureSchema, getTenant, tasks }) => ({
  /**
   * Get the tenant, with its database migrated.
   * @param {any} [env] Platform bindings.
   * @returns {Promise<TenantContext>} Tenant.
   */
  resolveTenant: async (env) => {
    await ensureSchema(env);

    return getTenant(env);
  },
  /**
   * Run a task, sharing it with the calls for the same key made while it runs.
   * @template T
   * @param {Record<string, any>} _env Bindings.
   * @param {string} key Key.
   * @param {() => Promise<T>} task Task.
   * @returns {Promise<T>} Result.
   */
  runOnce: (_env, key, task) => tasks.runOnce(key, task),
  /**
   * Run a task without making the response wait for it.
   * @param {Record<string, any>} _env Bindings.
   * @param {() => Promise<void>} task Task.
   */
  runInBackground: (_env, task) => {
    tasks.runInBackground(task);
  },
});
