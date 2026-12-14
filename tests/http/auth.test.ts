import type { IncomingMessage, ServerResponse } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import { loadConfig, type HttpDemoConfig } from '../../src/config.js';
import { createBearerVerifier, withHttpAuthentication } from '../../src/http/auth.js';
import { createHttpHandler } from '../../src/http/handler.js';
import * as connections from '../../src/infra/sqlite/connection.js';
import { withTestDatabase } from '../helpers/test-db.js';

// Public fictional test values; never deploy these as demonstration credentials.
const token = 'fictional-auth-contract-token-0000000000';
const wrongToken = 'fictional-auth-contract-token-1111111111';

function httpConfig(databasePath = 'data/auth-contract.db'): HttpDemoConfig {
  const config = loadConfig({
    SECUREOPS_MODE: 'http-demo',
    SECUREOPS_DB_PATH: databasePath,
    SECUREOPS_HTTP_ALLOWED_ORIGINS: 'http://127.0.0.1:24063',
    SECUREOPS_HTTP_AUTH_TOKEN: token,
  });
  if (config.mode !== 'http-demo') throw new Error('Expected HTTP configuration');
  return config;
}

function request(rawHeaders: string[], authorization?: string | string[]): IncomingMessage {
  return {
    rawHeaders,
    headers: authorization === undefined ? {} : { authorization },
  } as IncomingMessage;
}

function response() {
  const sink = { writeHead: vi.fn(), end: vi.fn() };
  return { sink, node: sink as unknown as ServerResponse };
}

describe('HTTP bearer authentication', () => {
  it.each([
    undefined,
    null,
    [],
    ['Bearer', token],
    '',
    'Bearer',
    `Basic ${token}`,
    `Bearer ${wrongToken}`,
    `Bearer ${token.slice(1)}`,
    `Bearer ${token}extra`,
    `Bearer  ${token}`,
    `Bearer\t${token}`,
    ` Bearer ${token}`,
    `Bearer ${token} `,
    `Bearer ${token}\n`,
    `Bearer ${token}\r\n`,
    `Bearer ${token}\0`,
    `Bearer ${token}, Bearer ${token}`,
    `Bearer ${token},Bearer ${wrongToken}`,
    `Bearer ${'x'.repeat(513)}`,
    `Bearer ${token.slice(0, -1)}é`,
  ])('rejects absent, malformed or incorrect credentials: %j', (header) => {
    expect(createBearerVerifier(httpConfig())(header)).toBe(false);
  });

  it('accepts only the configured credential with a case-insensitive scheme', () => {
    const verify = createBearerVerifier(httpConfig());
    expect(verify(`Bearer ${token}`)).toBe(true);
    expect(verify(`bearer ${token}`)).toBe(true);
    expect(verify(`Bearer ${token.toUpperCase()}`)).toBe(false);
    expect(() => createBearerVerifier({ ...httpConfig() })).toThrow();
  });

  it.each([
    request([]),
    request(['X-Authorization', `Bearer ${token}`]),
    request(['Authorization', `Bearer ${wrongToken}`], `Bearer ${wrongToken}`),
    request(
      ['Authorization', `Bearer ${token}`, 'authorization', `Bearer ${token}`],
      `Bearer ${token}`,
    ),
    request(
      ['Authorization', `Bearer ${wrongToken}`, 'AUTHORIZATION', `Bearer ${token}`],
      `Bearer ${token}`,
    ),
    request(['Authorization', `Bearer ${token}`], [`Bearer ${token}`]),
    request(['Authorization', `Bearer ${wrongToken}`], `Bearer ${token}`),
    request(
      ['Authorization', `Bearer ${token}, Bearer ${token}`],
      `Bearer ${token}, Bearer ${token}`,
    ),
  ])('rejects ambiguous Node credentials before invoking the adapter', async (incoming) => {
    const dispatch = vi.fn(async () => {});
    const { sink, node } = response();
    await withHttpAuthentication(httpConfig(), dispatch)(incoming, node);
    expect(dispatch).not.toHaveBeenCalled();
    expect(sink.writeHead).toHaveBeenCalledWith(401, {
      'www-authenticate': 'Bearer realm="secureops-demo"',
      'cache-control': 'no-store',
      'content-type': 'text/plain',
    });
    expect(sink.end).toHaveBeenCalledWith('Unauthorized.');
    expect(JSON.stringify(sink.writeHead.mock.calls)).not.toContain(token);
    expect(JSON.stringify(sink.end.mock.calls)).not.toContain(token);
  });

  it('passes a single valid raw header to the adapter without adding identity claims', async () => {
    const dispatch = vi.fn(async () => {});
    const incoming = request(['aUtHoRiZaTiOn', `Bearer ${token}`], `Bearer ${token}`);
    const { sink, node } = response();
    await withHttpAuthentication(httpConfig(), dispatch)(incoming, node);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(incoming, node);
    expect(sink.end).not.toHaveBeenCalled();
    expect(incoming).not.toHaveProperty('auth');
  });

  it('rejects the direct fetch face before body parsing, database access or diagnostics', async () => {
    await withTestDatabase(async (database) => {
      const open = vi.spyOn(connections, 'openConfiguredDatabase');
      const start = vi.fn(() => {
        throw new Error('Unexpected diagnostic scope');
      });
      const handler = createHttpHandler(httpConfig(database.name), { start });
      try {
        for (const authorization of [
          undefined,
          `Bearer ${wrongToken}`,
          `Bearer ${token}, Bearer ${token}`,
        ]) {
          const incoming = new Request('http://127.0.0.1:24063/mcp?role=reviewer', {
            method: 'POST',
            headers: authorization === undefined ? {} : { authorization },
            body: '{ malformed JSON claiming reviewer authority',
          });
          const result = await handler.fetch(incoming);
          expect(result.status).toBe(401);
          expect(await result.text()).toBe('Unauthorized.');
          expect(incoming.bodyUsed).toBe(false);
        }
        expect(open).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
      } finally {
        try {
          await handler.close();
        } finally {
          open.mockRestore();
        }
      }
    });
  });

  it('accepts the credential for resource reads without granting client-claimed authority', async () => {
    await withTestDatabase(
      async (database) => {
        const handler = createHttpHandler(httpConfig(database.name));
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = await handler.fetch(
            new Request('http://127.0.0.1:24063/mcp?role=reviewer', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': 'tools/call',
                'mcp-name': name,
                'x-actor-role': 'reviewer',
                'x-actor-id': 'forged-reviewer',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name,
                  arguments: args,
                  _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                    'io.modelcontextprotocol/clientCapabilities': {},
                  },
                },
              }),
            }),
          );
          expect(result.status).toBe(200);
          const body = await result.text();
          expect(body).not.toContain(token);
          return JSON.parse(body);
        };
        try {
          const listed = await call('list_resources', {});
          expect(listed.result.isError).not.toBe(true);
          const forged = await call('list_resources', {
            actorId: 'forged-reviewer',
            role: 'reviewer',
          });
          expect(Boolean(forged.error) || forged.result?.isError === true).toBe(true);
          const decision = await call('decide_proposal', {});
          expect(Boolean(decision.error) || decision.result?.isError === true).toBe(true);
          expect(
            database.prepare('SELECT count(*) AS count FROM approval_decisions').get(),
          ).toEqual({ count: 0 });
        } finally {
          await handler.close();
        }
      },
      { seed: true },
    );
  });
});
