import { resolve } from 'node:path';

/**
 * Default port, the same the Cloudflare template’s development server uses.
 */
export const DEFAULT_PORT = 8787;

/**
 * Default directory for the registry and tenant databases, relative to the working directory.
 */
export const DEFAULT_DATA_DIR = 'data';

/**
 * Configuration of the Bun server, read from the environment.
 * @typedef {object} BunConfig
 * @property {number} port Port to listen on.
 * @property {string} dataDir Absolute path of the directory holding the SQLite files.
 * @property {string} adminSecret `ADMIN_SECRET`, which unlocks the setup wizard and wraps data keys.
 */

/**
 * Read the server configuration from the environment. There are no defaults for secrets.
 * @param {Record<string, string | undefined>} [env] Environment, `process.env` by default.
 * @returns {BunConfig} Configuration.
 * @throws {Error} If a value is missing or malformed.
 */
export const loadConfig = (env = process.env) => {
  const portText = env.PORT === undefined ? '' : String(env.PORT).trim();
  const port = portText === '' ? DEFAULT_PORT : Number(portText);

  if (portText !== '' && !/^\d+$/.test(portText)) {
    throw new Error(`PORT must be an integer from 0 to 65535, got “${env.PORT}”.`);
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer from 0 to 65535, got “${env.PORT}”.`);
  }

  if (env.DATA_DIR !== undefined && typeof env.DATA_DIR !== 'string') {
    throw new Error('DATA_DIR must be a path.');
  }

  const dataDir = resolve(env.DATA_DIR || DEFAULT_DATA_DIR);
  const adminSecret = env.ADMIN_SECRET;

  if (typeof adminSecret !== 'string' || adminSecret === '') {
    throw new Error('ADMIN_SECRET must be set.');
  }

  return { port, dataDir, adminSecret };
};
