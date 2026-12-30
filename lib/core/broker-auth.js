import { sendGitHubRequest } from '../git/github/api.js';

import { ROLES } from './auth/options.js';
import { HttpError } from './http/errors.js';

/**
 * Configuration and GitHub verification for the broker-to-Additions sign-in: the CMS already has a
 * GitHub OAuth user token from the broker, which this service verifies without storing the token.
 */

/**
 * Environment variable that enables broker authentication when set to `true`.
 */
export const BROKER_AUTH_ENABLED_ENV = 'BROKER_AUTH_ENABLED';

/**
 * Environment variable with a JSON map of GitHub numeric IDs or logins to roles.
 */
export const BROKER_AUTH_USERS_ENV = 'BROKER_AUTH_USERS';

/**
 * Environment variable with the role for GitHub accounts not listed in
 * {@link BROKER_AUTH_USERS_ENV}.
 */
export const BROKER_AUTH_DEFAULT_ROLE_ENV = 'BROKER_AUTH_DEFAULT_ROLE';

/**
 * Environment variable that makes the first broker-created user an admin when no active admin
 * exists.
 */
export const BROKER_AUTH_BOOTSTRAP_ADMIN_ENV = 'BROKER_AUTH_BOOTSTRAP_ADMIN';

/**
 * Environment variables that make up the broker authentication configuration.
 */
export const BROKER_AUTH_ENV_KEYS = Object.freeze([
  BROKER_AUTH_ENABLED_ENV,
  BROKER_AUTH_USERS_ENV,
  BROKER_AUTH_DEFAULT_ROLE_ENV,
  BROKER_AUTH_BOOTSTRAP_ADMIN_ENV,
]);

/**
 * A verified GitHub user.
 * @typedef {object} BrokerGitHubUser
 * @property {string} id GitHub’s immutable numeric user ID, as a string.
 * @property {string} login GitHub username.
 * @property {string} name Display name, or the login if GitHub has none.
 */

/**
 * Parsed broker authentication configuration.
 * @typedef {object} BrokerAuthConfig
 * @property {Map<string, 'admin' | 'editor' | 'viewer'>} users Roles by `id:<ID>` or
 * `login:<lower-case login>`.
 * @property {'editor' | 'viewer' | undefined} defaultRole Role for unlisted accounts, if allowed.
 * @property {boolean} bootstrapAdmin Whether the first broker user becomes an admin when no active
 * admin exists.
 */

/**
 * Get the error for a malformed broker configuration.
 * @param {string} message Message.
 * @returns {HttpError} Error.
 */
const getMisconfiguredError = (message) =>
  new HttpError(
    503,
    'broker_auth_misconfigured',
    `Broker authentication is misconfigured: ${message}`,
  );

/**
 * Read the broker authentication configuration from the environment, or `null` when disabled.
 * @param {Record<string, any>} env Bindings.
 * @returns {BrokerAuthConfig | null} Configuration, or `null` when not enabled.
 * @throws {HttpError} If it’s enabled with invalid settings.
 */
