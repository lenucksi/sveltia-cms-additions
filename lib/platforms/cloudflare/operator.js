import { createOperatorApp as createSharedOperatorApp } from '../operator.js';

import { createRateLimits } from './rate-limits.js';
import { getRegistry, getTenant } from './tenants.js';

/**
 * Create the operator API for Cloudflare, with the registry and rate limits of the Worker.
 * @returns {import('hono').Hono<import('../../types.js').AppEnv>} App.
 */
export const createOperatorApp = () =>
  createSharedOperatorApp({ rateLimits: createRateLimits(), getRegistry, getTenant });
