import { errorResponse } from '../../core/http/errors.js';
import {
  GRACE_PERIOD,
  handleLockMessage,
  isSessionActive,
  listEndedClients,
  listLocks,
  MAX_MESSAGE_SIZE,
  orphanDeadLocks,
  orphanLocks,
  redeemTicket,
} from '../../core/locks.js';
import { handlePresenceMessage, listPresence, listViewers } from '../../core/presence.js';

import { getTenantId, REQUEST_CONTEXT_KEY } from './tenant-env.js';

/**
 * The live updates of the Bun platform: a native WebSocket per CMS tab, through which the tab
 * takes and releases entry locks and says which entries it has open. Connections are kept per
 * tenant, so broadcasts and disconnects never leave a tenant.
 * @import { LockClient } from '../../core/locks.js';
 * @import { PresenceClient } from '../../core/presence.js';
 * @import { Database } from '../../types.js';
 */

/**
 * A connection, as kept by the realtime adapter and passed to Bun as `ws.data`. It holds only
 * serializable fields, which core presence checks size, so runtime handles stay in a WeakMap.
 * @typedef {PresenceClient & { tenant: string, sessionId: string, closed: boolean,
 * windowStart: number, messages: number }} BunSocketClient
 */

/**
 * Handles of a connection, which aren’t serialized with its client.
 * @typedef {object} SocketRuntime
 * @property {any} ws Bun WebSocket, once open.
 * @property {Promise<void>} queue Message queue, to handle messages in order.
 * @property {Record<string, any> | undefined} snapshot Snapshot to send when the socket opens.
 * @property {boolean} closedHandled Whether closing was already handled.
 */

/**
 * Messages a lock connection may send per {@link MESSAGE_WINDOW}, beyond which it’s closed.
 */
const MESSAGE_LIMIT = 60;

/**
 * Window of the per-connection message limit.
 */
const MESSAGE_WINDOW = 10 * 1000;

/**
 * Close code for a connection that broke the rules, e.g. by sending too many messages.
 */
const POLICY_VIOLATION = 1008;

/**
 * Lock connections a user may keep open at once, one for each CMS tab.
 */
const MAX_CONNECTIONS_PER_USER = 10;

/**
 * Least time between two checks for connections whose session has ended, made before a broadcast.
 */
export const SWEEP_INTERVAL = 60 * 1000;

/**
 * State kept for a tenant’s connections.
 * @typedef {object} TenantSockets
 * @property {Set<BunSocketClient>} connections Open connections.
 * @property {number} lastSweep When connections were last checked.
 * @property {string[] | undefined} queue Messages waiting for a sweep.
 * @property {Promise<void>} sweeping The sweep in progress.
 */

/**
 * Handlers Bun calls for a WebSocket.
 * @typedef {object} BunWebSocketHandlers
 * @property {number} maxPayloadLength Largest message accepted.
 * @property {(ws: any) => void} open Called when a connection opens.
 * @property {(ws: any, data: string | ArrayBuffer) => Promise<void>} message Called for a message.
 * @property {(ws: any, code?: number, reason?: string) => void} close Called when one closes.
 * @property {(ws: any, error?: unknown) => void} error Called on an error.
 */

/**
 * Send a message to a socket, ignoring a connection that is already closing.
 * @param {any} ws Socket.
 * @param {string} data Message, as JSON.
 */
const safeSend = (ws, data) => {
  try {
    if (ws && typeof ws.send === 'function') {
      ws.send(data);
    }
  } catch {
    // The connection is closing; its close handler takes care of it
  }
};

/**
 * Close a socket, ignoring one that is already closed.
 * @param {any} ws Socket.
 * @param {number} code Close code.
 * @param {string} reason Reason.
 */
const safeClose = (ws, code, reason) => {
  try {
    ws?.close?.(code, reason);
  } catch {
    // Already closed
  }
};

/**
 * Get a short description of an error for a log.
 * @param {unknown} error Error.
 * @returns {string} Description.
 */
const describeError = (error) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500);

/**
 * Create the 101 response Bun expects after upgrading a WebSocket. Node’s standard Response
 * doesn’t allow status 101, which the tests under Node use.
 * @returns {Response} Response.
 */
