import { readFileSync } from 'node:fs';

let token;
const url = 'http://127.0.0.1:24063/mcp';
const protocol = '2026-07-28';

function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(method, params = {}, authorization = true, extra = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': protocol,
      'mcp-method': method,
      ...(method === 'tools/call' ? { 'mcp-name': params.name } : {}),
      ...(authorization ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocol,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'secureops-http-smoke', version: '1.0.0' },
        },
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function rpc(response) {
  const text = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const line = text.split('\n').find((value) => value.startsWith('data: '));
    requireCheck(line, 'Missing JSON-RPC response.');
    return JSON.parse(line.slice(6));
  }
  return JSON.parse(text);
}

try {
  token = readFileSync(process.argv[2] ?? '.secrets/http-demo.token', 'utf8').trim();
  const denied = await request('tools/list', {}, false);
  requireCheck(denied.status === 401, 'Missing credential must be rejected.');
  await denied.text();
  const origin = await request('tools/list', {}, true, { origin: 'https://untrusted.example' });
  requireCheck(origin.status === 403, 'Untrusted origin must be rejected.');
  await origin.text();

  const listed = await request('tools/list');
  requireCheck(listed.status === 200, 'Authenticated discovery failed.');
  requireCheck(listed.headers.get('cache-control') === 'no-store', 'Missing no-store header.');
  const tools = (await rpc(listed)).result.tools.map((tool) => tool.name).sort();
  const expected = ['analyze_resource', 'get_resource', 'list_resources'];
  requireCheck(JSON.stringify(tools) === JSON.stringify(expected), 'Unexpected tool inventory.');
  const read = await rpc(
    await request('tools/call', {
      name: 'get_resource',
      arguments: { resourceId: 'res-aws-ec2-01' },
    }),
  );
  requireCheck(read.result?.isError !== true, 'Fictional resource read failed.');
  const resourceId = read.result?.structuredContent?.resource?.id;
  requireCheck(resourceId === 'res-aws-ec2-01', 'Unexpected fictional resource ID.');
  const mutation = await rpc(
    await request('tools/call', { name: 'execute_change', arguments: {} }),
  );
  requireCheck(
    mutation.error || mutation.result?.isError === true,
    'Workflow tool was accessible.',
  );
  console.log(JSON.stringify({ discovery: 'passed', tools: 3, read: 'passed', write: 'denied' }));
} catch {
  // Never echo a request, credential, response payload, or exception details.
  console.error('SecureOps HTTP smoke check failed. Check local listener setup and rate budget.');
  process.exitCode = 1;
}