export const getBrokerAuthConfig = (env) => {
  if (env?.[BROKER_AUTH_ENABLED_ENV] !== 'true') {
    return null;
  }

  /** @type {Map<string, 'admin' | 'editor' | 'viewer'>} */
  const users = new Map();
  const rawUsers = env[BROKER_AUTH_USERS_ENV];

  if (rawUsers !== undefined && String(rawUsers).trim() !== '') {
    /** @type {unknown} */
    let parsed;

    try {
      parsed = JSON.parse(String(rawUsers));
    } catch {
      throw getMisconfiguredError(`${BROKER_AUTH_USERS_ENV} must be valid JSON.`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw getMisconfiguredError(`${BROKER_AUTH_USERS_ENV} must be a JSON object.`);
    }

    Object.entries(parsed).forEach(([key, value]) => {
      const account = key.trim();

      if (!account) {
        throw getMisconfiguredError(`${BROKER_AUTH_USERS_ENV} has an empty account key.`);
      }

      if (typeof value !== 'string' || !ROLES.includes(/** @type {any} */ (value))) {
        throw getMisconfiguredError(
          `The role for “${account}” must be one of ${ROLES.join(', ')}.`,
        );
      }

      const normalized = /^\d+$/.test(account) ? `id:${account}` : `login:${account.toLowerCase()}`;

      users.set(normalized, /** @type {'admin' | 'editor' | 'viewer'} */ (value));
    });
  }

  /** @type {'editor' | 'viewer' | undefined} */
  let defaultRole;
  const rawDefaultRole = env[BROKER_AUTH_DEFAULT_ROLE_ENV];

  if (rawDefaultRole !== undefined && String(rawDefaultRole).trim() !== '') {
    const role = String(rawDefaultRole).trim().toLowerCase();

    if (role !== 'editor' && role !== 'viewer') {
      throw getMisconfiguredError(
        `${BROKER_AUTH_DEFAULT_ROLE_ENV} must be editor or viewer; use ` +
          `${BROKER_AUTH_USERS_ENV} for admins.`,
      );
    }

    defaultRole = role;
  }

  let bootstrapAdmin = false;
  const rawBootstrap = env[BROKER_AUTH_BOOTSTRAP_ADMIN_ENV];

  if (rawBootstrap !== undefined && String(rawBootstrap).trim() !== '') {
    if (rawBootstrap === 'true') {
      bootstrapAdmin = true;
    } else if (rawBootstrap !== 'false') {
      throw getMisconfiguredError(`${BROKER_AUTH_BOOTSTRAP_ADMIN_ENV} must be true or false.`);
    }
  }

  return { users, defaultRole, bootstrapAdmin };
};

/**
 * Get the configured role for a GitHub account, if it may use the broker sign-in. A numeric ID
 * entry wins over a login entry, so a renamed or lookalike login can’t take an admin’s place.
 * @param {BrokerAuthConfig} config Configuration.
 * @param {BrokerGitHubUser} profile Verified GitHub user.
 * @returns {'admin' | 'editor' | 'viewer' | undefined} Role, or `undefined` when the account isn’t
 * allowed.
 */
export const getBrokerRoleForProfile = (config, profile) =>
  config.users.get(`id:${profile.id}`) ??
  config.users.get(`login:${profile.login.toLowerCase()}`) ??
  config.defaultRole;

/**
 * Verify a GitHub user access token against the GitHub API and get the user it belongs to. The
 * token is only sent to GitHub; failures never include it.
 * @param {string} token GitHub user access token.
 * @returns {Promise<BrokerGitHubUser>} Verified GitHub user.
 * @throws {HttpError} If GitHub rejects the token or can’t be reached.
 */
export const verifyGitHubToken = async (token) => {
  if (typeof token !== 'string' || !token) {
    throw new HttpError(401, 'invalid_github_token', 'The GitHub token is invalid or has expired.');
  }

  let response;

  try {
    response = await sendGitHubRequest('/user', { auth: `Bearer ${token}` });
  } catch {
    throw new HttpError(502, 'github_unavailable', 'GitHub couldn’t verify the token right now.');
  }

  if (response.status === 401) {
    await response.body?.cancel();
    throw new HttpError(401, 'invalid_github_token', 'The GitHub token is invalid or has expired.');
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(502, 'github_unavailable', 'GitHub couldn’t verify the token right now.');
  }

  /** @type {any} */
  let details;

  try {
    details = await response.json();
  } catch {
    throw new HttpError(502, 'github_unavailable', 'GitHub couldn’t verify the token right now.');
  }

  const id = details?.id === undefined ? '' : String(details.id);
  const login = typeof details?.login === 'string' ? details.login.trim() : '';

  if (!/^\d+$/.test(id) || !login) {
    throw new HttpError(502, 'github_unavailable', 'GitHub couldn’t verify the token right now.');
  }

  const name =
    typeof details.name === 'string' && details.name.trim() ? details.name.trim() : login;

  return { id, login, name };
};
