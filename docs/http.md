# Authenticated read-only Streamable HTTP

The separate `http-demo` entry serves MCP Streamable HTTP at `/mcp` using SDK v2
`createMcpHandler` and the compatible Node adapter. Each request gets fresh SDK
state and an existing, read-only SQLite connection. It exposes exactly
`list_resources`, `get_resource`, and `analyze_resource`, with a server-issued
viewer identity. There are no workflow, reviewer, policy, or audit tools.

Every request requires `Authorization: Bearer <token>` before MCP dispatch or
request database access. The server compares fixed-size SHA-256 digests with
`timingSafeEqual`, rejects duplicate or combined credentials, and answers missing,
malformed, or incorrect credentials with the same fixed 401 response and Bearer
challenge. Credentials are not echoed or logged.

This is single-operator demonstration authentication, not production OAuth/OIDC.
Anyone holding the shared secret has the same read-only viewer access. Client
actor IDs, roles, query parameters, and identity headers grant no authority.

## Docker setup

The optional `http-demo` Compose service runs the compiled HTTP entry with
production dependencies and publishes only `127.0.0.1:24063`. The default service
continues to use stdio. From Bash in the repository root, build, seed absent
fictional resources, and generate a private token without host Node:

```bash
docker compose build secureops http-demo
docker compose run --rm -T secureops npm run db:seed -- --db-path data/demo/secureops-demo.db
mkdir -p .secrets
MSYS_NO_PATHCONV=1 docker compose run --rm -T --volume "$PWD/.secrets:/run/secrets" secureops node --input-type=module -e 'import { randomBytes } from "node:crypto"; import { writeFileSync } from "node:fs"; writeFileSync("/run/secrets/http-demo.token", randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });'
docker compose --profile http up -d --wait http-demo
```

Connect an MCP Streamable HTTP client to `http://127.0.0.1:24063/mcp`, supplying
the token privately as its Bearer Authorization header. No browser UI is served.
The token generator refuses to overwrite an existing file. On subsequent starts,
reuse the existing token and skip generation. The HTTP container mounts the
token file read-only and opens SQLite with a read-only connection and
`query_only` enforcement; it never seeds or migrates at startup. The data volume
allows filesystem writes because SQLite WAL readers may need shared-memory
sidecars even when the database connection forbids writes.
Seed is additive and preserves existing workflow state. Host demo data is separate
from Docker volume data.

```bash
docker compose restart http-demo
docker compose stop http-demo
```

After replacing the host token file, use
`docker compose --profile http up -d --wait --force-recreate http-demo` to refresh both
the file mount and in-memory credential. The listener binds a wildcard address
inside its container, with the explicit bind opt-in; Docker publishes it only on
host loopback and the application accepts only Host `127.0.0.1:24063`. Arbitrary
hostnames remain rejected. No public hosting is configured.

## Host Node setup

From Bash in the repository root, after installing dependencies, building, and
seeding the host demo database, generate a private secret from 32 cryptographically
random bytes. The command writes an ignored file without printing the credential
and refuses to overwrite an existing file:

```bash
mkdir -p .secrets
node --input-type=module -e 'import { randomBytes } from "node:crypto"; import { writeFileSync } from "node:fs"; writeFileSync(".secrets/http-demo.token", randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });'
```

Then start the listener:

```bash
export SECUREOPS_MODE=http-demo
export SECUREOPS_DB_PATH=./data/demo/secureops-demo.db
export SECUREOPS_HTTP_HOST=127.0.0.1
export SECUREOPS_HTTP_PORT=24063
export SECUREOPS_HTTP_ALLOWED_ORIGINS=http://127.0.0.1:24063
export SECUREOPS_HTTP_AUTH_TOKEN_FILE=./.secrets/http-demo.token
npm run start:http
```

The existing configuration accepts exactly one token source: a private file or
`SECUREOPS_HTTP_AUTH_TOKEN`. Configure only one; unset the environment-token
variable before using a file if it was previously set. Keep the file private and
out of source control; token length and syntax validation cannot prove randomness,
so use a generated secret rather than a memorable string. Clients must send the
credential in the Authorization header on every request, including initialization
and discovery; URL parameters and cookies are not credential sources. Client
configuration must obtain the secret privately, without embedding it in tracked
examples.

The token has no built-in expiry, user accounts, scopes, or persistent rate
limiting. To revoke or rotate it, replace the configured secret and restart the
listener; configuration is loaded once, so editing the file alone does not revoke
the in-memory credential. Keep direct HTTP connections on loopback. Any exposure
beyond the trusted local machine needs protected transport and a deployment
security design; the explicit public-bind flag does not provide TLS or OAuth.

Origins are an exact comma-separated allowlist; requests without an Origin header
are allowed.
Host must match the configured bind IP and port, including IPv6 brackets. For
the Docker wildcard bind `0.0.0.0`, Host must instead be `127.0.0.1` with the
configured port. This
development entry is intended for direct connections, without forwarded-host
handling. Ports must be in 24000–24999; the default bind is loopback. Non-loopback
binding also requires the existing explicit configuration opt-in.

Only POST `/mcp` is routed. Modern 2026 protocol requests use the SDK's per-request
envelope; older initialization requests use its stateless compatibility path.
GET/SSE session establishment and DELETE session state are not provided. Responses
may use the SDK's JSON or streamed response format. Bodies are limited to 64 KiB,
and ambiguous duplicate routing headers are rejected before SDK dispatch.

### Request limits

The listener admits at most 120 routed requests per socket peer in each
60-second process-local fixed window. The budget includes missing and incorrect
credentials, and the listener checks it before authentication, body parsing and
request database access. Excess requests receive 429, a positive Retry-After in
seconds and Cache-Control: no-store. The peer map holds at most 1,024 entries;
new peers are rejected when full until the next window. No client-provided
Forwarded or X-Forwarded-For value is trusted. Requests rejected by the initial
Host/Origin/path/method guards do not consume a routed-request budget.

The Node listener uses a 15-second request timeout, a 10-second headers timeout
and a 5-second keep-alive timeout. The rate window resets on listener restart;
clients sharing a socket peer also share a budget, including a reverse proxy or
Docker health probe when applicable. This simple limit does not bound all network
traffic, prevent distributed attacks, provide per-user quotas or replace a
production gateway. Keep the service local.

### Reproduce the HTTP client contract

With the default loopback listener running and the demo database seeded, run:

```bash
node scripts/smoke-http.mjs .secrets/http-demo.token
```

The Node 24 client reads the token privately from the file, never prints it,
uses the 2026-07-28 protocol headers, checks the exact three-tool list, reads a
fictional resource, and checks missing credentials, invalid Origin and denied
workflow-tool access. It does not create proposals or modify the database.
Run it again after a normal listener restart; do not reset the database. If a
local operator has exhausted the rate budget, honor Retry-After before retrying.
The existing [stdio smoke client](../scripts/smoke-stdio.mjs) exercises the full
local tool surface separately.

Startup checks the existing schema and migration journal without applying SQL.
Missing or outdated databases fail startup; the listener never creates, migrates,
seeds, or resets a database. Request completion, cancellation, setup failures, and
signal shutdown release the owned connections. Operational diagnostics go to
stderr and startup errors use fixed text.
Responses retain `Cache-Control: no-store`, including legacy streamed replies.
Shutdown waits for in-progress cleanup. SQL migration assets are loaded once per
handler; every request connection still checks the current schema and journal.
