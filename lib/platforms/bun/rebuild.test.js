import { afterEach, describe, expect, test } from 'vitest';

import { installFakeFetch } from '../../test/fake-fetch.js';

import {
  createGithubRebuildDispatcher,
  GITHUB_REBUILD_TARGETS_ENV,
  GITHUB_REBUILD_TOKEN_ENV,
  parseRebuildTargets,
} from './rebuild.js';

const TOKEN = 'test-rebuild-token-0123456789abcdef';
const TARGETS = {
  default: { repository: 'acme/site' },
  acme: { repository: 'acme/other', workflow: 'stage.yml', ref: 'stage' },
};

/** @type {(() => void) | null} */
let restore = null;

/**
 * Get an environment with a token and targets.
 * @param {Record<string, string | undefined>} [overrides] Changes.
 * @returns {Record<string, string | undefined>} Environment.
 */
const envWith = (overrides = {}) => ({
  [GITHUB_REBUILD_TOKEN_ENV]: TOKEN,
  [GITHUB_REBUILD_TARGETS_ENV]: JSON.stringify(TARGETS),
  ...overrides,
});

/**
 * Create a logger that records warnings.
 * @returns {{ warnings: string[], logger: { warn: (message: string) => void } }} Logger.
 */
const createLogger = () => {
  /** @type {string[]} */
  const warnings = [];

  return {
    warnings,
    logger: {
      warn: (message) => {
        warnings.push(String(message));
      },
    },
  };
};

afterEach(() => {
  restore?.();
  restore = null;
});

describe('parseRebuildTargets()', () => {
  test('reads per-tenant targets and their defaults', () => {
    const targets = parseRebuildTargets(envWith());

    expect(targets.get('default')).toEqual({
      repository: 'acme/site',
      workflow: 'deploy.yml',
      ref: 'main',
    });
    expect(targets.get('acme')).toEqual({
      repository: 'acme/other',
      workflow: 'stage.yml',
      ref: 'stage',
    });
  });

  test('treats an empty value as no targets', () => {
    expect(parseRebuildTargets({})).toEqual(new Map());
    expect(parseRebuildTargets({ [GITHUB_REBUILD_TARGETS_ENV]: '' })).toEqual(new Map());
  });

  test.each([
    ['{', 'valid JSON'],
    ['[]', 'JSON object'],
    [JSON.stringify({ default: { repository: 'not a repo' } }), 'owner/name'],
    [JSON.stringify({ default: { repository: '../site' } }), 'owner/name'],
    [JSON.stringify({ default: { repository: 'acme/site', workflow: '../deploy' } }), 'workflow'],
    [JSON.stringify({ default: { repository: 'acme/site', workflow: '..' } }), 'workflow'],
    [JSON.stringify({ default: { repository: 'acme/site', ref: 'main branch' } }), 'ref'],
  ])('refuses invalid configuration %s', (raw, message) => {
    expect(() => parseRebuildTargets({ [GITHUB_REBUILD_TARGETS_ENV]: raw })).toThrow(message);
  });
});

describe('GitHub rebuild dispatch', () => {
  test('dispatches the configured workflow with the token and ref', async () => {
    /** @type {any[]} */
    const calls = [];
    /** @type {Record<string, any>} */
    let received = {};

    restore = installFakeFetch({
      intercepts: ['https://api.github.com'],
      received: [],
      handle: (request, url, body) => {
        calls.push(`${request.method} ${url.pathname}`);
        received = {
          method: request.method,
          authorization: request.headers.get('authorization'),
          accept: request.headers.get('accept'),
          body,
        };

        return new Response(null, { status: 204 });
      },
    });

    const { warnings, logger } = createLogger();
    const dispatcher = createGithubRebuildDispatcher({ env: envWith(), logger });

    await expect(dispatcher.dispatch('acme')).resolves.toBe(true);
    expect(calls).toEqual(['POST /repos/acme/other/actions/workflows/stage.yml/dispatches']);
    expect(received).toEqual({
      method: 'POST',
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      body: { ref: 'stage' },
    });
    expect(warnings).toEqual([]);
  });

  test('logs a failed dispatch without the token', async () => {
    restore = installFakeFetch({
      intercepts: ['https://api.github.com'],
      received: [],
      handle: () => Response.json({ message: 'Bad credentials' }, { status: 401 }),
    });

    const { warnings, logger } = createLogger();
    const dispatcher = createGithubRebuildDispatcher({ env: envWith(), logger });

    await expect(dispatcher.dispatch('default')).resolves.toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('acme/site');
    expect(warnings[0]).toContain('deploy.yml@main');
    expect(warnings[0]).toContain('401');
    expect(warnings[0]).not.toContain(TOKEN);
  });

  test('redacts the token from a network error before logging it', async () => {
    restore = installFakeFetch({
      intercepts: ['https://api.github.com'],
      received: [],
      handle: () => Promise.reject(new Error(`Connection failed with Bearer ${TOKEN}`)),
    });

    const { warnings, logger } = createLogger();
    const dispatcher = createGithubRebuildDispatcher({ env: envWith(), logger });

    await expect(dispatcher.dispatch('default')).resolves.toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('[redacted]');
    expect(warnings[0]).not.toContain(TOKEN);
  });

  test('is disabled without a token and logs why', async () => {
    /** @type {string[]} */
    const calls = [];

    restore = installFakeFetch({
      intercepts: ['https://api.github.com'],
      received: calls,
      handle: () => new Response(null, { status: 204 }),
    });

    const { warnings, logger } = createLogger();
    const dispatcher = createGithubRebuildDispatcher({
      env: envWith({ [GITHUB_REBUILD_TOKEN_ENV]: undefined }),
      logger,
    });

    await expect(dispatcher.dispatch('default')).resolves.toBeNull();
    expect(calls).toEqual([]);
    expect(warnings[0]).toContain(GITHUB_REBUILD_TOKEN_ENV);
    expect(warnings[0]).not.toContain(TOKEN);
  });

  test('is disabled without a target and logs why', async () => {
    const { warnings, logger } = createLogger();
    const dispatcher = createGithubRebuildDispatcher({
      env: envWith({ [GITHUB_REBUILD_TARGETS_ENV]: JSON.stringify({ acme: TARGETS.acme }) }),
      logger,
    });

    await expect(dispatcher.dispatch('default')).resolves.toBeNull();
    expect(warnings[0]).toContain('default');
    expect(warnings[0]).toContain(GITHUB_REBUILD_TARGETS_ENV);
    expect(warnings[0]).not.toContain(TOKEN);
  });

  test('is disabled with invalid configuration and logs why', async () => {
    const { warnings, logger } = createLogger();
    const dispatcher = createGithubRebuildDispatcher({
      env: envWith({ [GITHUB_REBUILD_TARGETS_ENV]: '{' }),
      logger,
    });

    await expect(dispatcher.dispatch('default')).resolves.toBeNull();
    expect(warnings[0]).toContain(GITHUB_REBUILD_TARGETS_ENV);
    expect(warnings[0]).toContain('valid JSON');
    expect(warnings[0]).not.toContain(TOKEN);
  });
});
