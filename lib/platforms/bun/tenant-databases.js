import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { Kysely } from 'kysely';

import { LATEST_SCHEMA_VERSION, migrations } from '../../../migrations/index.js';
import { createSchemaGate } from '../../core/db/migrate.js';
import { createNodeSqliteDialect, createNodeSqliteRunner } from '../node-sqlite.js';

import { openSqliteDatabase } from './sqlite.js';

/**
 * @import { TenantContext } from '../../types.js';
 * @import { DatabaseSync } from 'node:sqlite';
 */

/**
 * The databases of the tenants, one file-backed `node:sqlite` database each, migrated on first
 * use. A tenant’s database is closed and its files removed when the tenant is deleted.
 * @param {object} options Options.
 * @param {string} options.dataDir Directory holding the SQLite files.
 * @returns {{ pathOf: (id: string) => string, exists: (id: string) => boolean,
 * get: (id: string) => { id: string, file: string, database: DatabaseSync,
 * db: import('kysely').Kysely<any>, authDatabase: any,
 * schema: { ensure: () => Promise<void>, reset: () => void } },
 * ensure: (id: string) => Promise<{ id: string, file: string, database: DatabaseSync,
 * db: import('kysely').Kysely<any>, authDatabase: any,
 * schema: { ensure: () => Promise<void>, reset: () => void } }>,
 * getContext: (id: string) => TenantContext, remove: (id: string) => void,
 * closeAll: () => void }} Store.
 */
export const createTenantDatabaseStore = ({ dataDir }) => {
  const tenantsDir = join(dataDir, 'tenants');

  /**
   * @type {Map<string, { id: string, file: string, database: DatabaseSync,
   * db: import('kysely').Kysely<any>, authDatabase: any,
   * schema: { ensure: () => Promise<void>, reset: () => void } }>}
   */
  const entries = new Map();

  /**
   * Get the path of a tenant’s database file.
   * @param {string} id Tenant ID.
   * @returns {string} Path.
   */
  const pathOf = (id) => join(tenantsDir, `${id}.sqlite`);

  /**
   * Open a tenant’s database.
   * @param {string} id Tenant ID.
   * @returns {{ id: string, file: string, database: DatabaseSync,
   * db: import('kysely').Kysely<any>, authDatabase: any,
   * schema: { ensure: () => Promise<void>, reset: () => void } }} Entry.
   */
  const open = (id) => {
    mkdirSync(tenantsDir, { recursive: true });

    const file = pathOf(id);
    const database = openSqliteDatabase(file);
    const entry = {
      id,
      file,
      database,
      db: new Kysely({ dialect: createNodeSqliteDialect(database) }),
      authDatabase: { dialect: createNodeSqliteDialect(database), type: 'sqlite' },
      schema: createSchemaGate(
        () => createNodeSqliteRunner(database),
        migrations,
        LATEST_SCHEMA_VERSION,
      ),
    };

    entries.set(id, entry);

    return entry;
  };

  /**
   * Get a tenant’s database, opening it if needed.
   * @param {string} id Tenant ID.
   * @returns {ReturnType<typeof open>} Entry.
   */
  const get = (id) => entries.get(id) ?? open(id);

  /**
   * Get a tenant’s database, migrated to the latest schema.
   * @param {string} id Tenant ID.
   * @returns {Promise<ReturnType<typeof open>>} Entry.
   */
  const ensure = async (id) => {
    const entry = get(id);

    await entry.schema.ensure();

    return entry;
  };

  return {
    pathOf,
    /**
     * Check whether a tenant’s database file exists.
     * @param {string} id Tenant ID.
     * @returns {boolean} Result.
     */
    exists: (id) => entries.has(id) || existsSync(pathOf(id)),
    get,
    ensure,
    /**
     * Get the tenant context, as the core and Better Auth take it.
     * @param {string} id Tenant ID.
     * @returns {TenantContext} Tenant context.
     */
    getContext: (id) => {
      const { db, authDatabase } = get(id);

      return { db, authDatabase };
    },
    /**
     * Close a tenant’s database and remove its files.
     * @param {string} id Tenant ID.
     */
    remove: (id) => {
      const entry = entries.get(id);

      if (entry) {
        entries.delete(id);

        try {
          entry.database.close();
        } catch {
          // Already closed
        }
      }

      const file = pathOf(id);

      [file, `${file}-wal`, `${file}-shm`, `${file}-journal`].forEach((path) => {
        rmSync(path, { force: true });
      });
    },
    /**
     * Close every open tenant database.
     */
    closeAll: () => {
      [...entries.keys()].forEach((id) => {
        const entry = entries.get(id);

        entries.delete(id);

        try {
          entry?.database.close();
        } catch {
          // Already closed
        }
      });
    },
  };
};
