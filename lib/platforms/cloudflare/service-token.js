import { timingSafeEqualStrings } from '../../core/crypto/compare.js';
import { toBase64Url, toUtf8 } from '../../core/crypto/encoding.js';

/**
 * Proof that a call to the Durable Object comes from the service itself. Cloudflare lets any other
 * Worker or Pages project in the same account bind to the class with `script_name`, and call its
 * public methods, so being reachable isn’t enough to be trusted. The proof is derived from
 * `ADMIN_SECRET`, which another Worker doesn’t have.
 */

/**
 * Header with the service token, set by the Worker on the requests it forwards to the Durable
 * Object, which removes it. Cloudflare redacts headers with `token` in their name in its logs.
 */
export const SERVICE_TOKEN_HEADER = 'x-additions-service-token';

/**
 * What the token is for. It keeps the token apart from anything else derived from the secret.
 */
const PURPOSE = 'sveltia-cms-additions:service-token:v1';

/**
 * The token derived last, as every call in an isolate uses the same secret.
 * @type {{ secret: string, token: Promise<string> } | undefined}
 */
let cache;

/**
 * Derive the service token from the admin secret.
 * @param {string} secret Admin secret.
 * @returns {Promise<string>} Token.
 */
const deriveToken = async (secret) => {
  const key = await crypto.subtle.importKey(
    'raw',
    toUtf8(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  return toBase64Url(await crypto.subtle.sign('HMAC', key, toUtf8(PURPOSE)));
};

/**
 * Get the token the Worker proves itself to the Durable Object with.
 * @param {Record<string, any>} env Bindings.
 * @returns {Promise<string>} Token.
 * @throws {Error} If `ADMIN_SECRET` isn’t set, as anyone could derive a token from nothing.
 */
export const getServiceToken = async ({ ADMIN_SECRET: secret }) => {
  if (!secret) {
    throw new Error('ADMIN_SECRET is not set.');
  }

  if (cache?.secret !== secret) {
    cache = { secret, token: deriveToken(secret) };
  }

  return cache.token;
};

/**
 * Check a token given by a caller of the Durable Object.
 * @param {Record<string, any>} env Bindings.
 * @param {unknown} token Token given, if any.
 * @returns {Promise<boolean>} Whether the caller is the service. Never without `ADMIN_SECRET`.
 */
export const isServiceToken = async (env, token) =>
  !!env.ADMIN_SECRET &&
  typeof token === 'string' &&
  timingSafeEqualStrings(token, await getServiceToken(env));
