# Changelog

Significant changes to this experimental personal hobby project are
recorded here.

## 0.4.0 - 2026-12-14

### Added

- Read-only Streamable HTTP entry at POST `/mcp`, using the SDK v2 per-request
  handler and compatible Node adapter. It exposes only `list_resources`,
  `get_resource`, and `analyze_resource` with a server-issued viewer identity.
- Single-operator demonstration Bearer authentication before MCP dispatch,
  using constant-time comparison of fixed-size digests and rejecting missing,
  malformed, incorrect, or ambiguous credentials without echoing secrets.
- Existing read-only SQLite and migration-readiness requirements, request and
  connection cleanup, bounded request bodies, and Host/Origin checks. The default
  listener binds to loopback on port 24063; configured ports use 24000–24999.
- HTTP setup and private random-secret provisioning guidance, plus authored
  authentication and transport regression contracts.
- Optional Docker HTTP profile with a loopback-only published port, private
  token-file mount, and readiness check. SQLite connections remain read-only;
  the data volume permits WAL shared-memory sidecars.

- Bounded process-local rate limiting before authentication and database access,
  with HTTP 429 and Retry-After, independent peer budgets and bounded memory.
- Regression tests for concurrent read-only requests and unauthorized floods.
- CI smoke checks for both compiled transports using a disposable demo database,
  with the HTTP check repeated after a restart. The [HTTP smoke client
  instructions](docs/http.md#reproduce-the-http-client-contract) cover local runs.

### Changed

- Upgrade MCP server/client to 2.4.0 and Node adapter to 2.1.2, with resolver-generated
  patched Hono dependencies and cross-spawn 7.1.2. Package and MCP server identity
  now use 0.4.0.

### Fixed

- Preserve `Cache-Control: no-store` on legacy streamed HTTP responses as well
  as modern responses and failures.
- Await in-progress request cleanup during shutdown and close each SDK instance
  once. Reuse immutable migration assets while rechecking each database schema.

### Limitations

- Authentication is a shared demonstration secret, not production OAuth/OIDC.
  Tokens have no built-in expiry or persistent rate limiting; rotation requires
  restarting the listener. No HTTP workflow writes or reviewer decisions exist.
- The default Docker Compose service remains stdio with no published HTTP port.
- Rate limiting is process-local, not a distributed abuse-prevention system.
  No public deployment, real infrastructure change or production security assurance
  is implied by this release.

## 0.3.0 - 2026-10-27

### Changed

- Updated README documentation to link to the new guided walkthrough.
- Expanded developer-facing documentation explaining the distinction between illustrative examples, automated demonstration results, and independently verified behavior.

### Added

- Step-by-step fictional resource governance walkthrough covering resource inspection, analysis, policy evaluation, change proposals, independent approval, simulated execution, and audit inspection.
- Eight annotated walkthrough images documenting an automated MCP Inspector and authenticated CLI demonstration, including the blocked execution before approval.
- Representative MCP tool inputs, structured results, and error examples in examples/sample-tool-results.json to help developers understand tool contracts without running the application.
- Screenshot provenance and capture documentation identifying the environment, test scenario, observed behavior, and verification limitations.
- Root-level development guidance covering architecture, security boundaries, and testing conventions.

### Limitations

- All resources, costs, and changes remain fictional and local.  The application does not interact with real cloud infrastructure.
- The runnable MCP server continues to use stdio; no publicly accessible HTTP endpoint is introduced.
- Walkthrough screenshots demonstrate an automated scenario, not independent human acceptance or comprehensive security verification.

## 0.2.0 - 2026-10-19

### Changed

- Project package metadata and the MCP server's advertised identity now use
  `0.2.0`. Authored factory, integration, stdio, and compiled smoke contracts
  compare the server identity with package metadata; test-client versions remain
  independent.
- The combined local and Docker check now runs the full test suite with V8
  coverage once. The configured gate requires 80% aggregate line and branch
  coverage separately for application, domain, and security source, while the
  report still includes the broader source tree.
- Security guidance now describes the implemented CLI review and execution
  rechecks, local audit-chain limits, and the internal-only HTTP factory.

### Added

- Allowlisted, level-filtered operational diagnostics on stderr for handled MCP
  tools and local CLI commands. Diagnostics keep raw requests, credentials,
  reviewer text, paths, and thrown errors out of structured records; they are
  separate from transactional audit events.
- Authored adversarial authorization and literal-data regression cases for
  forged approval or identity claims, malformed inputs, denied writes, and
  restricted audit output.
- Authored independently executing SQLite writer-contention cases and
  service-owned rollback cases for proposal, review, and simulated execution
  workflows.

### Limitations

- Resources and changes remain fictional and local. The runnable MCP transport
  is stdio; reviewer decisions still require the interactive authenticated CLI.
  No HTTP listener or live cloud integration is included.
- An OS user who can rewrite the SQLite file can also rewrite its audit chain;
  a deleted tail cannot be detected without a trusted external head record.

## 0.1.0 - 2026-10-13

Initial release.

### Added

- Local MCP server with eight tools for inspecting fictional resources,
  evaluating policy, proposing changes, and simulating approved changes.
- Fictional AWS, Azure, and GCP resources stored in local SQLite.
- Interactive CLI for reviewer enrollment, proposal review, audit
  inspection, and audit-chain verification.
- Guided demo covering proposals, independent review, and execution.
- Docker setup for running the app and checks without host dependencies.
- Bash setup instructions and MCP client examples.

### Limitations

- All resources and changes are simulated; no cloud accounts are accessed.
- The runnable MCP transport is stdio; no browser UI or HTTP listener
  is included.
- Intended for local experimentation on a trusted workstation.
