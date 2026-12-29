import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { openSqliteDatabase } from './sqlite.js';

/**
 * A site listed in the registry.
 * @typedef {object} Tenant
 * @property {string} id ID, e.g. `acme`.
 * @property {string} name Name, e.g. `Acme Inc.`.
 * @property {string} created_at Creation date.
 */

/**
 * The tenant registry, kept in a file-backed SQLite database: one row for each site served
 * besides the default one. The default tenant exists without being listed.
 */

/**
 * Create the registry in a data directory.
 * @param {object} options Options.
 * @param {string} options.dataDir Directory holding the SQLite files.
 * @returns {{ database: import('node:sqlite').DatabaseSync, file: string,
 * listTenants: () => Tenant[], listsTenant: (id: string) => boolean,
 * getTenant: (id: string) => Tenant | undefined,
 * addTenant: (tenant: Tenant) => boolean, updateTenant: (tenant: Tenant) => void,
 * removeTenant: (id: string) => boolean, close: () => void }} Registry.
 */
export const createRegistry = ({ dataDir }) => {
  mkdirSync(dataDir, { recursive: true });

  const file = join(dataDir, 'registry.sqlite');
  const database = openSqliteDatabase(file);

  database.exec(
    'CREATE TABLE IF NOT EXISTS tenant ' +
      '(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)',
  );

  return {
    database,
    file,
    /**
     * List the tenants, by ID.
     * @returns {Tenant[]} Tenants.
     */
    listTenants: () =>
      /** @type {Tenant[]} */ (
        database
          .prepare('SELECT id, name, created_at FROM tenant ORDER BY id')
          .all()
          .map((row) => ({ ...row }))
      ),
    /**
     * Check whether a tenant is listed.
     * @param {string} id Tenant ID.
     * @returns {boolean} Result.
     */
    listsTenant: (id) =>
      database.prepare('SELECT 1 FROM tenant WHERE id = ?').get(id) !== undefined,
    /**
     * Get a listed tenant’s details.
     * @param {string} id Tenant ID.
     * @returns {Tenant | undefined} Tenant, if listed.
     */
    getTenant: (id) => {
      const row = database.prepare('SELECT id, name, created_at FROM tenant WHERE id = ?').get(id);

      return row ? /** @type {Tenant} */ ({ ...row }) : undefined;
    },
    /**
     * Add a tenant.
     * @param {Tenant} tenant Tenant.
     * @returns {boolean} Whether it was added, rather than already there.
     */
    addTenant: ({ id, name, created_at: createdAt }) =>
      Number(
        database
          .prepare('INSERT OR IGNORE INTO tenant (id, name, created_at) VALUES (?, ?, ?)')
          .run(id, name, createdAt).changes,
      ) > 0,
    /**
     * Replace a listed tenant’s details.
     * @param {Tenant} tenant Tenant.
     */
    updateTenant: ({ id, name, created_at: createdAt }) => {
      database
        .prepare('UPDATE tenant SET name = ?, created_at = ? WHERE id = ?')
        .run(name, createdAt, id);
    },
    /**
     * Remove a tenant.
     * @param {string} id Tenant ID.
     * @returns {boolean} Whether it was there.
     */
    removeTenant: (id) =>
      Number(database.prepare('DELETE FROM tenant WHERE id = ?').run(id).changes) > 0,
    /**
     * Close the database.
     */
    close: () => {
      database.close();
    },
  };
};
