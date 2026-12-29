import { Hono } from 'hono';

import { verifyAdminSecret } from '../core/admin-secret.js';
import { readJson } from '../core/http/body.js';
import { cors } from '../core/http/cors.js';
import { HttpError, useJsonErrors } from '../core/http/errors.js';

import { DEFAULT_TENANT, TENANT_ID_REGEX } from './tenants.js';

/**
 * @import { AppEnv, Platform, RateLimiter } from '../types.js';
 */

/**
 * A tenant listed in a platform’s registry.
 * @typedef {object} Tenant
 * @property {string} id ID, e.g. `acme`.
 * @property {string} name Name, e.g. `Acme Inc.`.
 * @property {string} created_at Creation date.
 */

/**
 * Longest tenant name accepted.
 */
const MAX_NAME_LENGTH = 100;

/**
 * Error for a tenant that has been created already.
 * @returns {HttpError} Error.
 */
const tenantExists = () =>
  new HttpError(409, 'tenant_exists', 'A site with this ID already exists.');

/**
 * Add the URL a tenant is served at, for the CMS configuration’s `base_url`.
 * @param {Tenant} tenant Tenant.
 * @param {string} origin Origin of the service.
 * @returns {Tenant & { url: string }} Tenant.
 */
const withURL = (tenant, origin) => ({ ...tenant, url: `${origin}/t/${tenant.id}` });

/**
 * Create the operator API, with which whoever runs the service manages its tenants: one per site,
 * each with its own users, settings and Git provider. It’s authenticated with `ADMIN_SECRET`, like
 * the setup wizard, which offers it on the default tenant, so it can be called from any origin. A
 * single-site deployment never needs it: its site is the default tenant, served at the root.
 * @param {object} options Options.
 * @param {RateLimiter} options.rateLimits Rate limits, which count the attempts at the admin secret
 * across every tenant.
 * @param {(env: any) => { listTenants: () => Promise<Tenant[]>,
 * listsTenant: (id: string) => Promise<boolean>,
 * addTenant: (tenant: Tenant) => Promise<boolean>,
 * updateTenant: (tenant: Tenant) => Promise<void>,
 * removeTenant: (id: string) => Promise<boolean> }} options.getRegistry Access to the registry.
 * @param {(env: any, id: string) => { hasTenant: () => Promise<boolean>,
 * createTenant: (tenant: Tenant) => Promise<Tenant>, deleteTenant: () => Promise<void> }} options.getTenant
 * Access to a tenant’s storage.
 * @returns {Hono<AppEnv>} App.
 */
export const createOperatorApp = ({ rateLimits, getRegistry, getTenant }) => {
  /** @type {Hono<AppEnv>} */
  const app = new Hono();

  useJsonErrors(app);

  // Before the admin secret is checked: it answers preflights, which carry no secret, itself
  app.use(cors());

  /** @type {Pick<Platform, 'rateLimits'>} */
  const operatorPlatform = { rateLimits };

  app.use(async (c, next) => {
    await verifyAdminSecret(c, /** @type {Platform} */ (operatorPlatform));
    await next();
  });

  app.get('/v1/tenants', async (c) => {
    const { origin } = new URL(c.req.url);
    const tenants = await getRegistry(c.env).listTenants();

    return c.json({ tenants: tenants.map((tenant) => withURL(tenant, origin)) });
  });

  app.post('/v1/tenants', async (c) => {
    const { id, name = id } = await readJson(c);

    if (typeof id !== 'string' || !TENANT_ID_REGEX.test(id) || id === DEFAULT_TENANT) {
      throw new HttpError(
        400,
        'invalid_tenant_id',
        'The ID must be 1 to 32 lower-case letters, digits and hyphens, starting and ending with ' +
          `a letter or a digit, and can’t be “${DEFAULT_TENANT}”.`,
      );
    }

    if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME_LENGTH) {
      throw new HttpError(
        400,
        'invalid_tenant_name',
        `The name must be up to ${MAX_NAME_LENGTH} characters.`,
      );
    }

    const registry = getRegistry(c.env);
    /** @type {Tenant} */
    const tenant = { id, name: name.trim(), created_at: new Date().toISOString() };
    // Listed already: either a previous request failed halfway, or another request is creating it
    // right now. Whichever creates the site wins, and the list is made to match
    const listed = !(await registry.addTenant(tenant));

    if (listed && (await getTenant(c.env, id).hasTenant())) {
      throw tenantExists();
    }

    /** @type {Tenant} */
    let created;

    try {
      created = await getTenant(c.env, id).createTenant(tenant);
    } catch (error) {
      // Not listed unless it can be reached
      if (!listed) {
        await registry.removeTenant(id);
      }

      throw error;
    }

    // Another request created it meanwhile
    if (created.name !== tenant.name || created.created_at !== tenant.created_at) {
      throw tenantExists();
    }

    if (listed) {
      await registry.updateTenant(tenant);
    }

    return c.json({ tenant: withURL(tenant, new URL(c.req.url).origin) }, 201);
  });

  // Delete a tenant with all its data, which can’t be undone
  app.delete('/v1/tenants/:id', async (c) => {
    const id = c.req.param('id');
    const registry = getRegistry(c.env);

    if (!(await registry.listsTenant(id))) {
      throw new HttpError(404, 'tenant_not_found', 'There is no such site.');
    }

    // The data goes first, so a failure leaves the tenant listed, to be deleted again
    await getTenant(c.env, id).deleteTenant();
    await registry.removeTenant(id);

    return c.json({ deleted: true });
  });

  return app;
};
