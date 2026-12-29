import { DatabaseSync } from 'node:sqlite';

/**
 * Open a file-backed `node:sqlite` database with the settings the service relies on: write-ahead
 * logging, so a reader and a writer don’t block each other, foreign keys, and a timeout waiting
 * for another connection, e.g. a maintenance tool.
 * @param {string} path Path of the database file.
 * @returns {DatabaseSync} Database.
 */
export const openSqliteDatabase = (path) => {
  const database = new DatabaseSync(path);

  database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  return database;
};
