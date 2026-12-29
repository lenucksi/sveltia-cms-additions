import { sendGitHubRequest } from '../../git/github/api.js';
import { encodeSegments } from '../../git/shared/http.js';

/**
 * GitHub Actions rebuild dispatch for sites built on GitHub, e.g. Hugo entries dated in the future
 * or expiring later. The token and the per-tenant targets come from the environment, so no secret
 * is stored in a tenant’s database or written to a log.
 */

/**
 * Environment variable holding a server-side GitHub token with `actions: write` on the configured
 * repositories.
 */
export const GITHUB_REBUILD_TOKEN_ENV = 'GITHUB_REBUILD_TOKEN';

/**
 * Environment variable holding a JSON object keyed by tenant ID, each value with `repository`,
 * and optionally `workflow` (default `deploy.yml`) and `ref` (default `main`).
 */
export const GITHUB_REBUILD_TARGETS_ENV = 'GITHUB_REBUILD_TARGETS';

/**
 * Default workflow file of a site’s deploy workflow.
 */
export const DEFAULT_REBUILD_WORKFLOW = 'deploy.yml';

/**
 * Default ref the deploy workflow is dispatched on.
 */
export const DEFAULT_REBUILD_REF = 'main';

/**
 * A tenant’s rebuild target.
 * @typedef {object} RebuildTarget
 * @property {string} repository Repository, as `owner/name`.
 * @property {string} workflow Workflow file name, e.g. `deploy.yml`.
 * @property {string} ref Branch or tag to dispatch the workflow on.
 */

const REPOSITORY_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_REGEX = /^[A-Za-z0-9_.-]+$/;
// Disallow whitespace and control characters in repository/workflow/ref values
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE_REGEX = /[\s\u0000-\u001f\u007f]/;

/**
 * Parse and validate the per-tenant rebuild targets.
 * @param {Record<string, string | undefined>} env Environment.
 * @returns {Map<string, RebuildTarget>} Targets by tenant ID.
 * @throws {Error} If the configuration is malformed.
 */
export const parseRebuildTargets = (env = process.env) => {
  const raw = env[GITHUB_REBUILD_TARGETS_ENV];

  if (raw === undefined || String(raw).trim() === '') {
    return new Map();
  }

  /** @type {unknown} */
  let parsed;

  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new Error(`${GITHUB_REBUILD_TARGETS_ENV} must be valid JSON.`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${GITHUB_REBUILD_TARGETS_ENV} must be a JSON object keyed by tenant ID.`);
  }

  const targets = new Map();

  Object.entries(parsed).forEach(([tenant, value]) => {
    if (!tenant.trim()) {
      throw new Error(`${GITHUB_REBUILD_TARGETS_ENV} has an empty tenant ID.`);
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`The rebuild target for tenant “${tenant}” must be an object.`);
    }

    const {
      repository,
      workflow = DEFAULT_REBUILD_WORKFLOW,
      ref = DEFAULT_REBUILD_REF,
    } = /** @type {Record<string, unknown>} */ (value);

    if (
      typeof repository !== 'string' ||
      !REPOSITORY_REGEX.test(repository) ||
      repository.split('/').some((part) => part === '.' || part === '..')
    ) {
      throw new Error(
        `The rebuild target for tenant “${tenant}” needs a repository as owner/name.`,
      );
    }

    if (
      typeof workflow !== 'string' ||
      !WORKFLOW_REGEX.test(workflow) ||
      workflow === '.' ||
      workflow === '..'
    ) {
      throw new Error(`The rebuild target for tenant “${tenant}” has an invalid workflow.`);
    }

    if (typeof ref !== 'string' || !ref || ref.length > 255 || CONTROL_OR_SPACE_REGEX.test(ref)) {
      throw new Error(`The rebuild target for tenant “${tenant}” has an invalid ref.`);
    }

    targets.set(tenant, { repository, workflow, ref });
  });

  return targets;
};

/**
 * Hide a secret in an error message before logging it.
 * @param {string} message Message.
 * @param {string} token Secret to hide.
 * @returns {string} Message without the secret, shortened.
 */
const redact = (message, token) =>
  (token ? message.split(token).join('[redacted]') : message).slice(0, 500);

/**
 * Create the GitHub Actions rebuild dispatcher.
 * @param {object} [options] Options.
 * @param {Record<string, string | undefined>} [options.env] Environment, `process.env` by default.
 * @param {Pick<Console, 'warn'>} [options.logger] Logger, the console by default.
 * @returns {{ dispatch: (tenant: string, context?: any) => Promise<boolean | null> }} Dispatcher,
 * whose `dispatch` resolves `true` once dispatched, `false` if GitHub refused or couldn’t be
 * reached, and `null` if no target or token is configured.
 */
export const createGithubRebuildDispatcher = ({ env = process.env, logger = console } = {}) => {
  /** @type {Map<string, RebuildTarget>} */
  let targets = new Map();
  /** @type {string | null} */
  let configError = null;

  try {
    targets = parseRebuildTargets(env);
  } catch (error) {
    configError =
      error instanceof Error ? error.message : `${GITHUB_REBUILD_TARGETS_ENV} is invalid.`;
  }

  const token =
    typeof env[GITHUB_REBUILD_TOKEN_ENV] === 'string' ? env[GITHUB_REBUILD_TOKEN_ENV].trim() : '';

  return {
    /**
     * Dispatch the configured workflow for a tenant.
     * @param {string} tenant Tenant ID.
     * @returns {Promise<boolean | null>} Result.
     */
    dispatch: async (tenant) => {
      if (configError) {
        logger.warn(
          `Scheduled rebuild dispatch for tenant “${tenant}” is disabled: ${configError}`,
        );

        return null;
      }

      const target = targets.get(tenant);

      if (!target || !token) {
        const reasons = [
          ...(!target ? [`no target is configured in ${GITHUB_REBUILD_TARGETS_ENV}`] : []),
          ...(!token ? [`${GITHUB_REBUILD_TOKEN_ENV} is not set`] : []),
        ];

        logger.warn(
          `Scheduled rebuild dispatch for tenant “${tenant}” is disabled: ${reasons.join(' and ')}.`,
        );

        return null;
      }

      const path =
        `/repos/${encodeSegments(target.repository)}/actions/workflows/` +
        `${encodeURIComponent(target.workflow)}/dispatches`;

      try {
        const response = await sendGitHubRequest(path, {
          method: 'POST',
          auth: `Bearer ${token}`,
          body: { ref: target.ref },
        });

        await response.body?.cancel();

        if (!response.ok) {
          logger.warn(
            `Rebuild workflow dispatch failed for tenant “${tenant}” ` +
              `(${target.repository}, ${target.workflow}@${target.ref}): GitHub answered ` +
              `${response.status}.`,
          );

          return false;
        }

        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        logger.warn(
          `Rebuild workflow dispatch failed for tenant “${tenant}” ` +
            `(${target.repository}, ${target.workflow}@${target.ref}): ${redact(message, token)}`,
        );

        return false;
      }
    },
  };
};
