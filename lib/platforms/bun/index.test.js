import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { LATEST_SCHEMA_VERSION } from '../../../migrations/index.js';
import { jsonRequestInit } from '../../test/request.js';

import { loadConfig } from './config.js';
import { TENANT_KEY } from './platform.js';
import { createBunServer } from './server.js';

const ADMIN_SECRET = 'test-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const PREHASH = 'a'.repeat(43);
const ORIGIN = 'https://cms.example';

describe('loadConfig()', () => {
  test('reads the port, data directory and admin secret from the environment', () => {
    expect(loadConfig({ ADMIN_SECRET: 'secret', PORT: '9000', DATA_DIR: 'relative-data' })).toEqual(
      { port: 9000, dataDir: resolve('relative-data'), adminSecret: 'secret' },
    );

    expect(loadConfig({ ADMIN_SECRET: 'secret' })).toMatchObject({
      port: 8787,
      dataDir: resolve('data'),
      adminSecret: 'secret',
    });
  });

  test('refuses a missing secret or an invalid port', () => {
    expect(() => loadConfig({})).toThrow('ADMIN_SECRET');
    expect(() => loadConfig({ ADMIN_SECRET: '' })).toThrow('ADMIN_SECRET');
    expect(() => loadConfig({ ADMIN_SECRET: 'secret', PORT: 'abc' })).toThrow('PORT');
    expect(() => loadConfig({ ADMIN_SECRET: 'secret', PORT: '70000' })).toThrow('PORT');
  });
});

