import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { toNodeHandler } from '@modelcontextprotocol/node';

import { ConfigError, loadConfig, type HttpDemoConfig } from '../config.js';
import { createDiagnosticLogger } from '../infra/logging/logger.js';
import { openConfiguredDatabase } from '../infra/sqlite/connection.js';
import { requireCurrentMigrations } from '../infra/sqlite/migrate.js';
import { withHttpAuthentication } from './auth.js';
import { createHttpHandler, httpBodyLimit } from './handler.js';
import { createHttpRateLimiter } from './rate-limit.js';

const singletonHeaders = new Set([
  'host',
  'origin',
  'content-type',
  'content-length',
  'accept',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
  'mcp-session-id',
]);

/** Reject ambiguous routing and browser origins before the SDK reads a body. */
export function acceptsHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  config: HttpDemoConfig,
): boolean {
  const reject = (status: number): false => {
    response.writeHead(status, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    response.end('Request rejected.');
    return false;
  };
  const seen = new Set<string>();
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]?.toLowerCase();
    if (name !== undefined && singletonHeaders.has(name)) {
      if (seen.has(name)) return reject(400);
      seen.add(name);
    }
  }
  // A wildcard is a listener address, never a client destination. Keep the
  // Docker loopback publication usable without accepting arbitrary Host values.
  const destination = config.http.host === '0.0.0.0' ? '127.0.0.1' : config.http.host;
  const host = destination.includes(':') ? `[${destination}]` : destination;
  if (request.headers.host !== `${host}:${config.http.port}`) return reject(403);
  const origin = request.headers.origin;
  if (origin !== undefined && !config.http.allowedOrigins.includes(origin)) return reject(403);
  if (request.url !== '/mcp') return reject(404);
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST');
    return reject(405);
  }
  return true;
}

/** No database is created, seeded, or migrated by this entry. */
export async function startHttpServer(
  environment: NodeJS.ProcessEnv = process.env,
  workingDirectory: string = process.cwd(),
) {
  const config = loadConfig(environment, workingDirectory);
  if (config.mode !== 'http-demo') throw new ConfigError('HTTP requires http-demo mode.');
  // Fail before listening if the operator has not prepared the selected database.
  const database = openConfiguredDatabase(config);
  try {
    requireCurrentMigrations(database);
  } finally {
    database.close();
  }
  const logger = createDiagnosticLogger({
    level: config.logLevel,
    sink: {
      write: (line) => {
        process.stderr.write(line);
      },
    },
    clock: { now: () => new Date() },
    ids: { nextId: randomUUID },
  });
  const handler = createHttpHandler(config, logger);
  const nodeHandler = toNodeHandler(handler, { maxRequestBodySize: httpBodyLimit });
  const dispatch = withHttpAuthentication(config, (request, response) =>
    nodeHandler(
      {
        // The SDK's structural optional fields exclude explicit undefined.
        ...(request.method === undefined ? {} : { method: request.method }),
        ...(request.url === undefined ? {} : { url: request.url }),
        headers: request.headers,
        [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
      },
      response,
    ),
  );
  const admit = createHttpRateLimiter();
  const server = createServer((request, response) => {
    response.setHeader('cache-control', 'no-store');
    if (!acceptsHttpRequest(request, response, config)) return;
    const retryAfter = admit(request.socket.remoteAddress ?? 'unknown');
    if (retryAfter !== undefined) {
      response.writeHead(429, {
        'content-type': 'text/plain',
        'cache-control': 'no-store',
        'retry-after': String(retryAfter),
        connection: 'close',
      });
      response.end('Too many requests.');
      return;
    }
    void dispatch(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.http.port, config.http.host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await handler.close();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    close(): Promise<void> {
      closing ??= (async () => {
        const stopped = new Promise<void>((resolve, reject) => {
          server.close((error) => (error === undefined ? resolve() : reject(error)));
        });
        server.closeAllConnections();
        try {
          await handler.close();
        } finally {
          await stopped;
        }
      })();
      return closing;
    },
  };
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  void startHttpServer()
    .then((handle) => {
      const close = (): void => {
        void handle.close().catch(() => {
          process.stderr.write('SecureOps HTTP shutdown failed.\n');
          process.exitCode = 1;
        });
      };
      process.once('SIGINT', close);
      process.once('SIGTERM', close);
    })
    .catch(() => {
      process.stderr.write('SecureOps HTTP startup failed.\n');
      process.exitCode = 1;
    });
}
