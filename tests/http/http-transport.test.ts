import { request as nodeRequest, type IncomingMessage, type ServerResponse } from 'node:http';

import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { loadConfig, type HttpDemoConfig } from '../../src/config.js';
import { createHttpHandler, httpBodyLimit } from '../../src/http/handler.js';
import { acceptsHttpRequest, startHttpServer } from '../../src/http/server.js';
import * as connections from '../../src/infra/sqlite/connection.js';
import * as migrations from '../../src/infra/sqlite/migrate.js';
import { withTestDatabase } from '../helpers/test-db.js';

function httpConfig(databasePath: string): HttpDemoConfig {
  const config = loadConfig({
    SECUREOPS_MODE: 'http-demo',
    SECUREOPS_DB_PATH: databasePath,
    SECUREOPS_HTTP_ALLOWED_ORIGINS: 'http://127.0.0.1:24063',
    // Fictional credential for isolated transport contracts only.
    SECUREOPS_HTTP_AUTH_TOKEN: 'fictional-http-transport-secret-00000000',
  });
  if (config.mode !== 'http-demo') throw new Error('Expected HTTP configuration');
  return config;
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  const message = body as {
    method?: string;
    params?: { name?: string; _meta?: Record<string, unknown> };
  } | null;
  const version = message?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const protocolHeaders: Record<string, string> = {};
  if (typeof version === 'string' && typeof message?.method === 'string') {
    protocolHeaders['mcp-protocol-version'] = version;
    protocolHeaders['mcp-method'] = message.method;
    if (message.method === 'tools/call' && typeof message.params?.name === 'string') {
      protocolHeaders['mcp-name'] = message.params.name;
    }
  }
  return new Request('http://127.0.0.1:24063/mcp', {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      // Each listener fixture owns its sockets; do not reuse a pooled socket
      // from a previous fixture after that listener has closed it.
      connection: 'close',
      'content-type': 'application/json',
      authorization: 'Bearer fictional-http-transport-secret-00000000',
      ...protocolHeaders,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function modern(method: string, params: Record<string, unknown> = {}) {
  return {
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'http-contract', version: '1.0.0' },
      },
    },
  };
}

function legacyInitialize() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'legacy-http-contract', version: '1.0.0' },
    },
  };
}

async function rpc(response: Response) {
  const body = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = body.split('\n').find((line) => line.startsWith('data: '));
    if (data === undefined) throw new Error('Missing JSON-RPC response');
    return JSON.parse(data.slice(6));
  }
  return JSON.parse(body);
}

