// cSpell:ignore nosniff
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { createAdmin, request, resetState, signIn } from '../../test/helpers.js';

import { AdditionsDurableObject } from './durable-object.js';
import { getServiceToken, isServiceToken, SERVICE_TOKEN_HEADER } from './service-token.js';
import { DEFAULT_TENANT, getRegistryObject, getTenantObject, TENANT_HEADER } from './tenants.js';

import worker from './index.js';

/**
 * Methods the runtime calls itself, and refuses to call for another Worker, and `fetch()`, which
 * is tested on its own.
 */
const RUNTIME_METHODS = [
  'constructor',
  'fetch',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
];

/**
 * Everything else on the prototype, which any Worker in the account can call.
 */
const PUBLIC_METHODS = Object.getOwnPropertyNames(AdditionsDurableObject.prototype).filter(
  (name) => !RUNTIME_METHODS.includes(name),
);

/**
 * Call a method the way another Worker in the account can: with a stub, and arguments of its own.
 * @param {any} stub Instance.
 * @param {string} method Method name.
 * @param {any[]} args Arguments.
 * @returns {Promise<any>} Result.
 */
const call = async (stub, method, args) => stub[method](...args);

beforeEach(resetState);

describe('service token', () => {
  test('is derived from the admin secret, without giving it away', async () => {
    const token = await getServiceToken({ ADMIN_SECRET: 'a' });

    expect(token).toMatch(/^[\w-]{43}$/);
    await expect(getServiceToken({ ADMIN_SECRET: 'a' })).resolves.toBe(token);
    await expect(getServiceToken({ ADMIN_SECRET: 'b' })).resolves.not.toBe(token);
  });

  test('is only accepted as it is', async () => {
    const token = await getServiceToken(env);

    await expect(isServiceToken(env, token)).resolves.toBe(true);
    await expect(isServiceToken({ ADMIN_SECRET: 'other' }, token)).resolves.toBe(false);
    await expect(isServiceToken(env, `${token}a`)).resolves.toBe(false);
    await expect(isServiceToken(env, env.ADMIN_SECRET)).resolves.toBe(false);
    await expect(isServiceToken(env, '')).resolves.toBe(false);
    await expect(isServiceToken(env, null)).resolves.toBe(false);
    await expect(isServiceToken(env, { toString: () => token })).resolves.toBe(false);
  });

  test.each([undefined, ''])('doesn’t exist without the admin secret: %j', async (secret) => {
    await expect(getServiceToken({ ADMIN_SECRET: secret })).rejects.toThrow('not set');
    await expect(isServiceToken({ ADMIN_SECRET: secret }, undefined)).resolves.toBe(false);
    await expect(isServiceToken({ ADMIN_SECRET: secret }, '')).resolves.toBe(false);
  });
});

describe('another Worker in the account', () => {
  test('finds the methods that take the token, and no other', () => {
    expect(PUBLIC_METHODS.toSorted()).toEqual([
      'addTenant',
      'consumeRateLimit',
      'createTenant',
      'deleteTenant',
      'hasTenant',
      'listTenants',
      'listsTenant',
      'refundRateLimit',
      'removeTenant',
      'updateTenant',
    ]);
  });

  test.each(PUBLIC_METHODS)('can’t call %s()', async (method) => {
    const stubs = [getTenantObject(env, DEFAULT_TENANT), getRegistryObject(env)];
    const tenant = { id: 'evil', name: 'Evil', created_at: '' };

    await Promise.all(
      stubs.flatMap((stub) =>
        [[], ['nope'], [tenant], ['nope', tenant]].map((args) =>
          expect(call(stub, method, args)).rejects.toThrow('Only the service itself'),
        ),
      ),
    );
  });

  test('can’t delete a site', async () => {
    const { prehash } = await createAdmin();

    await expect(call(getTenantObject(env, DEFAULT_TENANT), 'deleteTenant', [])).rejects.toThrow();
    await expect(signIn('admin', prehash)).resolves.toEqual(expect.any(String));
  });

  test('can’t send requests with headers of its own', async () => {
    const stub = getTenantObject(env, DEFAULT_TENANT);

    const send = (/** @type {Record<string, string>} */ headers) =>
      stub.fetch('https://additions.example/version', {
        headers: { [TENANT_HEADER]: DEFAULT_TENANT, ...headers },
      });

    const responses = await Promise.all([send({}), send({ [SERVICE_TOKEN_HEADER]: 'nope' })]);

    await Promise.all(
      responses.map(async (response) => {
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
          error: { code: 'not_from_service' },
        });
      }),
    );

    const allowed = await send({ [SERVICE_TOKEN_HEADER]: await getServiceToken(env) });

    expect(allowed.status).toBe(200);
    await allowed.text();
  });
});

describe('the Worker', () => {
  test('replaces a token sent by a client', async () => {
    const response = await request('/version', { headers: { [SERVICE_TOKEN_HEADER]: 'nope' } });

    expect(response.status).toBe(200);
  });

  test('says so when the admin secret isn’t set, to any origin', async () => {
    const objects = { get: vi.fn(), idFromName: vi.fn() };
    const origin = 'https://cms.example';

    /**
     * Send a request to a Worker without the secret.
     * @param {string} path Path.
     * @param {string} [method] Method.
     * @returns {Promise<Response>} Response.
     */
    const send = (path, method = 'GET') =>
      worker.fetch(
        new Request(`https://additions.example${path}`, { method, headers: { Origin: origin } }),
        { DURABLE_OBJECT: objects },
        /** @type {any} */ ({}),
      );

    await Promise.all(
      ['/', '/version', '/v1/auth/session', '/t/acme/version', '/v1/tenants'].map(async (path) => {
        const response = await send(path);

        expect(response.status).toBe(503);
        expect(response.headers.get('access-control-allow-origin')).toBe(origin);
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        await expect(response.json()).resolves.toMatchObject({
          error: { code: 'admin_secret_missing' },
        });
      }),
    );

    const preflight = await send('/v1/auth/sign-in', 'OPTIONS');

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    expect(objects.get).not.toHaveBeenCalled();
  });
});
