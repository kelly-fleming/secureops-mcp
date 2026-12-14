import { createMcpHandler, type McpServer } from '@modelcontextprotocol/server';

import { ConfigError, modeOfLoadedConfig, type HttpDemoConfig } from '../config.js';
import type { DiagnosticLogger } from '../infra/logging/logger.js';
import { openConfiguredDatabase } from '../infra/sqlite/connection.js';
import { discoverMigrations, requireCurrentMigrations } from '../infra/sqlite/migrate.js';
import { createMcpServer } from '../mcp/server.js';
import { registerAnalyzeResourceTool } from '../mcp/tools/analyze-resource.js';
import { registerGetResourceTool } from '../mcp/tools/get-resource.js';
import { registerListResourcesTool } from '../mcp/tools/list-resources.js';
import { createBearerVerifier, unauthorizedHttpResponse } from './auth.js';

export const httpBodyLimit = 65_536;
const noStoreHeaders = { 'cache-control': 'no-store' };

/** The SDK owns per-request servers; this boundary owns their read-only connections. */
export function createHttpHandler(config: HttpDemoConfig, logger?: DiagnosticLogger) {
  if (modeOfLoadedConfig(config) !== 'http-demo') {
    throw new ConfigError('HTTP requires validated http-demo configuration.');
  }
  const verify = createBearerVerifier(config);
  const migrations = discoverMigrations();
  const requests = new Set<() => Promise<void>>();
  let closed = false;
  let shutdown: Promise<void> | undefined;
  return {
    async fetch(request: Request): Promise<Response> {
      // This face can be called directly without the Node listener's raw-header gate.
      if (!verify(request.headers.get('authorization'))) return unauthorizedHttpResponse();
      if (closed) return new Response(null, { status: 503, headers: noStoreHeaders });
      const owned = new Set<McpServer>();
      const handler = createMcpHandler(
        () => {
          if (closed) throw new Error('HTTP handler is closed.');
          const database = openConfiguredDatabase(config);
          try {
            requireCurrentMigrations(database, migrations);
            const server = createMcpServer(
              {
                config,
                database,
                ...(logger === undefined ? {} : { logger }),
                // Deliberately no injectable registrations or local workflow imports.
                toolRegistrars: {
                  list_resources: registerListResourcesTool,
                  get_resource: registerGetResourceTool,
                  analyze_resource: registerAnalyzeResourceTool,
                },
              },
              'http-demo',
            );
            owned.add(server);
            const release = (): void => {
              if (database.open) database.close();
            };
            server.server.onclose = release;
            const closeServer = server.close.bind(server);
            let closing: Promise<void> | undefined;
            server.close = () => {
              // Both SDK teardown and request disposal can close an instance.
              closing ??= Promise.resolve().then(closeServer).finally(release);
              return closing;
            };
            return server;
          } catch (error) {
            if (database.open) database.close();
            throw error;
          }
        },
        { maxRequestBodySize: httpBodyLimit },
      );
      let disposal: Promise<void> | undefined;
      const dispose = (): Promise<void> => {
        disposal ??= Promise.resolve().then(async () => {
          try {
            const results = await Promise.allSettled([
              handler.close(),
              ...[...owned].map((server) => server.close()),
            ]);
            if (results.some((result) => result.status === 'rejected')) {
              throw new Error('HTTP cleanup failed.');
            }
          } finally {
            requests.delete(dispose);
          }
        });
        return disposal;
      };
      requests.add(dispose);
      try {
        const response = await handler.fetch(request);
        const headers = new Headers(response.headers);
        // Legacy SSE responses otherwise replace the listener's no-store header.
        headers.set('cache-control', 'no-store');
        if (response.body === null) {
          await dispose();
          return new Response(null, { status: response.status, headers });
        }
        const reader = response.body.getReader();
        // Retain the database until streamed legacy responses finish or are canceled.
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (next.done) {
                await dispose();
                controller.close();
              } else {
                controller.enqueue(next.value);
              }
            } catch {
              await dispose();
              controller.error(new Error('HTTP response failed.'));
            }
          },
          async cancel() {
            try {
              await reader.cancel();
            } finally {
              await dispose();
            }
          },
        });
        return new Response(body, { status: response.status, headers });
      } catch {
        // Cleanup failures must not replace the fixed public failure envelope.
        await dispose().catch(() => {});
        return new Response(null, { status: 500, headers: noStoreHeaders });
      }
    },
    close(): Promise<void> {
      closed = true;
      shutdown ??= Promise.resolve().then(async () => {
        const results = await Promise.allSettled([...requests].map((dispose) => dispose()));
        if (results.some((result) => result.status === 'rejected')) {
          throw new Error('HTTP shutdown failed.');
        }
      });
      return shutdown;
    },
  };
}