describe('read-only HTTP transport', () => {
  it('waits for an in-progress disposal and closes its SDK instance only once', async () => {
    await withTestDatabase(async (database) => {
      let release!: () => void;
      let started!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const originalClose = McpServer.prototype.close;
      const close = vi.spyOn(McpServer.prototype, 'close').mockImplementation(async function (
        this: McpServer,
      ) {
        started();
        await held;
        await originalClose.call(this);
      });
      const handler = createHttpHandler(httpConfig(database.name));
      let cancellation: Promise<void> | undefined;
      try {
        const response = await handler.fetch(post(modern('tools/list')));
        cancellation = response.body?.cancel();
        await entered;
        const shutdown = handler.close();
        expect(handler.close()).toBe(shutdown);
        let finished = false;
        void shutdown.then(() => {
          finished = true;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(finished).toBe(false);
        release();
        await Promise.all([cancellation, shutdown]);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        release();
        try {
          await cancellation;
          await handler.close();
        } finally {
          close.mockRestore();
        }
      }
    });
  });

  it('loads SQL assets once but still rejects later database schema drift', async () => {
    await withTestDatabase(async (database) => {
      const discover = vi.spyOn(migrations, 'discoverMigrations');
      const handler = createHttpHandler(httpConfig(database.name));
      try {
        for (let index = 0; index < 2; index += 1) {
          expect(
            (await rpc(await handler.fetch(post(modern('tools/list'))))).result.tools,
          ).toHaveLength(3);
        }
        expect(discover).toHaveBeenCalledTimes(1);
        database.exec('CREATE TABLE unexpected_http_test (id INTEGER)');
        const failed = await handler.fetch(post(modern('tools/list')));
        expect(failed.status).toBe(500);
        expect(failed.headers.get('cache-control')).toBe('no-store');
        const body = await failed.text();
        expect(body).not.toContain(database.name);
        expect(body).not.toContain('unexpected_http_test');
      } finally {
        try {
          await handler.close();
        } finally {
          discover.mockRestore();
        }
      }
    });
  });
  it('releases read-only connections on response completion, cancellation, and shutdown', async () => {
    await withTestDatabase(
      async (database) => {
        const open = vi.spyOn(connections, 'openConfiguredDatabase');
        const handler = createHttpHandler(httpConfig(database.name));
        try {
          const completed = await handler.fetch(post(modern('tools/list')));
          await rpc(completed);
          expect(open.mock.results.length).toBeGreaterThan(0);
          expect(
            open.mock.results.every((result) => result.type === 'return' && !result.value.open),
          ).toBe(true);
          const canceled = await handler.fetch(post(modern('tools/list')));
          await canceled.body?.cancel();
          expect(
            open.mock.results.every((result) => result.type === 'return' && !result.value.open),
          ).toBe(true);
          await handler.fetch(post(modern('tools/list')));
          await handler.close();
          expect(
            open.mock.results.every(
              (result) => result.type === 'return' && !result.value.open && result.value.readonly,
            ),
          ).toBe(true);
          expect((await handler.fetch(post(modern('tools/list')))).status).toBe(503);
        } finally {
          try {
            await handler.close();
          } finally {
            open.mockRestore();
          }
        }
      },
      { seed: true },
    );
  });
  it.each(['127.0.0.1', '0.0.0.0'])(
    'serves authenticated reads on %s and closes it',
    async (host) => {
      await withTestDatabase(
        async (database) => {
          const config = httpConfig(database.name);
          const handle = await startHttpServer({
            SECUREOPS_MODE: 'http-demo',
            SECUREOPS_DB_PATH: database.name,
            SECUREOPS_LOG_LEVEL: 'silent',
            SECUREOPS_HTTP_HOST: host,
            SECUREOPS_HTTP_ALLOW_PUBLIC_BIND: host === '0.0.0.0' ? 'true' : 'false',
            SECUREOPS_HTTP_ALLOWED_ORIGINS: config.http.allowedOrigins.join(','),
            SECUREOPS_HTTP_AUTH_TOKEN: config.http.auth.token,
          });
          try {
            const response = await fetch(post(modern('tools/list')));
            expect(response.status).toBe(200);
            expect((await rpc(response)).result.tools).toHaveLength(3);
            const legacy = await fetch(post(legacyInitialize()));
            expect(legacy.headers.get('cache-control')).toBe('no-store');
            expect((await rpc(legacy)).result.serverInfo.name).toBe('secureops-mcp');
            for (const authorization of [undefined, 'Bearer fictional-incorrect-token-00000000']) {
              const incoming = post(modern('tools/list'));
              if (authorization === undefined) incoming.headers.delete('authorization');
              else incoming.headers.set('authorization', authorization);
              const denied = await fetch(incoming);
              expect(denied.status).toBe(401);
              expect(await denied.text()).toBe('Unauthorized.');
            }
            // Node normally discards duplicate Authorization fields; exercise the
            // actual raw-header boundary, rather than only a mocked request.
            const duplicate = await new Promise<{ status: number | undefined; body: string }>(
              (resolve, reject) => {
                const incoming = nodeRequest(
                  'http://127.0.0.1:24063/mcp',
                  {
                    method: 'POST',
                    headers: [
                      'Host',
                      '127.0.0.1:24063',
                      'Authorization',
                      `Bearer ${config.http.auth.token}`,
                      'Authorization',
                      `Bearer ${config.http.auth.token}`,
                    ],
                  },
                  (response) => {
                    let body = '';
                    response.setEncoding('utf8');
                    response.on('data', (chunk: string) => {
                      body += chunk;
                    });
                    response.on('error', reject);
                    response.on('end', () => resolve({ status: response.statusCode, body }));
                  },
                );
                incoming.on('error', reject);
                incoming.end('{}');
              },
            );
            expect(duplicate).toEqual({ status: 401, body: 'Unauthorized.' });
            const wrongOrigin = await fetch(
              post(modern('tools/list'), {
                origin: 'https://attacker.example',
              }),
            );
            expect(wrongOrigin.status).toBe(403);
            await wrongOrigin.text();
          } finally {
            await handle.close();
          }
          await handle.close();
        },
        { seed: true },
      );
    },
  );

  it('limits unauthenticated requests before database work and ignores forwarded addresses', async () => {
    await withTestDatabase(async (database) => {
      const config = httpConfig(database.name);
      const handle = await startHttpServer({
        SECUREOPS_MODE: 'http-demo',
        SECUREOPS_DB_PATH: database.name,
        SECUREOPS_HTTP_ALLOWED_ORIGINS: config.http.allowedOrigins.join(','),
        SECUREOPS_HTTP_AUTH_TOKEN: config.http.auth.token,
      });
      const open = vi.spyOn(connections, 'openConfiguredDatabase');
      try {
        for (let i = 0; i < 120; i += 1) {
          const incoming = post(modern('tools/list'), { 'x-forwarded-for': `192.0.2.${i}` });
          incoming.headers.delete('authorization');
          const response = await fetch(incoming);
          expect(response.status).toBe(401);
          await response.text();
        }
        const limited = await fetch(post(modern('tools/list')));
        expect(limited.status).toBe(429);
        expect(limited.headers.get('cache-control')).toBe('no-store');
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(await limited.text()).toBe('Too many requests.');
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
        await handle.close();
      }
    });
  }, 20_000);

  it('isolates concurrent read-only viewers without changing workflow rows', async () => {
    await withTestDatabase(
      async (database) => {
        const before = database.prepare('SELECT * FROM resources ORDER BY id').all();
        const handler = createHttpHandler(httpConfig(database.name));
        try {
          const responses = await Promise.all(
            Array.from({ length: 8 }, () =>
              handler.fetch(post(modern('tools/call', { name: 'list_resources', arguments: {} }))),
            ),
          );
          const results = await Promise.all(responses.map(rpc));
          for (const result of results) expect(result.result.isError).not.toBe(true);
          expect(database.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(before);
          for (const table of ['proposals', 'approval_decisions', 'executions', 'audit_events']) {
            expect(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
              count: 0,
            });
          }
        } finally {
          await handler.close();
        }
      },
      { seed: true },
    );
  });

  it('accepts a stateless POST handshake and modern discovery with exactly three tools', async () => {
    await withTestDatabase(
      async (database) => {
        const handler = createHttpHandler(httpConfig(database.name));
        try {
          const initialized = await handler.fetch(post(legacyInitialize()));
          expect(initialized.status).toBe(200);
          expect(initialized.headers.get('cache-control')).toBe('no-store');
          expect(initialized.headers.has('mcp-session-id')).toBe(false);
          expect((await rpc(initialized)).result.serverInfo.name).toBe('secureops-mcp');

          const discovery = await handler.fetch(post(modern('tools/list')));
          expect(discovery.status).toBe(200);
          const result = await rpc(discovery);
          expect(result.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
            'analyze_resource',
            'get_resource',
            'list_resources',
          ]);
          expect(
            result.result.tools.every(
              (tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint,
            ),
          ).toBe(true);
          const listed = await handler.fetch(
            post(
              modern('tools/call', {
                name: 'list_resources',
                arguments: {},
              }),
            ),
          );
          expect((await rpc(listed)).result.isError).not.toBe(true);
        } finally {
          await handler.close();
        }
      },
      { seed: true },
    );
  });

  it('cannot dispatch workflow, review, audit, or arbitrary write tools', async () => {
    await withTestDatabase(
      async (database) => {
        const handler = createHttpHandler(httpConfig(database.name));
        const before = database.prepare('SELECT * FROM resources ORDER BY id').all();
        try {
          for (const name of [
            'propose_change',
            'request_approval',
            'execute_change',
            'decide_proposal',
            'review_proposals',
            'get_audit_log',
            'evaluate_policy',
            'run_sql',
          ]) {
            const response = await handler.fetch(
              post(
                modern('tools/call', {
                  name,
                  arguments: {},
                }),
              ),
            );
            const result = await rpc(response);
            expect(Boolean(result.error) || result.result?.isError === true).toBe(true);
          }
          expect(database.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(before);
          for (const table of ['proposals', 'approval_decisions', 'executions', 'audit_events']) {
            expect(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({
              count: 0,
            });
          }
        } finally {
          await handler.close();
        }
      },
      { seed: true },
    );
  });

  it('rejects malformed media headers, JSON, oversized bodies, and session methods', async () => {
    await withTestDatabase(async (database) => {
      const handler = createHttpHandler(httpConfig(database.name));
      try {
        expect(
          (
            await handler.fetch(
              post(modern('tools/list'), {
                'content-type': 'text/plain',
              }),
            )
          ).status,
        ).toBe(415);
        expect(
          (
            await handler.fetch(
              post(
                { jsonrpc: '2.0', id: 1, method: 'tools/list' },
                {
                  accept: 'text/plain',
                },
              ),
            )
          ).status,
        ).toBe(406);
        expect(
          (
            await handler.fetch(
              new Request('http://127.0.0.1:24063/mcp', {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  accept: 'application/json, text/event-stream',
                  authorization: 'Bearer fictional-http-transport-secret-00000000',
                },
                body: '{',
              }),
            )
          ).status,
        ).toBe(400);
        expect((await handler.fetch(post('x'.repeat(httpBodyLimit)))).status).toBe(413);
        for (const method of ['GET', 'DELETE']) {
          expect(
            (
              await handler.fetch(
                new Request('http://127.0.0.1:24063/mcp', {
                  method,
                  headers: { authorization: 'Bearer fictional-http-transport-secret-00000000' },
                }),
              )
            ).status,
          ).toBe(405);
        }
      } finally {
        await handler.close();
      }
    });
  });

  it.each(['mcp-protocol-version', 'mcp-method', 'mcp-name'])(
    'rejects a modern tool request missing its required %s header',
    async (header) => {
      await withTestDatabase(async (database) => {
        const handler = createHttpHandler(httpConfig(database.name));
        try {
          const request = post(modern('tools/call', { name: 'list_resources', arguments: {} }));
          request.headers.delete(header);
          const response = await handler.fetch(request);
          expect(response.status).toBe(400);
          expect((await rpc(response)).error).toBeDefined();
        } finally {
          await handler.close();
        }
      });
    },
  );

  it('refuses local mode and missing databases before listening', async () => {
    await expect(startHttpServer({ SECUREOPS_MODE: 'local-full' })).rejects.toThrow();
    await withTestDatabase(async (database) => {
      const config = httpConfig(`${database.name}.missing.db`);
      await expect(
        startHttpServer({
          SECUREOPS_MODE: 'http-demo',
          SECUREOPS_DB_PATH: config.database.path,
          SECUREOPS_HTTP_ALLOWED_ORIGINS: config.http.allowedOrigins.join(','),
          SECUREOPS_HTTP_AUTH_TOKEN: config.http.auth.token,
        }),
      ).rejects.toThrow();
      expect(() => createHttpHandler({ ...config })).toThrow();
    });
  });

  it.each([
    { method: 'GET', status: 405 },
    { url: '/write', status: 404 },
    { host: 'attacker.example:24063', status: 403 },
    { origin: 'https://attacker.example', status: 403 },
    { duplicate: 'Host', status: 400 },
    { duplicate: 'Content-Type', status: 400 },
    { duplicate: 'Mcp-Method', status: 400 },
    { duplicate: 'Mcp-Name', status: 400 },
  ])('rejects invalid Node request routing: %j', (options) => {
    const config = httpConfig('data/http-contract.db');
    const request = {
      method: 'method' in options ? options.method : 'POST',
      url: 'url' in options ? options.url : '/mcp',
      headers: {
        host: 'host' in options ? options.host : '127.0.0.1:24063',
        ...('origin' in options ? { origin: options.origin } : {}),
      },
      rawHeaders:
        'duplicate' in options ? [options.duplicate, 'one', options.duplicate, 'two'] : [],
    } as IncomingMessage;
    const response = {
      writeHead: vi.fn(),
      end: vi.fn(),
      setHeader: vi.fn(),
    };
    expect(acceptsHttpRequest(request, response as unknown as ServerResponse, config)).toBe(false);
    expect(response.writeHead.mock.calls[0]?.[0]).toBe(options.status);
  });
});
