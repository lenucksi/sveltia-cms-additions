import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { jsonRequestInit } from '../../test/request.js';

import { TENANT_KEY } from './platform.js';
import { createBunServer } from './server.js';

const ADMIN_SECRET = 'test-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const ORIGIN = 'https://cms.example';
const ADMIN_PREHASH = 'a'.repeat(43);

/**
 * A stand-in for Bun’s WebSocket, which records what it receives and whether it was closed.
 * @param {any} data Connection data.
 * @returns {{ data: any, messages: any[], closed: { code: number, reason: string } | null,
 * send: (data: any) => void, close: (code: number, reason: string) => void }} Socket.
 */
const createFakeSocket = (data) => {
  /** @type {any[]} */
  const messages = [];
  /** @type {{ code: number, reason: string } | null} */
  let closed = null;

  return {
    data,
    messages,
    get closed() {
      return closed;
    },
    send(raw) {
      messages.push(JSON.parse(String(raw)));
    },
    close(code, reason) {
      closed = { code, reason };
    },
  };
};

/**
 * A stand-in for the Bun server object passed to the fetch handler.
 * @returns {{ upgrades: Array<{ request: Request, data: any }>,
 * upgrade: (request: Request, options?: { data?: any }) => boolean,
 * requestIP: () => { address: string } }} Server.
 */
const createFakeBunServer = () => ({
  upgrades: [],
  upgrade(request, options) {
    this.upgrades.push({ request, data: options?.data });

    return true;
  },
  requestIP: () => ({ address: '198.51.100.1' }),
});

