import { getRequestClientKey } from '../admin-secret.js';
import { logAudit } from '../audit.js';
import { createSessionToken } from '../auth/flows.js';
import { getAuth, getInternalAdapter } from '../auth/index.js';
import { loadSession } from '../auth/session.js';
import {
  claimProviderAccountForNewUser,
  countActiveAdmins,
  createUniqueUsername,
  createUser,
  findUserById,
  getUserDisabledError,
  toPublicUser,
} from '../auth/users.js';
import { getBrokerAuthConfig, getBrokerRoleForProfile, verifyGitHubToken } from '../broker-auth.js';
import { readJson } from '../http/body.js';
import { HttpError } from '../http/errors.js';
import { consumeRateLimits } from '../rate-limit.js';
import {
  findProviderAccountRow,
  markProviderSignedIn,
  updateProviderLogin,
} from '../store/provider-accounts.js';
import { deletePasswordAccount } from '../store/users.js';
import { hasControlCharacters, toSingleLineName } from '../text.js';

/**
 * @import { Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Rate limit on broker sign-in attempts, per client.
 */
export const BROKER_AUTH_LIMIT = { limit: 30, windowSeconds: 600 };

/**
 * Longest GitHub token accepted, well above a user token’s length.
 */
const MAX_TOKEN_LENGTH = 4096;

/**
 * Register the broker sign-in endpoint, which exchanges a GitHub user access token from the CMS’s
 * OAuth broker for a normal Additions session. No GitHub App or second login is needed.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerBrokerAuthRoutes = (app, platform) => {
  app.post('/v1/auth/broker', async (c) => {
    const config = getBrokerAuthConfig(c.env);

    if (!config) {
      throw new HttpError(404, 'broker_auth_disabled', 'Broker authentication isn’t configured.');
    }

    if (new URL(c.req.url).protocol !== 'https:') {
      throw new HttpError(403, 'https_required', 'Broker sign-in requires HTTPS.');
    }

    const provider = c.get('gitProvider');

    if (provider.id !== 'github') {
      throw new HttpError(
        409,
        'broker_provider_unsupported',
        'Broker authentication only works with the GitHub provider.',
      );
    }

    await consumeRateLimits(platform, c.env, [
      {
        key: `broker_auth:client:${getRequestClientKey(c)}`,
        ...BROKER_AUTH_LIMIT,
      },
    ]);

    const body = await readJson(c);
    const token = body.access_token;

    if (
      typeof token !== 'string' ||
      !token ||
      token.length > MAX_TOKEN_LENGTH ||
      hasControlCharacters(token) ||
      /\s/.test(token)
    ) {
      throw new HttpError(400, 'invalid_request', 'A GitHub access token is required.');
    }

    const profile = await verifyGitHubToken(token);
    const role = getBrokerRoleForProfile(config, profile);

    if (!role) {
      throw new HttpError(403, 'not_invited', 'This GitHub account isn’t invited.');
    }

    const db = c.get('db');
    const account = await findProviderAccountRow(db, provider.id, { externalId: profile.id });
    let user = account ? await findUserById(db, account.user_id) : null;

    if (account && !user) {
      throw new HttpError(403, 'not_invited', 'This GitHub account isn’t invited.');
    }

    if (user?.banned) {
      throw getUserDisabledError();
    }

    const auth = await getAuth(c, platform);
    let provisioned = false;

    if (!user) {
      const assignedRole =
        config.bootstrapAdmin && (await countActiveAdmins(db)) === 0 ? 'admin' : role;
      const name = toSingleLineName(profile.name).slice(0, 100).trim() || profile.login;

      user = await createUser(auth, {
        username: await createUniqueUsername(db, profile.login),
        name,
        role: assignedRole,
        mustChangePassword: false,
      });
      await claimProviderAccountForNewUser(auth, db, provider, {
        userId: user.id,
        externalId: profile.id,
        login: profile.login,
      });
      await markProviderSignedIn(db, provider.id, user.id);
      provisioned = true;
    } else {
      if (account?.login !== profile.login) {
        await updateProviderLogin(db, provider.id, user.id, profile.login);
      }

      await markProviderSignedIn(db, provider.id, user.id);

      // A temporary password an admin made up isn’t needed once someone signs in with GitHub
      if (user.mustChangePassword) {
        const internalAdapter = await getInternalAdapter(c, platform);

        await deletePasswordAccount(db, user.id);
        await internalAdapter.updateUser(user.id, { mustChangePassword: false });
      }
    }

    const current = await findUserById(db, user.id);

    if (!current || current.banned) {
      throw getUserDisabledError();
    }

    const created = await createSessionToken(auth, current.id);
    const sessionToken = created.token;

    try {
      await loadSession(c, platform, `Bearer ${sessionToken}`);
    } catch (error) {
      await (await auth.$context).internalAdapter.deleteSession(created.session.token);

      throw error;
    }

    await logAudit(db, {
      action: 'auth.sign_in',
      actorId: current.id,
      meta: { method: 'broker', ...(provisioned ? { provisioned: true } : {}) },
    });

    return c.json({
      session_token: sessionToken,
      user: toPublicUser(current),
    });
  });
};
