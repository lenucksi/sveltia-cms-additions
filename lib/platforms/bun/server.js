import { getClientKey } from '../../core/admin-secret.js';
import { createApp } from '../../core/app.js';
import { BROKER_AUTH_ENV_KEYS } from '../../core/broker-auth.js';
import { PACKAGE_VERSION, PRODUCT_NAME } from '../../core/constants.js';
import { errorResponse } from '../../core/http/errors.js';
import { addSecurityHeaders } from '../../core/http/security-headers.js';
import { createOperatorApp } from '../operator.js';
import { DEFAULT_TENANT, resolveTenant } from '../tenants.js';

import { loadConfig } from './config.js';
import {
  BASE_URL_HEADER,
  createBunPlatform,
  GIT_PROVIDERS,
  REQUEST_CONTEXT_KEY,
  TENANT_KEY,
} from './platform.js';
import { consumeRateLimit, UNKNOWN_TENANT_LIMIT } from './rate-limits.js';
import { createGithubRebuildDispatcher } from './rebuild.js';
import { createRegistry } from './registry.js';
import { createTenantDatabaseStore } from './tenant-databases.js';

/**
 * Check whether an address belongs to a proxy on the same host, whose forwarding headers can be
 * trusted.
 * @param {string | undefined} address Address of the peer.
 * @returns {boolean} Result.
 */
const isLoopback = (address) =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

/**
 * Get the left-most forwarded client address, if a trusted proxy sent one.
 * @param {Request} request Request.
 * @returns {string | undefined} Address.
 */
const getForwardedIP = (request) =>
  request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
  request.headers.get('x-real-ip')?.trim() ||
  undefined;

/**
 * Get the client address for rate limits. Behind a loopback proxy, the forwarding headers name
 * the client; a direct connection uses its socket address, whatever it sends.
 * @param {Request} request Request.
 * @param {{ requestIP?: (request: Request) => { address?: string } | null }} [server] Bun server.
 * @returns {string | undefined} Address.
 */
export const getClientIP = (request, server) => {
  const peer = server?.requestIP?.(request)?.address;

  if (!peer) {
    return getForwardedIP(request) ?? request.headers.get('cf-connecting-ip')?.trim() ?? undefined;
  }

  return isLoopback(peer) ? (getForwardedIP(request) ?? peer) : peer;
};

/**
 * Copy a request for the app or operator API, overwriting the headers only the service may set.
 * @param {Request} request Request.
 * @param {URL} url URL to send it to.
 * @param {object} [options] Options.
 * @param {string} [options.baseURL] URL the tenant is reached at.
 * @param {string} [options.clientIP] Client address.
 * @returns {Request} Copied request.
 */
const copyRequest = (request, url, { baseURL, clientIP } = {}) => {
  const headers = new Headers(request.headers);

  if (baseURL === undefined) {
    headers.delete(BASE_URL_HEADER);
  } else {
    headers.set(BASE_URL_HEADER, baseURL);
  }

  if (clientIP) {
    // The core reads the client address from this header for its rate limits
    headers.set('cf-connecting-ip', clientIP);
  } else {
    headers.delete('cf-connecting-ip');
  }

  /** @type {RequestInit & { duplex?: string }} */
  const init = { method: request.method, headers, signal: request.signal };

  if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
    init.body = request.body;
    // Node’s fetch requires this for a streaming request body
    init.duplex = 'half';
  }

  return new Request(url, init);
};

/**
 * Create the request handler that routes health checks, the operator API and tenant requests to
 * the portable core app.
 * @param {object} options Options.
 * @param {import('../../types.js').Platform} options.platform Platform services.
 * @param {ReturnType<import('./registry.js').createRegistry>} options.registry Tenant registry.
 * @param {ReturnType<import('./tenant-databases.js').createTenantDatabaseStore>} options.tenantDatabases
 * Tenant databases.
 * @param {Record<string, any>} options.env Application bindings, including `ADMIN_SECRET`.
 * @param {import('../../core/git-provider.js').GitProvider[]} options.gitProviders Git providers.
 * @returns {(request: Request, server?: any) => Promise<Response>} Handler.
 */