const createUpgradeResponse = () => {
  try {
    return new Response(null, { status: 101 });
  } catch {
    const response = new Response(null);

    Object.defineProperty(response, 'status', { value: 101 });

    return response;
  }
};

/**
 * Create the Bun realtime adapter.
 * @param {object} options Options.
 * @param {(tenant: string) => Promise<Database | null>} options.getDb Get a tenant’s database, or
 * `null` if the tenant no longer exists.
 * @param {(tenant: string, at: number) => Promise<void>} options.wakeAt Ask for the jobs to run by
 * a time for a tenant, e.g. to release orphaned locks.
 * @param {Pick<Console, 'error'>} [options.logger] Logger, the console by default.
 * @returns {{ kind: 'websocket', connect: (env: any, request: Request) => Promise<Response>,
 * broadcast: (env: any, message: Record<string, any>) => Promise<void>,
 * disconnectUser: (env: any, userId: string) => Promise<void>,
 * disconnectSession: (env: any, sessionId: string) => Promise<void>,
 * listConnections: (tenant: string) => string[],
 * handleOpen: (ws: any) => void, handleMessage: (ws: any, data: string | ArrayBuffer) =>
 * Promise<void>, handleClose: (ws: any) => Promise<void>,
 * handleError: (ws: any, error: unknown) => Promise<void>,
 * closeAll: () => void, websocket: BunWebSocketHandlers }} Realtime adapter.
 */
