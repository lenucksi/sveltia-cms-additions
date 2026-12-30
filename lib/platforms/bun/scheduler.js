import { getGitProvider } from '../../core/git-provider.js';
import { runDueJobs } from '../../core/jobs.js';
import { DEFAULT_TENANT } from '../tenants.js';

import { getTenantId, TENANT_KEY } from './tenant-env.js';

/**
 * Largest delay `setTimeout` accepts without overflowing. A job due further ahead is checked again
 * after this long, which is harmless as the jobs are idempotent.
 */
export const MAX_TIMER_DELAY = 2 ** 31 - 1;

/**
 * How long to wait before trying a tenant’s jobs again after an unexpected failure.
 */
export const ERROR_RETRY_DELAY = 60 * 1000;

/**
 * Get a short, safe description of an error for a log.
 * @param {unknown} error Error.
 * @returns {string} Description.
 */
const describeError = (error) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500);

/**
 * The scheduler of the Bun platform: one timer loop runs `runDueJobs` for each tenant when its
 * jobs are due. Wake-ups are kept in memory and merged with the next due time that a run reports,
 * so a wake-up requested while jobs run isn’t lost. On startup, every tenant’s jobs are run once to
 * pick up what was scheduled before a restart; the jobs themselves are idempotent.
 * @param {object} options Options.
 * @param {import('../../types.js').Platform} options.platform Platform services.
 * @param {ReturnType<import('./registry.js').createRegistry>} options.registry Tenant registry.
 * @param {ReturnType<import('./tenant-databases.js').createTenantDatabaseStore>} options.tenantDatabases
 * Tenant databases.
 * @param {Record<string, any>} options.env Base application bindings, including `ADMIN_SECRET`.
 * @param {import('../../core/git-provider.js').GitProvider[]} options.gitProviders Git providers.
 * @param {Pick<Console, 'error'>} [options.logger] Logger, the console by default.
 * @param {() => number} [options.now] Clock, `Date.now` by default.
 * @param {(callback: () => void, delay: number) => any} [options.setTimer] Timer function.
 * @param {(handle: any) => void} [options.clearTimer] Timer cancel function.
 * @param {number} [options.errorRetryDelay] Wait after an unexpected failure.
 * @param {(tenant: string) => string[]} [options.getLiveConnections] Function that lists a tenant’s
 * open live connections, for the lock jobs.
 * @returns {{ wakeAt: (env: any, at: number) => Promise<void>, start: () => Promise<void>,
 * stop: () => Promise<void>, waitForIdle: () => Promise<void>, getNextDueAt: () => number | null,
 * isStarted: () => boolean }} Scheduler.
 */
