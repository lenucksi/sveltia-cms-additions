import { Hono } from 'hono';

import { assertAdminSecretConfigured, getClientKey } from '../../core/admin-secret.js';
import { cors } from '../../core/http/cors.js';
import { errorResponse, useJsonErrors } from '../../core/http/errors.js';
import { addSecurityHeaders } from '../../core/http/security-headers.js';

import { AdditionsDurableObject } from './durable-object.js';
import { createOperatorApp } from './operator.js';
import { createRateLimits, UNKNOWN_TENANT_HEADER, UNKNOWN_TENANT_LIMIT } from './rate-limits.js';
import { getServiceToken, SERVICE_TOKEN_HEADER } from './service-token.js';
import { BASE_URL_HEADER, getTenantObject, resolveTenant, TENANT_HEADER } from './tenants.js';

/**
 * @import { AppEnv } from '../../types.js';
 */

const operatorApp = createOperatorApp();

/**
 * App that answers every request while `ADMIN_SECRET` isn’t set: with an error the CMS can read from
 * any origin. Without the secret, the Worker can’t prove itself to the Durable Object, and nothing
 * of a site works anyway.
 * @type {Hono<AppEnv>}
 */
const notConfiguredApp = new Hono();

useJsonErrors(notConfiguredApp);
notConfiguredApp.use(cors({ anyOrigin: true }));
notConfiguredApp.use(async (c) => {
  assertAdminSecretConfigured(c.env.ADMIN_SECRET);
});

/** Rate limits counted in the registry, as the Worker has no storage of its own. */
const registryRateLimits = createRateLimits();

/**
 * Answer a request for a tenant that doesn’t exist, limiting how many a client can make, across
 * every tenant ID. Requests for tenants that exist are never counted or refused.
 * @param {Request} request Request.
 * @param {Record<string, any>} env Bindings.
 * @returns {Promise<Response>} Response: 404, or 429 once the client has reached the limit.
 */
const answerUnknownTenant = async (request, env) => {
  const clientKey = getClientKey(request.headers.get('cf-connecting-ip') ?? undefined);

  const { allowed, retryAfter } = await registryRateLimits.consume(
    env,
    `unknown_tenant:${clientKey}`,
    UNKNOWN_TENANT_LIMIT,
  );

  return allowed
    ? errorResponse(404, 'tenant_not_found', 'There is no such site.')
    : errorResponse(429, 'too_many_attempts', 'Too many attempts. Try again later.', {
        'Retry-After': String(retryAfter),
      });
};

/**
 * Route a request: the operator API to the Worker itself, and anything else to the Durable Object
 * of the tenant it’s for, where the app runs with the tenant’s own database. A single-site
 * deployment only has the default tenant, served at the root; any other tenant is served under
 * `/t/<tenant ID>`, which the CMS configuration’s `base_url` includes.
 * @param {Request} request Request.
 * @param {Record<string, any>} env Bindings.
 * @param {ExecutionContext} ctx Context.
 * @returns {Promise<Response>} Response.
 */
const route = async (request, env, ctx) => {
  if (!env.ADMIN_SECRET) {
    return notConfiguredApp.fetch(request, env, ctx);
  }

  const url = new URL(request.url);

  if (url.pathname === '/v1/tenants' || url.pathname.startsWith('/v1/tenants/')) {
    return operatorApp.fetch(request, env, ctx);
  }

  const tenantRoute = resolveTenant(url);

  if (!tenantRoute) {
    return errorResponse(404, 'tenant_not_found', 'There is no such site.');
  }

  const target = new URL(url);

  target.pathname = tenantRoute.path;

  const forwarded = new Request(target, request);

  // Overwrite whatever the client sent: the Durable Object trusts these, along with the token
  forwarded.headers.set(SERVICE_TOKEN_HEADER, await getServiceToken(env));
  forwarded.headers.set(TENANT_HEADER, tenantRoute.tenant);
  forwarded.headers.set(BASE_URL_HEADER, `${url.origin}${tenantRoute.basePath}`);

  const response = await getTenantObject(env, tenantRoute.tenant).fetch(forwarded);

  return response.headers.has(UNKNOWN_TENANT_HEADER) ? answerUnknownTenant(request, env) : response;
};

/**
 * Answer a request, adding the security headers to whatever answers it, as the operator API and
 * the errors made before an app is reached don’t go through the app’s middleware.
 * @param {Request} request Request.
 * @param {Record<string, any>} env Bindings.
 * @param {ExecutionContext} ctx Context.
 * @returns {Promise<Response>} Response.
 */
const fetch = async (request, env, ctx) =>
  addSecurityHeaders(request, await route(request, env, ctx));

export default { fetch };

export { AdditionsDurableObject };