export const createBunRealtime = ({ getDb, wakeAt, logger = console }) => {
  /** @type {Map<string, TenantSockets>} */
  const tenants = new Map();
  /** @type {WeakMap<BunSocketClient, SocketRuntime>} */
  const runtimes = new WeakMap();

  /**
   * Get a connection’s runtime handles.
   * @param {BunSocketClient} connection Connection.
   * @returns {SocketRuntime} Runtime.
   */
  const getRuntime = (connection) => {
    let runtime = runtimes.get(connection);

    if (!runtime) {
      runtime = {
        ws: null,
        queue: Promise.resolve(),
        snapshot: undefined,
        closedHandled: false,
      };
      runtimes.set(connection, runtime);
    }

    return runtime;
  };

  /**
   * Get the state of a tenant’s connections.
   * @param {string} tenant Tenant ID.
   * @returns {TenantSockets} State.
   */
  const getState = (tenant) => {
    let state = tenants.get(tenant);

    if (!state) {
      state = {
        connections: new Set(),
        lastSweep: 0,
        queue: undefined,
        sweeping: Promise.resolve(),
      };
      tenants.set(tenant, state);
    }

    return state;
  };

  /**
   * List the open connections of a tenant, optionally leaving one out.
   * @param {TenantSockets} state Tenant state.
   * @param {string} [except] Connection to leave out.
   * @returns {BunSocketClient[]} Clients.
   */
  const listClients = (state, except) =>
    [...state.connections].filter((client) => !client.closed && client.connection !== except);

  /**
   * List the open connection IDs of a tenant.
   * @param {TenantSockets} state Tenant state.
   * @returns {string[]} Connection IDs.
   */
  const listConnectionIds = (state) => listClients(state).map(({ connection }) => connection);

  /**
   * Send a message to every open connection of a tenant.
   * @param {TenantSockets} state Tenant state.
   * @param {string} data Message, as JSON.
   */
  const sendToAll = (state, data) => {
    state.connections.forEach((client) => {
      if (!client.closed) {
        safeSend(getRuntime(client).ws, data);
      }
    });
  };

  /**
   * Close some of a tenant’s connections, broadcasting their open entries and orphaning their
   * locks for the grace period.
   * @param {string} tenant Tenant ID.
   * @param {TenantSockets} state Tenant state.
   * @param {(client: BunSocketClient) => boolean} filter Function that tells which to close.
   * @returns {Promise<void>}
   */
  const disconnect = async (tenant, state, filter) => {
    const closing = [...state.connections].filter((client) => !client.closed && filter(client));

    if (!closing.length) {
      return;
    }

    /** @type {Set<string>} */
    const openKeys = new Set();

    closing.forEach((client) => {
      client.open?.forEach((key) => openKeys.add(key));
      Object.assign(client, { closed: true });
    });

    // Broadcast after marking closed, so none of the closing connections is listed
    openKeys.forEach((key) => {
      // eslint-disable-next-line no-use-before-define
      broadcastViewers(tenant, key);
    });

    await Promise.all(
      closing.map(async (client) => {
        state.connections.delete(client);

        const db = await getDb(tenant);

        if (db) {
          // eslint-disable-next-line no-use-before-define
          await startGracePeriod(tenant, orphanLocks(db, client.connection));
        }

        safeClose(getRuntime(client).ws, POLICY_VIOLATION, 'Access changed');
      }),
    );
  };

  /**
   * Close the connections whose session has ended, so an idle one stops receiving. This is best
   * effort: if it fails, the waiting messages are sent all the same.
   * @param {string} tenant Tenant ID.
   * @returns {Promise<void>}
   */
  const sweep = async (tenant) => {
    const state = getState(tenant);
    const data = state.queue ?? [];
    /** @type {Promise<void> | undefined} */
    let closing;

    try {
      const db = await getDb(tenant);

      if (db) {
        const clients = listClients(state);
        const ended = new Set(
          (await listEndedClients(db, clients)).map(({ connection }) => connection),
        );

        if (ended.size) {
          closing = disconnect(
            tenant,
            state,
            (client) => !client.closed && ended.has(client.connection),
          );
        }
      }
    } catch (error) {
      logger.error(`Failed to check the sessions of the lock connections: ${describeError(error)}`);
    }

    state.queue = undefined;
    data.forEach((message) => sendToAll(state, message));

    try {
      await closing;
    } catch (error) {
      logger.error(
        `Failed to close the lock connections of ended sessions: ${describeError(error)}`,
      );
    }
  };

  /**
   * Send a message to every open connection of a tenant, checking ended sessions at most once a
   * minute before a broadcast.
   * @param {string} tenant Tenant ID.
   * @param {Record<string, any>} message Message.
   * @returns {Promise<void>} Resolves once the message is sent.
   */
  const broadcastToTenant = (tenant, message) => {
    const state = getState(tenant);
    const data = JSON.stringify(message);

    if (state.queue) {
      state.queue.push(data);

      return state.sweeping;
    }

    const now = Date.now();
    const active = [...state.connections].some((client) => !client.closed);

    if (now - state.lastSweep >= SWEEP_INTERVAL && active) {
      state.lastSweep = now;
      state.queue = [data];
      state.sweeping = sweep(tenant);

      return state.sweeping;
    }

    sendToAll(state, data);

    return Promise.resolve();
  };

  /**
   * Start the grace period of the locks just orphaned, if any, which the jobs then release.
   * @param {string} tenant Tenant ID.
   * @param {Promise<number>} orphaning Orphaning of the locks, which tells whether there were any.
   * @returns {Promise<void>}
   */
  const startGracePeriod = async (tenant, orphaning) => {
    if (await orphaning) {
      await wakeAt(tenant, Date.now() + GRACE_PERIOD);
    }
  };

  /**
   * Tell everyone who has an entry open now.
   * @param {string} tenant Tenant ID.
   * @param {string} key Entry key.
   * @param {string} [except] Connection to leave out, e.g. one that is closing.
   * @returns {Promise<void>}
   */
  const broadcastViewers = (tenant, key, except) => {
    const state = getState(tenant);
    const viewers = listViewers(listClients(state, except), key);

    return broadcastToTenant(tenant, { type: 'presence', key, viewers });
  };

  /**
   * Handle a message from a connection, in order with its other messages.
   * @param {BunSocketClient} connection Connection.
   * @param {string | ArrayBuffer} data Raw message.
   * @returns {Promise<void>}
   */
  const processMessage = async (connection, data) => {
    if (connection.closed) {
      return;
    }

    const db = await getDb(connection.tenant);

    if (!db) {
      return;
    }

    const now = Date.now();

    if (now - connection.windowStart >= MESSAGE_WINDOW) {
      Object.assign(connection, { windowStart: now, messages: 0 });
    }

    Object.assign(connection, { messages: connection.messages + 1 });

    if (connection.messages > MESSAGE_LIMIT) {
      safeClose(getRuntime(connection).ws, POLICY_VIOLATION, 'Too many messages');

      return;
    }

    if (
      !(await isSessionActive(db, {
        userId: connection.userId,
        sessionId: connection.sessionId,
      }))
    ) {
      await disconnect(
        connection.tenant,
        getState(connection.tenant),
        (client) => client.sessionId === connection.sessionId,
      );

      return;
    }

    const presence = handlePresenceMessage(connection, data);

    if (presence) {
      if (presence.open) {
        Object.assign(connection, { open: presence.open });
      }

      if (presence.error) {
        safeSend(
          getRuntime(connection).ws,
          JSON.stringify({ type: 'error', code: presence.error }),
        );
      } else if (presence.key) {
        await broadcastViewers(connection.tenant, presence.key);
      }

      return;
    }

    const { reply, broadcast: messages } = await handleLockMessage(db, connection, data, now);

    reply.forEach((message) => safeSend(getRuntime(connection).ws, JSON.stringify(message)));
    await Promise.all(messages.map((message) => broadcastToTenant(connection.tenant, message)));
  };

  /**
   * Open a connection with a core-issued ticket, upgrading the original Bun request.
   * @param {any} env Bindings, with the tenant and the Bun request context.
   * @param {Request} request WebSocket upgrade request.
   * @returns {Promise<Response>} WebSocket response, or an error.
   */
  const connect = async (env, request) => {
    const tenant = getTenantId(env);
    const db = await getDb(tenant);

    if (!db) {
      return errorResponse(404, 'tenant_not_found', 'There is no such site.');
    }

    const user = await redeemTicket(db, new URL(request.url).searchParams.get('ticket'));

    if (!user) {
      return errorResponse(401, 'invalid_ticket', 'The ticket is invalid or has expired.');
    }

    const state = getState(tenant);

    if (
      [...state.connections].filter((client) => !client.closed && client.userId === user.userId)
        .length >= MAX_CONNECTIONS_PER_USER
    ) {
      return errorResponse(429, 'too_many_connections', 'Close some of the open CMS tabs first.');
    }

    // Locks held by connections that are gone, e.g. before a restart, start their grace period
    await startGracePeriod(tenant, orphanDeadLocks(db, listConnectionIds(state)));

    const context = env[REQUEST_CONTEXT_KEY];

    if (!context?.server || typeof context.server.upgrade !== 'function' || !context.request) {
      return errorResponse(400, 'upgrade_failed', 'The connection could not be upgraded.');
    }

    const connection = crypto.randomUUID();
    const snapshot = {
      type: 'snapshot',
      connection,
      user_id: user.userId,
      locks: await listLocks(db),
      presence: listPresence(listClients(state, connection)),
    };
    /** @type {BunSocketClient} */
    const client = {
      ...user,
      connection,
      tenant,
      open: undefined,
      closed: false,
      windowStart: Date.now(),
      messages: 0,
    };
    // Set up the connection before upgrade: Bun may call the open handler as soon as it succeeds
    runtimes.set(client, {
      ws: null,
      queue: Promise.resolve(),
      snapshot,
      closedHandled: false,
    });
    state.connections.add(client);

    const upgraded = context.server.upgrade(context.request, { data: client });

    if (!upgraded) {
      state.connections.delete(client);
      runtimes.delete(client);

      return errorResponse(400, 'upgrade_failed', 'The connection could not be upgraded.');
    }

    return createUpgradeResponse();
  };

  /**
   * Handle a connection opening.
   * @param {any} ws Bun WebSocket.
   */
  const handleOpen = (ws) => {
    const connection = /** @type {BunSocketClient | undefined} */ (ws?.data);

    if (!connection) {
      return;
    }

    const runtime = getRuntime(connection);

    runtime.ws = ws;

    if (connection.closed) {
      safeClose(ws, POLICY_VIOLATION, 'Connection closed');

      return;
    }

    if (runtime.snapshot) {
      safeSend(ws, JSON.stringify(runtime.snapshot));
    }
  };

  /**
   * Handle a message from a connection.
   * @param {any} ws Bun WebSocket.
   * @param {string | ArrayBuffer} data Message.
   * @returns {Promise<void>}
   */
  const handleMessage = (ws, data) => {
    const connection = /** @type {BunSocketClient | undefined} */ (ws?.data);

    if (!connection) {
      return Promise.resolve();
    }

    const runtime = getRuntime(connection);

    if (!runtime.ws) {
      runtime.ws = ws;
    }

    runtime.queue = runtime.queue
      .then(() => processMessage(connection, data))
      .catch((error) => {
        logger.error(
          `WebSocket message failed for connection “${connection.connection}”: ${describeError(
            error,
          )}`,
        );
      });

    return runtime.queue;
  };

  /**
   * Handle a connection closing, broadcasting presence and starting the grace period of its locks.
   * @param {any} ws Bun WebSocket.
   * @returns {Promise<void>}
   */
  const handleClose = async (ws) => {
    const connection = /** @type {BunSocketClient | undefined} */ (ws?.data);

    if (!connection) {
      return;
    }

    const runtime = getRuntime(connection);

    if (runtime.closedHandled) {
      return;
    }

    runtime.closedHandled = true;
    const state = getState(connection.tenant);

    if (connection.closed) {
      state.connections.delete(connection);

      return;
    }

    Object.assign(connection, { closed: true });
    state.connections.delete(connection);

    const openKeys = connection.open ?? [];

    await Promise.all(
      openKeys.map((key) => broadcastViewers(connection.tenant, key, connection.connection)),
    );

    const db = await getDb(connection.tenant);

    if (db) {
      await startGracePeriod(connection.tenant, orphanLocks(db, connection.connection));
    }
  };

  /**
   * Handle a WebSocket error like a close.
   * @param {any} ws Bun WebSocket.
   * @param {unknown} _error Error.
   * @returns {Promise<void>}
   */
  const handleError = (ws, _error) => handleClose(ws);

  /**
   * Close every connection, e.g. when the server stops. Locks left behind are orphaned by the next
   * startup scan or the next connection.
   */
  const closeAll = () => {
    tenants.forEach((state) => {
      state.connections.forEach((connection) => {
        const runtime = getRuntime(connection);

        Object.assign(connection, { closed: true });
        runtime.closedHandled = true;
        safeClose(runtime.ws, 1001, 'Server shutting down');
      });
      state.connections.clear();
    });
    tenants.clear();
  };

  return {
    kind: 'websocket',
    connect,
    /**
     * Send a message to every open connection of the request’s tenant.
     * @param {any} env Bindings, with the tenant.
     * @param {Record<string, any>} message Message.
     * @returns {Promise<void>}
     */
    broadcast: (env, message) => broadcastToTenant(getTenantId(env), message),
    /**
     * Close a user’s connections in the request’s tenant.
     * @param {any} env Bindings, with the tenant.
     * @param {string} userId User ID.
     * @returns {Promise<void>}
     */
    disconnectUser: (env, userId) => {
      const tenant = getTenantId(env);

      return disconnect(tenant, getState(tenant), (client) => client.userId === userId);
    },
    /**
     * Close a session’s connections in the request’s tenant.
     * @param {any} env Bindings, with the tenant.
     * @param {string} sessionId Session ID.
     * @returns {Promise<void>}
     */
    disconnectSession: (env, sessionId) => {
      const tenant = getTenantId(env);

      return disconnect(tenant, getState(tenant), (client) => client.sessionId === sessionId);
    },
    /**
     * List a tenant’s open connection IDs.
     * @param {string} tenant Tenant ID.
     * @returns {string[]} Connection IDs.
     */
    listConnections: (tenant) => listConnectionIds(getState(tenant)),
    handleOpen,
    handleMessage,
    handleClose,
    handleError,
    closeAll,
    websocket: {
      maxPayloadLength: MAX_MESSAGE_SIZE,
      /**
       * Handle a new connection.
       * @param {any} ws Bun WebSocket.
       */
      open: (ws) => {
        handleOpen(ws);
      },
      /**
       * Handle a message from a connection.
       * @param {any} ws Bun WebSocket.
       * @param {string | ArrayBuffer} data Message.
       * @returns {Promise<void>} Completion.
       */
      message: (ws, data) => handleMessage(ws, data),
      /**
       * Clean up a connection that closed.
       * @param {any} ws Bun WebSocket.
       */
      close: (ws) => {
        handleClose(ws).catch((error) => {
          logger.error(`WebSocket close failed: ${describeError(error)}`);
        });
      },
      /**
       * Clean up a connection that errored.
       * @param {any} ws Bun WebSocket.
       */
      error: (ws) => {
        handleError(ws).catch((error) => {
          logger.error(`WebSocket error cleanup failed: ${describeError(error)}`);
        });
      },
    },
  };
};