export const createBunRequestHandler = ({
  platform,
  registry,
  tenantDatabases,
  env,
  gitProviders,
}) => {
  const app = createApp(platform, { gitProviders });

  const registryApi = {
    /**
     * List the tenants.
     * @returns {Promise<import('./registry.js').Tenant[]>} Tenants.
     */
    listTenants: async () => registry.listTenants(),
    /**
     * Check whether a tenant is listed.
     * @param {string} id Tenant ID.
     * @returns {Promise<boolean>} Result.
     */
    listsTenant: async (id) => registry.listsTenant(id),
    /**
     * Add a tenant.
     * @param {import('./registry.js').Tenant} tenant Tenant.
     * @returns {Promise<boolean>} Whether it was added.
     */
    addTenant: async (tenant) => registry.addTenant(tenant),
    /**
     * Replace a tenant’s details.
     * @param {import('./registry.js').Tenant} tenant Tenant.
     * @returns {Promise<void>}
     */
    updateTenant: async (tenant) => {
      registry.updateTenant(tenant);
    },
    /**
     * Remove a tenant.
     * @param {string} id Tenant ID.
     * @returns {Promise<boolean>} Whether it was there.
     */
    removeTenant: async (id) => registry.removeTenant(id),
  };

  /**
   * Get the methods for a tenant’s storage, as the operator API drives them.
   * @param {string} id Tenant ID.
   * @returns {{ hasTenant: () => Promise<boolean>,
   * createTenant: (tenant: import('./registry.js').Tenant) => Promise<import('./registry.js').Tenant>,
   * deleteTenant: () => Promise<void> }} Methods.
   */
  const getTenant = (id) => ({
    /**
     * Check whether the tenant is listed.
     * @returns {Promise<boolean>} Result.
     */
    hasTenant: async () => registry.listsTenant(id),
    /**
     * Create and migrate the tenant database.
     * @param {import('./registry.js').Tenant} tenant Tenant.
     * @returns {Promise<import('./registry.js').Tenant>} Tenant.
     */
    createTenant: async (tenant) => {
      // Create and migrate the database now, so a failure leaves nothing listed
      await tenantDatabases.ensure(id);

      return tenant;
    },
    /**
     * Remove the tenant database.
     */
    deleteTenant: async () => {
      tenantDatabases.remove(id);
    },
  });

  /**
   * Get the registry as the operator API takes it.
   * @returns {typeof registryApi} Registry API.
   */
  const getRegistry = () => registryApi;
  /**
   * Get a tenant’s methods as the operator API takes them.
   * @param {any} _env Bindings.
   * @param {string} id Tenant ID.
   * @returns {ReturnType<typeof getTenant>} Tenant methods.
   */
  const getTenantForOperator = (_env, id) => getTenant(id);
  const operatorApp = createOperatorApp({
    rateLimits: platform.rateLimits,
    getRegistry,
    getTenant: getTenantForOperator,
  });

  return async (request, bunServer) => {
    const url = new URL(request.url);

    // A trusted loopback proxy terminates TLS; keep HTTPS in the URL for links and security checks
    if (
      url.protocol === 'http:' &&
      isLoopback(bunServer?.requestIP?.(request)?.address) &&
      request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https'
    ) {
      url.protocol = 'https:';
    }

    const clientIP = getClientIP(request, bunServer);

    if (url.pathname === '/health' && request.method === 'GET') {
      return addSecurityHeaders(
        request,
        Response.json({ status: 'ok', name: PRODUCT_NAME, version: PACKAGE_VERSION }),
      );
    }

    if (url.pathname === '/v1/tenants' || url.pathname.startsWith('/v1/tenants/')) {
      const operatorRequest = copyRequest(request, url, { clientIP });

      return addSecurityHeaders(request, await operatorApp.fetch(operatorRequest, env));
    }

    const tenantRoute = resolveTenant(url);

    if (!tenantRoute) {
      return addSecurityHeaders(
        request,
        errorResponse(404, 'tenant_not_found', 'There is no such site.'),
      );
    }

    if (tenantRoute.tenant !== DEFAULT_TENANT && !registry.listsTenant(tenantRoute.tenant)) {
      const { allowed, retryAfter } = consumeRateLimit(registry.database, {
        key: `unknown_tenant:${getClientKey(clientIP)}`,
        ...UNKNOWN_TENANT_LIMIT,
      });
      const response = allowed
        ? errorResponse(404, 'tenant_not_found', 'There is no such site.')
        : errorResponse(429, 'too_many_attempts', 'Too many attempts. Try again later.', {
            'Retry-After': String(retryAfter),
          });

      return addSecurityHeaders(request, response);
    }

    const target = new URL(url);

    target.pathname = tenantRoute.path;

    const forwarded = copyRequest(request, target, {
      baseURL: `${url.origin}${tenantRoute.basePath}`,
      clientIP,
    });
    const requestEnv = {
      ...env,
      [TENANT_KEY]: tenantRoute.tenant,
      [REQUEST_CONTEXT_KEY]: { server: bunServer, request },
    };
    const response = await app.fetch(forwarded, requestEnv);

    return addSecurityHeaders(request, response);
  };
};