export const createBunScheduler = ({
  platform,
  registry,
  tenantDatabases,
  env,
  gitProviders,
  logger = console,
  now = () => Date.now(),
  setTimer = (callback, delay) => setTimeout(callback, delay),
  clearTimer = (handle) => clearTimeout(handle),
  errorRetryDelay = ERROR_RETRY_DELAY,
  getLiveConnections,
}) => {
  /** @type {Map<string, number>} */
  const dueAt = new Map();
  /** @type {any} */
  let timer = null;
  /** @type {number | null} */
  let timerAt = null;
  let started = false;
  let stopped = false;
  /** @type {Promise<void> | null} */
  let cycle = null;
  let cycleAgain = false;
  let forceAll = false;

  /**
   * Get the earliest due time of any tenant.
   * @returns {number | null} Time.
   */
  const getNextDueAt = () => {
    /** @type {number | null} */
    let next = null;

    dueAt.forEach((at) => {
      if (Number.isFinite(at) && (next === null || at < next)) {
        next = at;
      }
    });

    return next;
  };

  /**
   * Cancel the current timer, if any.
   */
  const clearTimerHandle = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
      timerAt = null;
    }
  };

  /**
   * Run due jobs; replaced with the real runner once it is defined below.
   * @type {(runAll: boolean) => Promise<void>}
   */
  let runCycle = () => Promise.resolve();

  /**
   * Make sure a timer fires for the earliest due time.
   */
  const schedule = () => {
    if (!started || stopped) {
      return;
    }

    const next = getNextDueAt();

    if (next === null) {
      clearTimerHandle();
      return;
    }

    // An earlier timer already covers a later or equal due time
    if (timer !== null && timerAt !== null && timerAt <= next) {
      return;
    }

    clearTimerHandle();

    const delay = Math.min(Math.max(next - now(), 0), MAX_TIMER_DELAY);

    timerAt = next;
    timer = setTimer(() => {
      timer = null;
      timerAt = null;
      runCycle(false).catch((error) => {
        logger.error(`Background jobs failed: ${describeError(error)}`);
      });
    }, delay);
  };

  /**
   * Record a wake-up for a tenant, keeping an earlier one.
   * @param {string} tenant Tenant ID.
   * @param {number} at Time.
   */
  const setDue = (tenant, at) => {
    const current = dueAt.get(tenant);

    if (current === undefined || at < current) {
      dueAt.set(tenant, at);
    }
  };

  /**
   * Run the jobs of one tenant.
   * @param {string} tenant Tenant ID.
   * @returns {Promise<number | null>} When the next job is due, if any.
   */
  const runTenant = async (tenant) => {
    const entry = await tenantDatabases.ensure(tenant);
    const gitProvider = await getGitProvider(entry.db, gitProviders);
    const tenantEnv = { ...env, [TENANT_KEY]: tenant };
    const { realtime } = platform;

    return runDueJobs({
      db: entry.db,
      adminSecret: env.ADMIN_SECRET,
      gitProvider,
      platform,
      env: tenantEnv,
      ...(realtime
        ? {
            liveConnections: getLiveConnections?.(tenant) ?? [],
            /**
             * Broadcast a message to a tenant’s open tabs.
             * @param {Record<string, any>} message Message.
             * @returns {Promise<void>}
             */
            broadcast: (message) => realtime.broadcast(tenantEnv, message),
          }
        : {}),
    });
  };

  /**
   * Check whether a tenant still exists.
   * @param {string} tenant Tenant ID.
   * @returns {boolean} Result.
   */
  const tenantExists = (tenant) => tenant === DEFAULT_TENANT || registry.listsTenant(tenant);

  /**
   * Get the tenants to run in a cycle.
   * @param {boolean} all Whether to run every known tenant, e.g. at startup.
   * @param {number} nowMs Current time.
   * @returns {string[]} Tenants.
   */
  const getTenantsForCycle = (all, nowMs) => {
    if (all) {
      return [
        ...new Set([
          DEFAULT_TENANT,
          ...registry.listTenants().map(({ id }) => id),
          ...dueAt.keys(),
        ]),
      ].filter(tenantExists);
    }

    return [...dueAt.entries()]
      .filter(([tenant, at]) => at <= nowMs && tenantExists(tenant))
      .map(([tenant]) => tenant);
  };

  /**
   * Run the due jobs of each tenant, then schedule the next run.
   * @param {boolean} runAll Whether to run every known tenant.
   * @returns {Promise<void>}
   */
  runCycle = (runAll) => {
    if (stopped) {
      return Promise.resolve();
    }

    if (cycle) {
      cycleAgain = true;
      forceAll = forceAll || runAll;

      return cycle;
    }

    /**
     * Run one cycle of due jobs.
     * @returns {Promise<void>} Promise.
     */
    const execute = async () => {
      let all = runAll;

      try {
        do {
          cycleAgain = false;

          const runAllNow = all || forceAll;

          all = false;
          forceAll = false;

          // eslint-disable-next-line no-restricted-syntax
          for (const tenant of getTenantsForCycle(runAllNow, now())) {
            if (stopped) {
              break;
            }

            if (!tenantExists(tenant)) {
              dueAt.delete(tenant);
              // eslint-disable-next-line no-continue
              continue;
            }

            const runStartedAt = now();
            const requestedBefore = dueAt.get(tenant);

            if (requestedBefore !== undefined) {
              dueAt.delete(tenant);
            }

            // A wake-up that triggered this run is consumed by it; a future one stays
            const pendingBefore =
              requestedBefore !== undefined && requestedBefore > runStartedAt
                ? requestedBefore
                : null;
            /** @type {number | null} */
            let next = null;

            try {
              // eslint-disable-next-line no-await-in-loop
              next = await runTenant(tenant);
            } catch (error) {
              logger.error(
                `Background jobs failed for tenant “${tenant}”: ${describeError(error)}`,
              );
              next = now() + errorRetryDelay;
            }

            const requestedAfter = dueAt.get(tenant);
            const times = [pendingBefore, next, requestedAfter].filter(
              (value) => typeof value === 'number' && Number.isFinite(value),
            );

            if (times.length) {
              dueAt.set(tenant, Math.min(...times));
            } else {
              dueAt.delete(tenant);
            }
          }
        } while (cycleAgain && !stopped);
      } finally {
        cycle = null;

        if (!stopped) {
          schedule();
        }
      }
    };

    cycle = execute();

    return cycle;
  };

  return {
    /**
     * Ask for a tenant’s jobs to run by a time.
     * @param {any} wakeEnv Bindings, with the tenant.
     * @param {number} at Time.
     * @returns {Promise<void>}
     */
    wakeAt: async (wakeEnv, at) => {
      if (typeof at !== 'number' || !Number.isFinite(at)) {
        return;
      }

      const tenant = getTenantId(wakeEnv);

      setDue(tenant, at);

      if (!started || stopped) {
        return;
      }

      if (cycle && at <= now()) {
        cycleAgain = true;
      }

      schedule();
    },
    /**
     * Start the scheduler, running the pending jobs of every tenant once.
     * @returns {Promise<void>}
     */
    start: async () => {
      if (started || stopped) {
        return;
      }

      started = true;
      await runCycle(true);
    },
    /**
     * Stop the scheduler and wait for a running cycle to finish.
     * @returns {Promise<void>}
     */
    stop: async () => {
      stopped = true;
      clearTimerHandle();

      if (cycle) {
        await cycle.catch(() => undefined);
      }
    },
    /**
     * Wait for the current cycle, if any, to finish.
     * @returns {Promise<void>}
     */
    waitForIdle: async () => {
      if (cycle) {
        await cycle;
      }
    },
    getNextDueAt,
    /**
     * Check whether the scheduler has been started.
     * @returns {boolean} Result.
     */
    isStarted: () => started,
  };
};
