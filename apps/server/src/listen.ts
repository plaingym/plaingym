// SPDX-License-Identifier: AGPL-3.0-only
import { serve, type ServerType } from '@hono/node-server';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface ListenOptions {
  fetch: (request: Request) => Response | Promise<Response>;
  hostname: string;
  port: number;
}

/**
 * How long a connection may sit idle between requests. It has to outlast the reverse proxy, which keeps an idle
 * connection for reuse (Caddy: 2 minutes): a request sent as the app closes it fails, and the proxy doesn't resend a
 * POST.
 */
const IDLE_BETWEEN_REQUESTS_MS = 125_000;
/** Node's default idle time, buffer included: still the limit for a connection that has stopped partway or is closing. */
const STALLED_MS = 6_000;

/** Start the HTTP server. */
export function listen(options: ListenOptions, onListening: (info: AddressInfo) => void): ServerType {
  const server = serve({ ...options, serverOptions: { keepAliveTimeout: IDLE_BETWEEN_REQUESTS_MS } }, onListening) as Server;
  limitStalledConnections(server);
  return server;
}

/** Node applies the one idle timeout until the next request's headers are complete, so shorten it where it isn't idling. */
function limitStalledConnections(server: Server): void {
  // Requests not yet answered, per connection that has sent one.
  const unanswered = new WeakMap<Socket, number>();
  // An answered request whose body is still arriving.
  const arriving = new WeakMap<Socket, IncomingMessage>();
  server.on('connection', (socket: Socket) => {
    // Runs after Node has parsed the chunk: still no unanswered request means these bytes either belong to an answered
    // request's body or didn't complete the next headers. Node lifts the timeout itself once headers are complete.
    // The order holds because a 'data' listener makes Node stop reading the socket in native code and parse in its own
    // 'data' listener, added before this one.
    socket.on('data', () => {
      if (unanswered.get(socket) !== 0) return;
      const finished = arriving.get(socket)?.complete === true;
      if (finished) arriving.delete(socket);
      socket.setTimeout(finished && server.listening ? IDLE_BETWEEN_REQUESTS_MS : STALLED_MS);
    });
  });
  server.on('request', (request, response) => {
    const { socket } = request;
    arriving.delete(socket);
    unanswered.set(socket, (unanswered.get(socket) ?? 0) + 1);
    response.once('finish', () => {
      const left = unanswered.get(socket)! - 1;
      unanswered.set(socket, left);
      if (left > 0) return;
      if (!request.complete) arriving.set(socket, request);
      // A body still arriving, or a server shutting down: closing waits for every connection.
      if (!request.complete || !server.listening) socket.setTimeout(STALLED_MS);
    });
  });
}
