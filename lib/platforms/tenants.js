/**
 * Tenant served at the root of a deployment, which is the only one of a single-site deployment. It
 * exists without being created.
 */
export const DEFAULT_TENANT = 'default';

/**
 * A tenant ID: lower-case letters, digits and hyphens, 1 to 32 characters, starting and ending
 * with a letter or a digit. It appears in the tenant’s URL, e.g. `/t/acme`.
 */
export const TENANT_ID_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/**
 * Path of a tenant’s requests: `/t/<tenant ID>`, followed by the path within the tenant.
 */
const TENANT_PATH_REGEX = /^\/t\/(?<tenant>[^/]+)(?<path>\/.*)?$/;

/**
 * Find out which tenant a request is for.
 * @param {URL} url Request URL.
 * @returns {{ tenant: string, path: string, basePath: string } | null} Tenant, the path within the
 * tenant, and the path the tenant is served at, or `null` for a path under `/t/` that names no
 * valid tenant.
 */
export const resolveTenant = ({ pathname }) => {
  if (!pathname.startsWith('/t/')) {
    return { tenant: DEFAULT_TENANT, path: pathname, basePath: '' };
  }

  const { tenant = '', path = '/' } = pathname.match(TENANT_PATH_REGEX)?.groups ?? {};

  // The default tenant is only served at the root, so its links never change
  if (!TENANT_ID_REGEX.test(tenant) || tenant === DEFAULT_TENANT) {
    return null;
  }

  return { tenant, path, basePath: `/t/${tenant}` };
};
