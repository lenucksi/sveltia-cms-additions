import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { listBuildRows, putBuildRows } from '../../core/store/builds.js';
import { installFakeFetch } from '../../test/fake-fetch.js';

import { TENANT_KEY } from './platform.js';
import { GITHUB_REBUILD_TARGETS_ENV, GITHUB_REBUILD_TOKEN_ENV } from './rebuild.js';
import { createBunServer } from './server.js';

const ADMIN_SECRET = 'test-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const TOKEN = 'test-rebuild-token-0123456789abcdef';
const START = Date.parse('2026-01-01T12:00:00Z');
const MINUTE = 60 * 1000;
const DEFAULT_TARGETS = JSON.stringify({ default: { repository: 'acme/site' } });
const TENANT_ENV = { ADMIN_SECRET, [TENANT_KEY]: 'default' };

/** @type {string} */
let dataDir;
/** @type {ReturnType<typeof createBunServer> | null} */
let server = null;
/** @type {(() => void) | null} */
let restoreFetch = null;
/** @type {ReturnType<typeof vi.spyOn>} */
let warnSpy;
/** @type {ReturnType<typeof vi.spyOn>} */
let errorSpy;

/**
 * Create a server for the test.
 * @param {Record<string, string | undefined>} [overrides] Environment changes.
 * @returns {ReturnType<typeof createBunServer>} Server.
 */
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

/**
 * Store a scheduled rebuild directly for a tenant.
 * @param {string} tenant Tenant ID.
 * @param {string} key Entry key.
 * @param {number} buildAt When to rebuild.
 * @returns {Promise<void>}
 */
const putBuild = async (tenant, key, buildAt) => {
  const { db } = await /** @type {ReturnType<typeof createBunServer>} */ (
    server
  ).tenantDatabases.ensure(tenant);

  await putBuildRows(db, [{ entry_key: key, build_at: buildAt, updated_at: START }]);
};

/**
 * List a tenant’s scheduled rebuilds.
 * @param {string} tenant Tenant ID.
 * @returns {Promise<Array<Record<string, any>>>} Builds.
 */
const listBuilds = async (tenant) => {
  const { db } = await /** @type {ReturnType<typeof createBunServer>} */ (
    server
  ).tenantDatabases.ensure(tenant);

  return listBuildRows(db);
};

/**
 * Install a fake GitHub API and record the dispatch requests.
 * @param {(request: Request, url: URL, body: any) => Response | Promise<Response>} [handle]
 * Handler; answers 204 by default.
 * @returns {Array<{ method: string, path: string, authorization: string | null, body: any }>}
 * Requests.
 */
const installGitHub = (handle = () => new Response(null, { status: 204 })) => {
  /** @type {Array<{ method: string, path: string, authorization: string | null, body: any }>} */
  const requests = [];

  restoreFetch = installFakeFetch({
    intercepts: ['https://api.github.com'],
    received: [],
    handle: async (request, url, body) => {
      requests.push({
        method: request.method,
        path: url.pathname,
        authorization: request.headers.get('authorization'),
        body,
      });

      return handle(request, url, body);
    },
  });

  return requests;
};

/**
 * Get all warning messages logged by the test.
 * @returns {string} Messages.
 */
const getWarnings = () => warnSpy.mock.calls.map(([message]) => String(message)).join('\n');

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  dataDir = mkdtempSync(join(tmpdir(), 'sveltia-bun-scheduler-'));
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  try {
    await server?.stop();
  } finally {
    restoreFetch?.();
    restoreFetch = null;
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
    server = null;
  }
});

