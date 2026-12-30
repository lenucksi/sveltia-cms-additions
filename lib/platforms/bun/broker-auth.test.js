import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  BROKER_AUTH_BOOTSTRAP_ADMIN_ENV,
  BROKER_AUTH_DEFAULT_ROLE_ENV,
  BROKER_AUTH_ENABLED_ENV,
  BROKER_AUTH_USERS_ENV,
} from '../../core/broker-auth.js';
import { installFakeFetch } from '../../test/fake-fetch.js';
import { jsonRequestInit } from '../../test/request.js';

import { createBunServer } from './server.js';

const ADMIN_SECRET = 'test-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const GITHUB_TOKEN = 'test-github-token-0123456789abcdef';

describe('broker authentication', () => {
  /** @type {string} */
  let dataDir;
  /** @type {ReturnType<typeof createBunServer> | null} */
  let server = null;
  /** @type {(() => void) | null} */
  let restoreFetch = null;
  /** @type {Array<Record<string, any>>} */
  let githubRequests = [];

  const enabledEnv = (overrides = {}) => ({
    [BROKER_AUTH_ENABLED_ENV]: 'true',
    ...overrides,
  });

  const createTestServer = (overrides = {}) => {
    server = createBunServer({
      env: {
        ADMIN_SECRET,
        DATA_DIR: dataDir,
        PORT: '0',
        ...overrides,
      },
    });

    return server;
  };

  const request = (path, init, bunServer) =>
    server.fetch(new Request(`https://additions.example${path}`, init), bunServer);

  const send = (method, path, options) => request(path, jsonRequestInit(method, options));

  const broker = (
    token = GITHUB_TOKEN,
    { ip = '198.51.100.10', bunServer, path = '/v1/auth/broker' } = {},
  ) =>
    server.fetch(
      new Request(`https://additions.example${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': ip,
        },
        body: JSON.stringify({ access_token: token }),
      }),
      bunServer,
    );

  const installGitHub = (handler) => {
    restoreFetch?.();
    githubRequests = [];
    restoreFetch = installFakeFetch({
      intercepts: ['https://api.github.com'],
      received: [],
      handle: (req, url, body) => {
        githubRequests.push({
          method: req.method,
          path: url.pathname,
          authorization: req.headers.get('authorization'),
          accept: req.headers.get('accept'),
          userAgent: req.headers.get('user-agent'),
          body,
        });

        return handler(req, url, body);
      },
    });
  };

  const installProfiles = (profiles) =>
    installGitHub((req) => {
      const token = req.headers.get('authorization')?.replace(/^Bearer /, '');
      const profile = token ? profiles[token] : undefined;

      return profile
        ? Response.json(profile)
        : Response.json({ message: 'Bad credentials' }, { status: 401 });
    });

  const getDb = async () => (await server.tenantDatabases.ensure('default')).db;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sveltia-bun-broker-'));
  });

  afterEach(async () => {
    try {
      await server?.stop();
    } finally {
      restoreFetch?.();
      restoreFetch = null;
      githubRequests = [];
      rmSync(dataDir, { recursive: true, force: true });
      server = null;
    }
  });

  test('exchanges a GitHub token for a usable Additions session without a GitHub App', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_USERS_ENV]: JSON.stringify({ 4242: 'editor' }),
      }),
    );
    installProfiles({
      [GITHUB_TOKEN]: { id: 4242, login: 'Octocat', name: 'The Octocat' },
    });

    const response = await broker();
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).not.toContain(GITHUB_TOKEN);

    const body = JSON.parse(text);

    expect(body).toEqual({
      session_token: expect.any(String),
      user: expect.objectContaining({
        username: 'octocat',
        name: 'The Octocat',
        role: 'editor',
        disabled: false,
        must_change_password: false,
      }),
    });
    expect(githubRequests).toEqual([
      expect.objectContaining({
        method: 'GET',
        path: '/user',
        authorization: `Bearer ${GITHUB_TOKEN}`,
        accept: 'application/vnd.github+json',
        userAgent: 'sveltia-cms-additions',
      }),
    ]);

    const session = await send('GET', '/v1/auth/session', { token: body.session_token });

    expect(session.status).toBe(200);
    await expect(session.json()).resolves.toMatchObject({
      user: {
        username: 'octocat',
        name: 'The Octocat',
        role: 'editor',
        has_password: false,
      },
      git: null,
    });

    // Protected routes accept the broker session
    const locks = await send('GET', '/v1/locks', { token: body.session_token });

    expect(locks.status).toBe(200);
    await expect(locks.json()).resolves.toEqual({ locks: [] });

    const db = await getDb();
    const account = await db
      .selectFrom('provider_account')
      .selectAll()
      .where('provider', '=', 'github')
      .executeTakeFirstOrThrow();

    expect(account).toMatchObject({
      user_id: body.user.id,
      provider: 'github',
      external_id: '4242',
      login: 'Octocat',
    });
    expect(Number(account.first_signed_in_at)).toBeGreaterThan(0);

    const audit = await db.selectFrom('audit_log').selectAll().execute();

    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'auth.sign_in', actor_id: body.user.id });
    expect(JSON.parse(audit[0].meta)).toMatchObject({ method: 'broker', provisioned: true });
    expect(JSON.stringify(audit)).not.toContain(GITHUB_TOKEN);
  });

  test('creates a session usable only in the tenant it signed in to', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_USERS_ENV]: JSON.stringify({ 600: 'admin' }),
      }),
    );
    installProfiles({
      [GITHUB_TOKEN]: { id: 600, login: 'tenant-user', name: 'Tenant User' },
    });

    const created = await send('POST', '/v1/tenants', {
      body: { id: 'acme', name: 'Acme' },
      token: ADMIN_SECRET,
    });

    expect(created.status).toBe(201);

    const exchanged = await broker(GITHUB_TOKEN, { path: '/t/acme/v1/auth/broker' });

    expect(exchanged.status).toBe(200);

    const { session_token: token, user } = await exchanged.json();

    expect(user).toMatchObject({ username: 'tenant-user', role: 'admin' });
    expect((await send('GET', '/t/acme/v1/users', { token })).status).toBe(200);
    expect((await send('GET', '/v1/users', { token })).status).toBe(401);

    const acme = await getDb();
    const rootAccounts = await acme.selectFrom('provider_account').selectAll().execute();

    expect(rootAccounts).toEqual([]);
  });

  test('rejects invalid, unavailable and malformed GitHub token requests', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_DEFAULT_ROLE_ENV]: 'viewer',
      }),
    );
    installGitHub(() =>
      Response.json({ message: `Bad credentials for ${GITHUB_TOKEN}` }, { status: 401 }),
    );

    const invalid = await broker();
    const invalidText = await invalid.text();

    expect(invalid.status).toBe(401);
    expect(JSON.parse(invalidText)).toMatchObject({ error: { code: 'invalid_github_token' } });
    expect(invalidText).not.toContain(GITHUB_TOKEN);

    const malformed = await send('POST', '/v1/auth/broker', {
      body: { access_token: 'not a token' },
    });

    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } });
    expect(githubRequests).toHaveLength(1);

    installGitHub(() =>
      Response.json({ message: `GitHub failed for ${GITHUB_TOKEN}` }, { status: 500 }),
    );

    const unavailable = await broker(GITHUB_TOKEN, { ip: '198.51.100.11' });
    const unavailableText = await unavailable.text();

    expect(unavailable.status).toBe(502);
    expect(JSON.parse(unavailableText)).toMatchObject({
      error: { code: 'github_unavailable' },
    });
    expect(unavailableText).not.toContain(GITHUB_TOKEN);

    installGitHub(() => Promise.reject(new Error(`network error with ${GITHUB_TOKEN}`)));

    const network = await broker(GITHUB_TOKEN, { ip: '198.51.100.12' });
    const networkText = await network.text();

    expect(network.status).toBe(502);
    expect(JSON.parse(networkText)).toMatchObject({ error: { code: 'github_unavailable' } });
    expect(networkText).not.toContain(GITHUB_TOKEN);

    const db = await getDb();

    expect(await db.selectFrom('user').selectAll().execute()).toHaveLength(0);
    expect(await db.selectFrom('audit_log').selectAll().execute()).toHaveLength(0);
  });

  test('provisions unlisted accounts with the default role and maps listed roles', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_DEFAULT_ROLE_ENV]: 'viewer',
        [BROKER_AUTH_USERS_ENV]: JSON.stringify({
          200: 'admin',
          octocat: 'editor',
        }),
      }),
    );
    installProfiles({
      'token-boss': { id: 200, login: 'boss', name: 'Boss' },
      'token-octocat': { id: 201, login: 'Octocat', name: 'Octocat' },
      'token-viewer': { id: 202, login: 'viewer', name: 'Viewer' },
    });

    const boss = await (await broker('token-boss')).json();
    const octocat = await (await broker('token-octocat')).json();
    const viewerResponse = await broker('token-viewer');

    expect(boss.user).toMatchObject({ username: 'boss', role: 'admin' });
    expect(octocat.user).toMatchObject({
      username: 'octocat',
      name: 'Octocat',
      role: 'editor',
    });
    expect(viewerResponse.status).toBe(200);

    const viewer = await viewerResponse.json();

    expect(viewer.user).toMatchObject({ username: 'viewer', role: 'viewer' });

    // The mapped admin can administer users; the viewer cannot
    expect((await send('GET', '/v1/users', { token: boss.session_token })).status).toBe(200);
    expect((await send('GET', '/v1/users', { token: viewer.session_token })).status).toBe(403);
    expect((await send('GET', '/v1/builds', { token: viewer.session_token })).status).toBe(200);
    expect(
      (
        await send('PATCH', '/v1/builds', {
          token: viewer.session_token,
          body: { builds: [] },
        })
      ).status,
    ).toBe(403);
  });

  test('refuses unlisted GitHub accounts when no default role is configured', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_USERS_ENV]: JSON.stringify({ 200: 'admin' }),
      }),
    );
    installProfiles({
      'token-boss': { id: 200, login: 'boss', name: 'Boss' },
      'token-stranger': { id: 300, login: 'stranger', name: 'Stranger' },
    });

    expect((await broker('token-boss')).status).toBe(200);

    const stranger = await broker('token-stranger');
    const text = await stranger.text();

    expect(stranger.status).toBe(403);
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'not_invited' } });

    const db = await getDb();

    expect(await db.selectFrom('user').selectAll().execute()).toHaveLength(1);
  });

  test('bootstraps the first user as admin when enabled, then uses the default role', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_DEFAULT_ROLE_ENV]: 'viewer',
        [BROKER_AUTH_BOOTSTRAP_ADMIN_ENV]: 'true',
      }),
    );
    installProfiles({
      'token-owner': { id: 400, login: 'owner', name: 'Owner' },
      'token-guest': { id: 401, login: 'guest', name: 'Guest' },
    });

    const owner = await (await broker('token-owner')).json();
    const guest = await (await broker('token-guest')).json();

    expect(owner.user).toMatchObject({ username: 'owner', role: 'admin' });
    expect(guest.user).toMatchObject({ username: 'guest', role: 'viewer' });
    expect((await send('GET', '/v1/users', { token: owner.session_token })).status).toBe(200);
    expect((await send('GET', '/v1/users', { token: guest.session_token })).status).toBe(403);
  });

  test('applies role changes and rejects disabled users on the next exchange', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_USERS_ENV]: JSON.stringify({ 900: 'admin', 901: 'editor' }),
      }),
    );
    installProfiles({
      'token-admin': { id: 900, login: 'admin', name: 'Admin' },
      'token-editor': { id: 901, login: 'editor', name: 'Editor' },
    });

    const admin = await (await broker('token-admin')).json();
    const editor = await (await broker('token-editor')).json();

    expect(admin.user.role).toBe('admin');
    expect(editor.user.role).toBe('editor');

    const demoted = await send('PATCH', `/v1/users/${editor.user.id}`, {
      token: admin.session_token,
      body: { role: 'viewer' },
    });

    expect(demoted.status).toBe(200);

    const nextExchange = await (await broker('token-editor')).json();

    expect(nextExchange.user).toMatchObject({ role: 'viewer' });
    expect(
      (
        await send('PATCH', '/v1/builds', {
          token: nextExchange.session_token,
          body: { builds: [] },
        })
      ).status,
    ).toBe(403);

    const disabled = await send('PATCH', `/v1/users/${editor.user.id}`, {
      token: admin.session_token,
      body: { disabled: true },
    });

    expect(disabled.status).toBe(200);

    const rejected = await broker('token-editor');
    const rejectedText = await rejected.text();

    expect(rejected.status).toBe(403);
    expect(JSON.parse(rejectedText)).toMatchObject({ error: { code: 'user_disabled' } });
    expect(rejectedText).not.toContain('token-editor');

    expect(
      (await send('GET', '/v1/auth/session', { token: nextExchange.session_token })).status,
    ).toBe(401);
  });

  test('can be disabled when not configured or misconfigured', async () => {
    createTestServer();
    installProfiles({ [GITHUB_TOKEN]: { id: 1, login: 'octocat' } });

    const disabled = await broker();

    expect(disabled.status).toBe(404);
    await expect(disabled.json()).resolves.toMatchObject({
      error: { code: 'broker_auth_disabled' },
    });
    expect(githubRequests).toEqual([]);

    await server.stop();
    server = null;
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_USERS_ENV]: '{',
      }),
    );

    const misconfigured = await broker();

    expect(misconfigured.status).toBe(503);
    await expect(misconfigured.json()).resolves.toMatchObject({
      error: { code: 'broker_auth_misconfigured' },
    });
    expect(githubRequests).toEqual([]);
  });

  test('requires HTTPS, trusting forwarded protocol only from a loopback proxy', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_DEFAULT_ROLE_ENV]: 'viewer',
      }),
    );
    installProfiles({ [GITHUB_TOKEN]: { id: 500, login: 'secure', name: 'Secure' } });

    const insecure = await server.fetch(
      new Request('http://additions.example/v1/auth/broker', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_token: GITHUB_TOKEN }),
      }),
    );

    expect(insecure.status).toBe(403);
    await expect(insecure.json()).resolves.toMatchObject({ error: { code: 'https_required' } });
    expect(githubRequests).toEqual([]);

    // A direct client’s forwarding header is ignored
    const direct = await server.fetch(
      new Request('http://additions.example/v1/auth/broker', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ access_token: GITHUB_TOKEN }),
      }),
      { requestIP: () => ({ address: '198.51.100.30' }) },
    );

    expect(direct.status).toBe(403);
    expect(githubRequests).toEqual([]);

    // A loopback reverse proxy such as Caddy terminates TLS for the service
    const proxied = await server.fetch(
      new Request('http://additions.example/v1/auth/broker', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ access_token: GITHUB_TOKEN }),
      }),
      { requestIP: () => ({ address: '127.0.0.1' }) },
    );

    expect(proxied.status).toBe(200);
    await expect(proxied.json()).resolves.toMatchObject({
      user: { username: 'secure', role: 'viewer' },
    });
    expect(githubRequests).toHaveLength(1);
  });

  test('rate-limits broker attempts per client', async () => {
    createTestServer(
      enabledEnv({
        [BROKER_AUTH_DEFAULT_ROLE_ENV]: 'viewer',
      }),
    );
    installGitHub(() => Response.json({ message: 'Bad credentials' }, { status: 401 }));

    const responses = await Promise.all(
      Array.from({ length: 30 }, () => broker(GITHUB_TOKEN, { ip: '198.51.100.20' })),
    );

    expect(responses.every(({ status }) => status === 401)).toBe(true);
    expect(githubRequests).toHaveLength(30);

    const blocked = await broker(GITHUB_TOKEN, { ip: '198.51.100.20' });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    await expect(blocked.json()).resolves.toMatchObject({
      error: { code: 'too_many_attempts' },
    });
    expect(githubRequests).toHaveLength(30);

    const otherClient = await broker(GITHUB_TOKEN, { ip: '198.51.100.21' });

    expect(otherClient.status).toBe(401);
    expect(githubRequests).toHaveLength(31);
  });
});