describe('Bun realtime WebSockets', () => {
  /** @type {string} */
  let dataDir;
  /** @type {ReturnType<typeof createBunServer>} */
  let server;
  /** @type {ReturnType<typeof createFakeBunServer>} */
  let bunServer;
  /** @type {string} */
  let adminToken;
  /** @type {{ id: string }} */
  let adminUser;

  /**
   * Send a request to the server.
   * @param {string} path Path.
   * @param {RequestInit} [init] Options.
   * @returns {Promise<Response>} Response.
   */
  const request = (path, init) =>
    server.fetch(new Request(`https://additions.example${path}`, init), bunServer);

  /**
   * Send a JSON request.
   * @param {string} method Method.
   * @param {string} path Path.
   * @param {{ body?: any, token?: string, origin?: string }} [options] Options.
   * @returns {Promise<Response>} Response.
   */
  const send = (method, path, options) => request(path, jsonRequestInit(method, options));

  /**
   * Create the first admin of a tenant and sign them in.
   * @param {string} basePath Path of the tenant, or an empty string.
   * @param {string} prehash Password prehash.
   * @returns {Promise<{ session_token: string, user: { id: string } }>} Session.
   */
  const createAdmin = async (basePath, prehash) => {
    const setup = await send('POST', `${basePath}/v1/setup/admin`, {
      body: { username: 'admin', prehash, allow_origin: true },
      token: ADMIN_SECRET,
      origin: ORIGIN,
    });

    expect(setup.status).toBe(200);

    const signedIn = await send('POST', `${basePath}/v1/auth/sign-in`, {
      body: { username: 'admin', prehash },
    });

    expect(signedIn.status).toBe(200);

    return signedIn.json();
  };

  /**
   * Create a user with a password of their own and sign them in.
   * @param {string} username Username.
   * @param {string} role Role.
   * @param {string} [basePath] Tenant path.
   * @returns {Promise<{ id: string, token: string }>} User and session token.
   */
  const createSignedInUser = async (username, role, basePath = '') => {
    const temporary = 'b'.repeat(43);
    const created = await send('POST', `${basePath}/v1/users`, {
      body: { username, name: username.toUpperCase(), role, prehash: temporary },
      token: adminToken,
      origin: ORIGIN,
    });

    expect(created.status).toBe(201);
    const { user } = await created.json();
    const signedIn = await send('POST', `${basePath}/v1/auth/sign-in`, {
      body: { username, prehash: temporary },
    });
    const changed = await send('POST', `${basePath}/v1/auth/password`, {
      body: { current_prehash: temporary, new_prehash: 'c'.repeat(43) },
      token: (await signedIn.json()).session_token,
      origin: ORIGIN,
    });

    expect(changed.status).toBe(200);

    return { id: user.id, token: (await changed.json()).session_token };
  };

  /**
   * Open a lock connection through a core-issued ticket, on the fake Bun server.
   * @param {string} basePath Tenant path.
   * @param {string} token Session token.
   * @returns {Promise<{ response: Response, connection: any, socket: any, messages: any[],
   * ticket?: string }>} Connection.
   */
  const connect = async (basePath, token) => {
    const ticketResponse = await send('POST', `${basePath}/v1/socket/ticket`, {
      token,
      origin: ORIGIN,
    });

    expect(ticketResponse.status).toBe(200);
    const { ticket } = await ticketResponse.json();
    const before = bunServer.upgrades.length;
    const response = await request(`${basePath}/v1/socket?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });

    if (response.status !== 101) {
      return { response, connection: null, socket: null, messages: [], ticket };
    }

    const { data } = bunServer.upgrades[before];
    const socket = createFakeSocket(data);

    server.realtime.handleOpen(socket);

    return { response, connection: data, socket, messages: socket.messages, ticket };
  };

  /**
   * Get an environment for a tenant.
   * @param {string} [tenant] Tenant ID.
   * @returns {Record<string, any>} Environment.
   */
  const tenantEnv = (tenant = 'default') => ({ ADMIN_SECRET, [TENANT_KEY]: tenant });

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'sveltia-bun-realtime-'));
    server = createBunServer({ env: { ADMIN_SECRET, DATA_DIR: dataDir, PORT: '0' } });
    bunServer = createFakeBunServer();
    const admin = await createAdmin('', ADMIN_PREHASH);

    adminToken = admin.session_token;
    adminUser = admin.user;
  });

  afterEach(async () => {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('upgrades a valid ticket, sends a snapshot, and reports email unavailable', async () => {
    const version = await (await request('/version')).json();

    expect(version).toMatchObject({
      platform: 'bun',
      realtime: 'websocket',
      sign_in_methods: ['password'],
    });
    expect(server.platform.mailer).toBeNull();

    const settings = await (
      await send('GET', '/v1/settings', { token: adminToken, origin: ORIGIN })
    ).json();

    expect(settings.email).toMatchObject({
      available: false,
      platform_available: false,
      providers: ['resend', 'postmark'],
    });

    const { response, connection, socket, messages } = await connect('', adminToken);

    expect(response.status).toBe(101);
    expect(bunServer.upgrades).toHaveLength(1);
    expect(bunServer.upgrades[0].request.url).toContain('/v1/socket?ticket=');
    expect(messages).toEqual([
      {
        type: 'snapshot',
        connection: connection.connection,
        user_id: adminUser.id,
        locks: [],
        presence: {},
      },
    ]);
    expect(server.realtime.listConnections('default')).toEqual([connection.connection]);
    expect(socket.closed).toBeNull();
  });

  test('rejects invalid, expired and reused tickets without upgrading', async () => {
    const invalid = await request('/v1/socket?ticket=nope', {
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });

    expect(invalid.status).toBe(401);
    await expect(invalid.json()).resolves.toMatchObject({
      error: { code: 'invalid_ticket' },
    });
    expect(bunServer.upgrades).toHaveLength(0);

    const noUpgrade = await request('/v1/socket');

    expect(noUpgrade.status).toBe(426);
    expect(bunServer.upgrades).toHaveLength(0);

    const ticketResponse = await send('POST', '/v1/socket/ticket', {
      token: adminToken,
      origin: ORIGIN,
    });
    const { ticket } = await ticketResponse.json();
    const { db } = await server.tenantDatabases.ensure('default');

    await db
      .updateTable('lock_ticket')
      .set({ expires_at: 0 })
      .where('ticket', '=', ticket)
      .execute();

    const expired = await request(`/v1/socket?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });

    expect(expired.status).toBe(401);
    expect(bunServer.upgrades).toHaveLength(0);

    const connected = await connect('', adminToken);

    expect(connected.response.status).toBe(101);

    // A ticket works once
    const reused = await request(
      `/v1/socket?ticket=${encodeURIComponent(connected.ticket ?? '')}`,
      { headers: { Upgrade: 'websocket', Origin: ORIGIN } },
    );

    expect(reused.status).toBe(401);
    expect(bunServer.upgrades).toHaveLength(1);

    const wrongOrigin = await request('/v1/socket?ticket=nope', {
      headers: { Upgrade: 'websocket', Origin: 'https://evil.example' },
    });

    expect(wrongOrigin.status).toBe(403);
  });

  test('broadcasts only to connections of the same tenant', async () => {
    const created = await send('POST', '/v1/tenants', {
      body: { id: 'acme', name: 'Acme' },
      token: ADMIN_SECRET,
    });

    expect(created.status).toBe(201);

    const acmeAdmin = await createAdmin('/t/acme', 'd'.repeat(43));
    const root = await connect('', adminToken);
    const acme = await connect('/t/acme', acmeAdmin.session_token);

    expect(root.response.status).toBe(101);
    expect(acme.response.status).toBe(101);
    expect(acme.connection.tenant).toBe('acme');
    expect(acme.connection.userId).toBe(acmeAdmin.user.id);
    expect(acme.connection.userId).not.toBe(adminUser.id);

    await server.platform.realtime.broadcast(tenantEnv(), { type: 'credentials' });

    expect(root.messages.at(-1)).toEqual({ type: 'credentials' });
    expect(acme.messages.map(({ type }) => type)).toEqual(['snapshot']);

    await server.platform.realtime.broadcast(tenantEnv('acme'), {
      type: 'comments',
      key: 'posts/a@main',
      count: 1,
    });

    expect(acme.messages.at(-1)).toEqual({
      type: 'comments',
      key: 'posts/a@main',
      count: 1,
    });
    expect(root.messages.map(({ type }) => type)).toEqual(['snapshot', 'credentials']);

    // Locks are broadcast only within their tenant
    await server.realtime.handleMessage(
      acme.socket,
      JSON.stringify({ type: 'acquire', key: 'posts/a@main' }),
    );

    expect(acme.messages.at(-1)).toMatchObject({
      type: 'changed',
      key: 'posts/a@main',
      lock: { name: 'admin' },
    });
    expect(root.messages.map(({ type }) => type)).toEqual(['snapshot', 'credentials']);

    const acmeLocks = await (
      await send('GET', '/t/acme/v1/locks', { token: acmeAdmin.session_token, origin: ORIGIN })
    ).json();
    const rootLocks = await (
      await send('GET', '/v1/locks', { token: adminToken, origin: ORIGIN })
    ).json();

    expect(acmeLocks.locks).toEqual([
      expect.objectContaining({ key: 'posts/a@main', connection: acme.connection.connection }),
    ]);
    expect(rootLocks.locks).toEqual([]);
  });

  test('shares presence and locks, and cleans up on close and error', async () => {
    const editor = await createSignedInUser('editor', 'editor');
    const admin = await connect('', adminToken);
    const other = await connect('', editor.token);
    const adminConnection = admin.connection.connection;

    expect(admin.messages[0]).toMatchObject({ type: 'snapshot', locks: [], presence: {} });
    expect(other.messages[0]).toMatchObject({ type: 'snapshot', locks: [], presence: {} });

    await server.realtime.handleMessage(
      admin.socket,
      JSON.stringify({ type: 'open', key: 'posts/a@main' }),
    );

    expect(other.messages.at(-1)).toEqual({
      type: 'presence',
      key: 'posts/a@main',
      viewers: [
        {
          connection: adminConnection,
          user_id: adminUser.id,
          name: 'admin',
        },
      ],
    });

    await server.realtime.handleMessage(
      other.socket,
      JSON.stringify({ type: 'open', key: 'posts/a@main' }),
    );
    expect(admin.messages.at(-1)).toMatchObject({
      type: 'presence',
      key: 'posts/a@main',
      viewers: [
        { connection: adminConnection, user_id: adminUser.id, name: 'admin' },
        { connection: other.connection.connection, user_id: editor.id, name: 'EDITOR' },
      ],
    });

    await server.realtime.handleMessage(
      admin.socket,
      JSON.stringify({ type: 'acquire', key: 'posts/a@main' }),
    );
    expect(other.messages.at(-1)).toMatchObject({
      type: 'changed',
      key: 'posts/a@main',
      lock: { connection: adminConnection, name: 'admin' },
    });

    // Closing removes the connection, clears presence at once, and orphans its lock
    await server.realtime.handleClose(admin.socket);

    expect(admin.socket.closed).toBeNull();
    expect(server.realtime.listConnections('default')).toEqual([other.connection.connection]);
    expect(other.messages.at(-1)).toEqual({
      type: 'presence',
      key: 'posts/a@main',
      viewers: [
        {
          connection: other.connection.connection,
          user_id: editor.id,
          name: 'EDITOR',
        },
      ],
    });

    const { database } = await server.tenantDatabases.ensure('default');
    const lockRow = database
      .prepare('SELECT orphaned_at FROM lock WHERE key = ?')
      .get('posts/a@main');

    expect(lockRow?.orphaned_at).not.toBeNull();

    // An error cleans up like a close
    await server.realtime.handleError(other.socket, new Error('socket failed'));

    expect(server.realtime.listConnections('default')).toEqual([]);

    // Closing twice is harmless
    await server.realtime.handleClose(other.socket);
  });

  test('disconnects a user or a session without affecting other tenants', async () => {
    const created = await send('POST', '/v1/tenants', {
      body: { id: 'acme', name: 'Acme' },
      token: ADMIN_SECRET,
    });

    expect(created.status).toBe(201);

    const acmeAdmin = await createAdmin('/t/acme', 'e'.repeat(43));
    const secondSignIn = await send('POST', '/v1/auth/sign-in', {
      body: { username: 'admin', prehash: ADMIN_PREHASH },
    });
    const secondToken = (await secondSignIn.json()).session_token;
    const first = await connect('', adminToken);
    const second = await connect('', secondToken);
    const acme = await connect('/t/acme', acmeAdmin.session_token);

    expect(first.connection.sessionId).not.toBe(second.connection.sessionId);
    expect(server.realtime.listConnections('default')).toHaveLength(2);
    expect(server.realtime.listConnections('acme')).toHaveLength(1);

    await server.platform.realtime.disconnectSession(tenantEnv(), first.connection.sessionId);

    expect(first.socket.closed).toEqual({ code: 1008, reason: 'Access changed' });
    expect(second.socket.closed).toBeNull();
    expect(acme.socket.closed).toBeNull();
    expect(server.realtime.listConnections('default')).toEqual([second.connection.connection]);

    await server.platform.realtime.disconnectUser(tenantEnv(), adminUser.id);

    expect(second.socket.closed).toEqual({ code: 1008, reason: 'Access changed' });
    expect(server.realtime.listConnections('default')).toEqual([]);
    expect(acme.socket.closed).toBeNull();
    expect(server.realtime.listConnections('acme')).toEqual([acme.connection.connection]);
  });

  test('closes connections when the server stops', async () => {
    const { socket } = await connect('', adminToken);

    expect(server.realtime.listConnections('default')).toHaveLength(1);

    await server.stop();

    expect(socket.closed).toEqual({ code: 1001, reason: 'Server shutting down' });
    expect(server.realtime.listConnections('default')).toEqual([]);
  });
});