describe('Bun server', () => {
  /** @type {string} */
  let dataDir;
  /** @type {ReturnType<typeof createBunServer>} */
  let server;

  const env = () => ({ ADMIN_SECRET, DATA_DIR: dataDir, PORT: '0' });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sveltia-bun-test-'));
    server = createBunServer({ env: env() });
  });

  afterEach(async () => {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /**
   * Send a request to the server.
   * @param {string} path Path.
   * @param {RequestInit} [init] Options.
   * @param {any} [bunServer] Bun server, for the client address.
   * @returns {Promise<Response>} Response.
   */
  const request = (path, init, bunServer) =>
    server.fetch(new Request(`https://additions.example${path}`, init), bunServer);

  /**
   * Send a JSON request.
   * @param {string} method Method.
   * @param {string} path Path.
   * @param {{ body?: any, token?: string, origin?: string, ip?: string }} [options] Options.
   * @returns {Promise<Response>} Response.
   */
  const send = (method, path, options) => request(path, jsonRequestInit(method, options));

  test('serves health and version routes', async () => {
    const health = await request('/health');

    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({ status: 'ok' });
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');

    const version = await (await request('/version')).json();

    expect(version).toMatchObject({ platform: 'bun', realtime: 'websocket', api: 1 });
  });

  test('migrates the default tenant database before first use', async () => {
    await request('/version');

    const file = server.tenantDatabases.pathOf('default');

    expect(existsSync(file)).toBe(true);

    const database = new DatabaseSync(file);

    try {
      const row = /** @type {{ version: number }} */ (
        database.prepare('SELECT MAX(version) AS version FROM schema_version').get()
      );

      expect(Number(row.version)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      database.close();
    }

    // Reopening the same data directory keeps the schema and its version
    await server.stop();
    server = createBunServer({ env: env() });
    await expect(request('/version').then((response) => response.json())).resolves.toMatchObject({
      platform: 'bun',
    });

    const reopened = new DatabaseSync(file);

    try {
      const row = /** @type {{ version: number }} */ (
        reopened.prepare('SELECT MAX(version) AS version FROM schema_version').get()
      );

      expect(Number(row.version)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      reopened.close();
    }
  });

  test('sets up an admin and signs in on the default tenant', async () => {
    const setup = await send('POST', '/v1/setup/admin', {
      body: { username: 'admin', prehash: PREHASH, allow_origin: true },
      token: ADMIN_SECRET,
      origin: ORIGIN,
    });

    expect(setup.status).toBe(200);

    const signedIn = await send('POST', '/v1/auth/sign-in', {
      body: { username: 'admin', prehash: PREHASH },
    });

    expect(signedIn.status).toBe(200);

    const { session_token: token, user } = await signedIn.json();

    expect(user).toMatchObject({ username: 'admin', role: 'admin' });

    const session = await send('GET', '/v1/auth/session', { token });

    expect(session.status).toBe(200);
    await expect(session.json()).resolves.toMatchObject({
      user: { username: 'admin', role: 'admin' },
    });
  });

  test('limits admin secret attempts per client and refunds a correct one', async () => {
    const ask = (token, ip) => send('GET', '/version', { token, ip });

    expect((await ask(ADMIN_SECRET, '192.0.2.1')).status).toBe(200);

    // Ten wrong attempts are counted against the client, then the next is refused
    const wrong = await Promise.all(Array.from({ length: 10 }, () => ask('nope', '192.0.2.1')));

    expect(wrong.map(({ status }) => status)).toEqual([
      401, 401, 401, 401, 401, 401, 401, 401, 401, 401,
    ]);

    const limited = await ask('nope', '192.0.2.1');

    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toMatchObject({ error: { code: 'too_many_attempts' } });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another client is unaffected
    expect((await ask('nope', '192.0.2.2')).status).toBe(401);
  });

  test('implements rate limits, refunds, runOnce and runInBackground', async () => {
    const { platform } = server;
    const defaultEnv = { ADMIN_SECRET, [TENANT_KEY]: 'default' };
    const created = await send('POST', '/v1/tenants', {
      body: { id: 'acme', name: 'Acme' },
      token: ADMIN_SECRET,
    });

    expect(created.status).toBe(201);

    const acmeEnv = { ADMIN_SECRET, [TENANT_KEY]: 'acme' };
    const options = { limit: 2, windowSeconds: 60 };

    expect(await platform.rateLimits.consume(defaultEnv, 'test:limit', options)).toEqual({
      allowed: true,
      retryAfter: 0,
    });
    expect(await platform.rateLimits.consume(defaultEnv, 'test:limit', options)).toEqual({
      allowed: true,
      retryAfter: 0,
    });

    const blocked = await platform.rateLimits.consume(defaultEnv, 'test:limit', options);

    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThan(0);

    await platform.rateLimits.refund(defaultEnv, 'test:limit');
    expect((await platform.rateLimits.consume(defaultEnv, 'test:limit', options)).allowed).toBe(
      true,
    );

    // Local limits are per tenant
    await platform.rateLimits.consume(defaultEnv, 'local:test', { limit: 1, windowSeconds: 60 });
    expect(
      (await platform.rateLimits.consume(acmeEnv, 'local:test', { limit: 1, windowSeconds: 60 }))
        .allowed,
    ).toBe(true);

    // Admin secret attempts are shared across every tenant
    await platform.rateLimits.consume(defaultEnv, 'admin_secret:shared', {
      limit: 1,
      windowSeconds: 60,
    });
    expect(
      (
        await platform.rateLimits.consume(acmeEnv, 'admin_secret:shared', {
          limit: 1,
          windowSeconds: 60,
        })
      ).allowed,
    ).toBe(false);

    let calls = 0;
    /**
     * Release the gate with a value.
     * @type {(value: string) => void}
     */
    let release = () => {};
    const gate = new Promise((resolveGate) => {
      release = resolveGate;
    });
    const task = async () => {
      calls += 1;
      await gate;

      return 'shared result';
    };
    const first = platform.runOnce(defaultEnv, 'refresh', task);
    const second = platform.runOnce(defaultEnv, 'refresh', task);

    release();

    await expect(Promise.all([first, second])).resolves.toEqual(['shared result', 'shared result']);
    expect(calls).toBe(1);

    let background = 0;

    platform.runInBackground(defaultEnv, async () => {
      background += 1;
    });
    expect(background).toBe(0);
    await server.tasks.settle();
    expect(background).toBe(1);
  });

  test('creates, serves and deletes tenants with separate databases', async () => {
    // Not a tenant ID, or the default tenant under another URL
    expect((await request('/t/Acme/version')).status).toBe(404);
    expect((await request('/t/default/version')).status).toBe(404);
    expect((await request('/t/nobody/version')).status).toBe(404);
    await expect((await request('/t/nobody/version')).json()).resolves.toMatchObject({
      error: { code: 'tenant_not_found' },
    });

    const created = await send('POST', '/v1/tenants', {
      body: { id: 'acme', name: 'Acme' },
      token: ADMIN_SECRET,
    });

    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toMatchObject({
      tenant: {
        id: 'acme',
        name: 'Acme',
        url: 'https://additions.example/t/acme',
      },
    });
    expect(existsSync(server.tenantDatabases.pathOf('acme'))).toBe(true);

    expect((await request('/t/acme/version')).status).toBe(200);

    const acme = await (await send('GET', '/t/acme/version', { token: ADMIN_SECRET })).json();
    const root = await (await send('GET', '/version', { token: ADMIN_SECRET })).json();

    expect(acme.site_id).not.toBe(root.site_id);

    const list = await (await send('GET', '/v1/tenants', { token: ADMIN_SECRET })).json();

    expect(list.tenants.map((/** @type {{ id: string }} */ { id }) => id)).toEqual(['acme']);

    const deleted = await send('DELETE', '/v1/tenants/acme', { token: ADMIN_SECRET });

    expect(deleted.status).toBe(200);
    expect((await request('/t/acme/version')).status).toBe(404);
    expect(server.tenantDatabases.exists('acme')).toBe(false);
  });

  test('creates a tenant asked for twice at once only once', async () => {
    const statuses = await Promise.all(
      ['Acme', 'Other'].map(
        async (name) =>
          (
            await send('POST', '/v1/tenants', {
              body: { id: 'acme', name },
              token: ADMIN_SECRET,
            })
          ).status,
      ),
    );

    expect(statuses.toSorted()).toEqual([201, 409]);
  });

  test('rejects invalid tenant IDs and unknown tenants', async () => {
    const responses = await Promise.all(
      [{ id: 'default' }, { id: 'Acme' }, { id: 42 }].map((body) =>
        send('POST', '/v1/tenants', { body, token: ADMIN_SECRET }),
      ),
    );

    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: 'invalid_tenant_id' }) }),
      expect.objectContaining({ error: expect.objectContaining({ code: 'invalid_tenant_id' }) }),
      expect.objectContaining({ error: expect.objectContaining({ code: 'invalid_tenant_id' }) }),
    ]);
  });
});