/**
 * Create the Bun server with its storage, app and request handler, without listening yet.
 * @param {object} [options] Options.
 * @param {Record<string, string | undefined>} [options.env] Environment, `process.env` by default.
 * @param {import('../../core/git-provider.js').GitProvider[]} [options.gitProviders] Git providers.
 * @returns {{ config: import('./config.js').BunConfig,
 * registry: ReturnType<typeof createRegistry>,
 * tenantDatabases: ReturnType<typeof createTenantDatabaseStore>,
 * platform: import('../../types.js').Platform,
 * tasks: ReturnType<import('../../core/tasks.js').createTaskRunner>,
 * scheduler: ReturnType<import('./scheduler.js').createBunScheduler>,
 * realtime: ReturnType<import('./realtime.js').createBunRealtime>,
 * rebuildDispatcher: ReturnType<import('./rebuild.js').createGithubRebuildDispatcher>,
 * fetch: (request: Request, server?: any) => Promise<Response>,
 * start: (overrides?: Record<string, any>) => Promise<any>,
 * stop: () => Promise<void>, url: string | null }} Server.
 */
export const createBunServer = ({ env = process.env, gitProviders = GIT_PROVIDERS } = {}) => {
  const config = loadConfig(env);
  const registry = createRegistry({ dataDir: config.dataDir });
  const tenantDatabases = createTenantDatabaseStore({ dataDir: config.dataDir });
  const appEnv = { ADMIN_SECRET: config.adminSecret };

  BROKER_AUTH_ENV_KEYS.forEach((key) => {
    if (typeof env[key] === 'string') {
      appEnv[key] = env[key];
    }
  });

  const rebuildDispatcher = createGithubRebuildDispatcher({ env });
  const { platform, tasks, scheduler, realtime } = createBunPlatform({
    registry,
    tenantDatabases,
    env: appEnv,
    gitProviders,
    rebuildDispatcher,
  });
  const fetch = createBunRequestHandler({
    platform,
    registry,
    tenantDatabases,
    env: appEnv,
    gitProviders,
  });
  /** @type {any} */
  let listening = null;
  /** @type {Promise<void> | null} */
  let stopping = null;

  /**
   * Start listening.
   * @param {Record<string, any>} [overrides] Options passed to `Bun.serve`, e.g. `port`.
   * @returns {Promise<any>} Bun server.
   */
  const start = async (overrides = {}) => {
    if (listening) {
      return listening;
    }

    if (typeof globalThis.Bun === 'undefined' || typeof globalThis.Bun.serve !== 'function') {
      throw new Error('Bun is required to start the Bun platform server.');
    }

    listening = globalThis.Bun.serve({
      port: config.port,
      ...overrides,
      fetch,
      websocket: realtime.websocket,
    });
    await scheduler.start();

    return listening;
  };

  /**
   * Stop listening, wait for background tasks and close the databases.
   * @returns {Promise<void>}
   */
  const stop = async () => {
    if (stopping) {
      return stopping;
    }

    /**
     * Stop the listener, wait for background tasks and close the databases.
     * @returns {Promise<void>}
     */
    const shutdown = async () => {
      realtime.closeAll();

      if (listening) {
        const server = listening;

        listening = null;
        await server.stop(true);
      }

      await scheduler.stop();
      await tasks.settle();
      tenantDatabases.closeAll();
      registry.close();
    };

    stopping = shutdown();

    return stopping;
  };

  return {
    config,
    registry,
    tenantDatabases,
    platform,
    tasks,
    scheduler,
    realtime,
    rebuildDispatcher,
    fetch,
    start,
    stop,
    /**
     * Get the URL the server listens on, once started.
     * @returns {string | null} URL.
     */
    get url() {
      return listening?.url?.href ?? null;
    },
  };
};

/**
 * Start the Bun server and shut it down gracefully on `SIGINT` and `SIGTERM`.
 * @param {Parameters<typeof createBunServer>[0]} [options] Options.
 * @returns {Promise<ReturnType<typeof createBunServer>>} Server.
 */
export const startBunServer = async (options = {}) => {
  const server = createBunServer(options);

  await server.start();

  /**
   * Shut the server down on a signal.
   */
  const shutdown = () => {
    server
      .stop()
      .catch((error) => {
        // eslint-disable-next-line no-console
        console.error(error);
        process.exitCode = 1;
      })
      .finally(() => {
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
      });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return server;
};
