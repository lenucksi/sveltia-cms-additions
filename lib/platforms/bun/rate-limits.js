/**
 * Fixed-window rate limits kept in a file-backed `node:sqlite` database. A check and its increment
 * are one statement, so they’re atomic.
 * @import { RateLimiter, RateLimitResult } from '../../types.js';
 */

/**
 * Rate limit counters kept across every tenant: the admin secret is the same for all of them, so
 * counting attempts per tenant would let an attacker multiply their guesses by the number of
 * tenants.
 */
export const GLOBAL_RATE_LIMIT_PREFIX = 'admin_secret:';

/**
 * Requests for a tenant that doesn’t exist allowed per client, so tenant IDs, which may be the
 * names of an agency’s clients, can’t be tried out quickly.
 */
export const UNKNOWN_TENANT_LIMIT = { limit: 30, windowSeconds: 600 };

/** @type {WeakSet<object>} */
const ready = new WeakSet();

/**
 * Create the table of the counters, if needed.
 * @param {import('node:sqlite').DatabaseSync} database Database.
 */
const ensureTable = (database) => {
  if (ready.has(database)) {
    return;
  }

  database.exec(
    'CREATE TABLE IF NOT EXISTS rate_limit ' +
      '(key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)',
  );
  ready.add(database);
};

/**
 * Count a request against a rate limit.
 * @param {import('node:sqlite').DatabaseSync} database Database.
 * @param {object} args Arguments.
 * @param {string} args.key Counter key.
 * @param {number} args.limit Requests allowed per window.
 * @param {number} args.windowSeconds Window length.
 * @param {number} [args.now] Current time.
 * @returns {RateLimitResult} Result.
 */
export const consumeRateLimit = (database, { key, limit, windowSeconds, now = Date.now() }) => {
  ensureTable(database);
  database.prepare('DELETE FROM rate_limit WHERE reset_at <= ?').run(now);

  // Counted in one statement, which leaves a counter at the limit as it is
  const counted = database
    .prepare(
      'INSERT INTO rate_limit (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT (key) ' +
        'DO UPDATE SET count = count + 1 WHERE count < ? RETURNING count',
    )
    .get(key, now + windowSeconds * 1000, limit);

  if (counted) {
    return { allowed: true, retryAfter: 0 };
  }

  const row = /** @type {{ reset_at: number } | undefined} */ (
    database.prepare('SELECT reset_at FROM rate_limit WHERE key = ?').get(key)
  );

  return {
    allowed: false,
    retryAfter: Math.max(0, Math.ceil((Number(row?.reset_at ?? now) - now) / 1000)),
  };
};

/**
 * Take back a request counted with {@link consumeRateLimit}, e.g. a successful attempt where only
 * failures should count.
 * @param {import('node:sqlite').DatabaseSync} database Database.
 * @param {string} key Counter key.
 */
export const refundRateLimit = (database, key) => {
  ensureTable(database);
  database.prepare('UPDATE rate_limit SET count = count - 1 WHERE key = ? AND count > 0').run(key);
};

/**
 * Create the rate limits of the platform. Keys shared by every tenant are counted in the registry
 * database; the others in the tenant’s own database, found from the request’s environment.
 * @param {object} options Options.
 * @param {import('node:sqlite').DatabaseSync} options.registryDatabase Registry database.
 * @param {(env: any) => import('node:sqlite').DatabaseSync | null} options.getTenantDatabase
 * Function that gets the tenant’s database, or `null` for a request that isn’t for a tenant.
 * @returns {RateLimiter} Rate limits.
 */
export const createRateLimits = ({ registryDatabase, getTenantDatabase }) => {
  /**
   * Get the database a counter lives in.
   * @param {any} env Platform bindings.
   * @param {string} key Counter key.
   * @returns {import('node:sqlite').DatabaseSync} Database.
   */
  const getDatabase = (env, key) =>
    (key.startsWith(GLOBAL_RATE_LIMIT_PREFIX) ? null : getTenantDatabase(env)) ?? registryDatabase;

  return {
    /**
     * Count a request against a rate limit.
     * @param {any} env Platform bindings.
     * @param {string} key Counter key.
     * @param {{ limit: number, windowSeconds: number }} options Options.
     * @returns {Promise<RateLimitResult>} Result.
     */
    consume: async (env, key, options) =>
      consumeRateLimit(getDatabase(env, key), { key, ...options }),
    /**
     * Take back a counted request.
     * @param {any} env Platform bindings.
     * @param {string} key Counter key.
     * @returns {Promise<void>}
     */
    refund: async (env, key) => {
      refundRateLimit(getDatabase(env, key), key);
    },
  };
};
