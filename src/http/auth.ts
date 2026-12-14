import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { ConfigError, modeOfLoadedConfig, type HttpDemoConfig } from '../config.js';

const authorizationPattern = /^Bearer ([A-Za-z0-9._~-]{32,512})$/i;
const unauthorizedHeaders = Object.freeze({
  'www-authenticate': 'Bearer realm="secureops-demo"',
  'cache-control': 'no-store',
  'content-type': 'text/plain',
});
const unauthorizedText = 'Unauthorized.';

/** Compare a candidate with the configured secret only through fixed-size digests. */
export function createBearerVerifier(config: HttpDemoConfig): (header: unknown) => boolean {
  if (modeOfLoadedConfig(config) !== 'http-demo') {
    throw new ConfigError('HTTP authentication requires validated http-demo configuration.');
  }
  const expected = createHash('sha256').update(config.http.auth.token, 'utf8').digest();
  return (header) => {
    if (typeof header !== 'string' || header.length > 519) return false;
    const match = authorizationPattern.exec(header);
    const token = match?.[1];
    if (token === undefined || match?.[0].length !== header.length) return false;
    const candidate = createHash('sha256').update(token, 'utf8').digest();
    return timingSafeEqual(candidate, expected);
  };
}

export function unauthorizedHttpResponse(): Response {
  return new Response(unauthorizedText, { status: 401, headers: unauthorizedHeaders });
}

/** Check raw headers before Node/Fetch normalization can conceal duplicates. */
export function withHttpAuthentication(
  config: HttpDemoConfig,
  dispatch: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const verify = createBearerVerifier(config);
  return async (request, response) => {
    let count = 0;
    let rawValue: string | undefined;
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      if (request.rawHeaders[index]?.toLowerCase() === 'authorization') {
        count += 1;
        rawValue = request.rawHeaders[index + 1];
      }
    }
    const header = request.headers.authorization;
    if (count !== 1 || rawValue !== header || !verify(header)) {
      response.writeHead(401, unauthorizedHeaders);
      response.end(unauthorizedText);
      return;
    }
    await dispatch(request, response);
  };
}