describe('Bun scheduler', () => {
  test('runs pending jobs at startup and dispatches a due rebuild', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS,
    });
    const requests = installGitHub();

    await putBuild('default', 'posts/due@main', START);

    await server?.scheduler.start();
    await server?.scheduler.waitForIdle();

    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/repos/acme/site/actions/workflows/deploy.yml/dispatches',
        authorization: `Bearer ${TOKEN}`,
        body: { ref: 'main' },
      },
    ]);
    await expect(listBuilds('default')).resolves.toEqual([]);
    expect(server?.scheduler.getNextDueAt()).toBeNull();
    expect(getWarnings()).not.toContain(TOKEN);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('waits for a future rebuild and honors an earlier wakeAt()', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS,
    });
    const requests = installGitHub();

    await server?.scheduler.start();
    expect(server?.scheduler.getNextDueAt()).toBeNull();

    await putBuild('default', 'posts/later@main', START + 2 * MINUTE);
    await server?.platform.scheduler.wakeAt(TENANT_ENV, START + 2 * MINUTE);
    expect(server?.scheduler.getNextDueAt()).toBe(START + 2 * MINUTE);

    // A wake-up for an earlier time moves the timer forward
    await putBuild('default', 'posts/earlier@main', START + MINUTE);
    await server?.platform.scheduler.wakeAt(TENANT_ENV, START + MINUTE);
    expect(server?.scheduler.getNextDueAt()).toBe(START + MINUTE);

    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    await server?.scheduler.waitForIdle();
    expect(requests).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await server?.scheduler.waitForIdle();
    expect(requests).toHaveLength(1);
    expect(await listBuilds('default')).toEqual([
      expect.objectContaining({ entry_key: 'posts/later@main' }),
    ]);
    expect(server?.scheduler.getNextDueAt()).toBe(START + 2 * MINUTE);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await server?.scheduler.waitForIdle();
    expect(requests).toHaveLength(2);
    await expect(listBuilds('default')).resolves.toEqual([]);
    expect(server?.scheduler.getNextDueAt()).toBeNull();
    expect(getWarnings()).not.toContain(TOKEN);
  });

  test('keeps tenants separate and dispatches each to its repository', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: JSON.stringify({
        default: { repository: 'acme/site' },
        acme: { repository: 'acme/other', workflow: 'stage.yml', ref: 'stage' },
      }),
    });
    const requests = installGitHub();

    server?.registry.addTenant({
      id: 'acme',
      name: 'Acme',
      created_at: new Date(START).toISOString(),
    });

    await putBuild('default', 'posts/main@main', START + MINUTE);
    await putBuild('acme', 'posts/other@stage', START + 2 * MINUTE);

    await server?.scheduler.start();
    expect(requests).toEqual([]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await server?.scheduler.waitForIdle();

    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/repos/acme/site/actions/workflows/deploy.yml/dispatches',
        authorization: `Bearer ${TOKEN}`,
        body: { ref: 'main' },
      },
    ]);
    await expect(listBuilds('default')).resolves.toEqual([]);
    await expect(listBuilds('acme')).resolves.toHaveLength(1);
    expect(server?.scheduler.getNextDueAt()).toBe(START + 2 * MINUTE);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await server?.scheduler.waitForIdle();

    expect(requests).toEqual([
      expect.objectContaining({ path: '/repos/acme/site/actions/workflows/deploy.yml/dispatches' }),
      {
        method: 'POST',
        path: '/repos/acme/other/actions/workflows/stage.yml/dispatches',
        authorization: `Bearer ${TOKEN}`,
        body: { ref: 'stage' },
      },
    ]);
    await expect(listBuilds('acme')).resolves.toEqual([]);
  });

  test('logs a failed dispatch without the token, then retries it', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS,
    });

    let calls = 0;
    const requests = installGitHub(() => {
      calls += 1;

      return calls === 1
        ? Response.json({ message: 'Bad credentials' }, { status: 401 })
        : new Response(null, { status: 204 });
    });

    await putBuild('default', 'posts/due@main', START);

    await server?.scheduler.start();
    await server?.scheduler.waitForIdle();

    expect(requests).toHaveLength(1);
    expect(getWarnings()).toContain('acme/site');
    expect(getWarnings()).toContain('401');
    expect(getWarnings()).not.toContain(TOKEN);
    await expect(listBuilds('default')).resolves.toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();

    const retryAt = /** @type {number} */ (server?.scheduler.getNextDueAt());

    expect(retryAt).toBeGreaterThan(START);

    await vi.advanceTimersByTimeAsync(retryAt - START);
    await server?.scheduler.waitForIdle();

    expect(requests).toHaveLength(2);
    await expect(listBuilds('default')).resolves.toEqual([]);
    expect(getWarnings()).not.toContain(TOKEN);
  });

  test('redacts the token from a dispatch error it logs', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS,
    });
    installGitHub(() => Promise.reject(new Error(`Connection failed with Bearer ${TOKEN}`)));

    await putBuild('default', 'posts/due@main', START);

    await server?.scheduler.start();
    await server?.scheduler.waitForIdle();

    expect(getWarnings()).toContain('[redacted]');
    expect(getWarnings()).not.toContain(TOKEN);
    await expect(listBuilds('default')).resolves.toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    [
      'without a token',
      { [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS },
      GITHUB_REBUILD_TOKEN_ENV,
    ],
    [
      'without a target',
      {
        [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
        [GITHUB_REBUILD_TARGETS_ENV]: JSON.stringify({
          acme: { repository: 'acme/other' },
        }),
      },
      GITHUB_REBUILD_TARGETS_ENV,
    ],
  ])('disables rebuild dispatch %s with a clear log', async (_label, overrides, expected) => {
    createTestServer(overrides);
    const requests = installGitHub();

    await putBuild('default', 'posts/due@main', START);

    await server?.scheduler.start();
    await server?.scheduler.waitForIdle();

    expect(requests).toEqual([]);
    expect(getWarnings()).toContain(expected);
    expect(getWarnings()).toContain('default');
    expect(getWarnings()).not.toContain(TOKEN);
    await expect(listBuilds('default')).resolves.toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('keeps a wake-up requested while jobs run', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS,
    });

    /**
     * Release the first job.
     * @type {() => void}
     */
    let releaseFirst = () => {};
    const firstGate = new Promise((resolve) => {
      releaseFirst = () => {
        resolve(undefined);
      };
    });
    /**
     * Notify that the first job started.
     * @type {() => void}
     */
    let notifyFirst = () => {};
    const firstStarted = new Promise((resolve) => {
      notifyFirst = () => {
        resolve(undefined);
      };
    });
    let calls = 0;

    const requests = installGitHub(async () => {
      calls += 1;

      if (calls === 1) {
        notifyFirst();
        await firstGate;
      }

      return new Response(null, { status: 204 });
    });

    await putBuild('default', 'posts/first@main', START);

    const startPromise = server?.scheduler.start();

    await firstStarted;

    // A later rebuild is scheduled and its wake-up arrives while the first dispatch is in flight
    await putBuild('default', 'posts/second@main', START + 30 * 1000);
    await server?.platform.scheduler.wakeAt(TENANT_ENV, START + 30 * 1000);
    releaseFirst();
    await startPromise;
    await server?.scheduler.waitForIdle();

    expect(requests).toHaveLength(1);
    expect(server?.scheduler.getNextDueAt()).toBe(START + 30 * 1000);

    await vi.advanceTimersByTimeAsync(30 * 1000);
    await server?.scheduler.waitForIdle();

    expect(requests).toHaveLength(2);
    await expect(listBuilds('default')).resolves.toEqual([]);
  });

  test('clears the pending timer on shutdown', async () => {
    createTestServer({
      [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
      [GITHUB_REBUILD_TARGETS_ENV]: DEFAULT_TARGETS,
    });
    const requests = installGitHub();

    await putBuild('default', 'posts/later@main', START + MINUTE);
    await server?.scheduler.start();
    expect(server?.scheduler.getNextDueAt()).toBe(START + MINUTE);

    await server?.stop();

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(requests).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
