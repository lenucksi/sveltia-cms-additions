#!/usr/bin/env bun
import { PACKAGE_VERSION, PRODUCT_NAME } from '../lib/core/constants.js';
import { DEFAULT_PORT } from '../lib/platforms/bun/config.js';
import { startBunServer } from '../lib/platforms/bun/index.js';

/**
 * Probe the local health endpoint, for a container or service health check.
 * @returns {Promise<boolean>} Whether the service answered healthily.
 */
const checkHealth = async () => {
  const port = process.env.PORT?.trim() || String(DEFAULT_PORT);

  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(5000),
    });

    await response.body?.cancel();

    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Run the CLI, either as a health probe or as the server.
 */
const run = async () => {
  if (process.argv.includes('--health')) {
    process.exitCode = (await checkHealth()) ? 0 : 1;

    return;
  }

  const server = await startBunServer();

  // eslint-disable-next-line no-console
  console.log(
    `${PRODUCT_NAME} ${PACKAGE_VERSION} listening on ${server.url ?? server.config.port}`,
  );
};

run().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(
    `Failed to start ${PRODUCT_NAME}: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
