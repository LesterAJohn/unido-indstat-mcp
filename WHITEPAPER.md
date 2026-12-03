# unido-indstat-mcp: A Production-Oriented Reference Architecture for Model Context Protocol Servers

**Technical White Paper**
Version 1.0 · unido-indstat-mcp 0.1.0

---

## Abstract

The Model Context Protocol (MCP) has become the de facto standard for connecting AI agents and assistants to external systems. Most MCP servers in circulation, however, are thin, single-user, stateless wrappers around an API client: they run on a developer's workstation over stdio, hold credentials in environment variables, apply no caller authorization beyond process ownership, and disappear when the terminal closes.

**unido-indstat-mcp** is a complete, executable Node.js reference application that closes the gap between that pattern and a deployable, multi-tenant service. It pairs dual MCP transports (stdio and HTTP) with HashiCorp Vault–backed secret management, tenant/principal-scoped Postgres persistence, multi-provider OAuth 2.0 token introspection, scope-based tool authorization, redaction-by-default output handling, and an optional durable agent layer built on LangGraph, pg-boss, and the A2A (Agent-to-Agent) protocol.

This paper describes the solution architecture, explains how the skeleton is adapted and deployed against any environment that exposes a well-documented HTTP API, and contrasts the result with standard MCP deployments.

---

## 1. Problem Statement

### 1.1 The standard MCP deployment

A typical MCP server today is:

- **Local and single-user.** It runs over stdio, launched by one MCP client on one machine, with no concept of who is calling.
- **Credential-fragile.** API keys live in plaintext configuration files or environment variables, with no rotation, no audit, and no per-user separation.
- **Unauthorized.** Any tool the server exposes — including destructive mutations — is callable by anyone who can reach the process.
- **Leaky by default.** Tool responses pass upstream API payloads (tokens, PII, internal identifiers) directly into model context.
- **Stateless and ephemeral.** There is no durable configuration, no memory, no task history, and no way to run work that outlives the request or the client session.
- **Unscalable organizationally.** Serving a second user means running a second copy; serving a team means ad hoc infrastructure built per server.

These properties are acceptable for personal experimentation. They are disqualifying for shared, remote, or production use.

### 1.2 What a deployable MCP service requires

Moving an MCP integration into an environment shared by multiple users and agents introduces requirements that the protocol itself does not address:

| Requirement | Why it matters |
| --- | --- |
| Remote transport with authentication | Clients connect over the network; every request must be attributable to a verified identity. |
| Secret custody separate from configuration | Bearer tokens and inference credentials must never land in config tables, task rows, or logs. |
| Tool-level authorization | Read and mutate operations need different privileges; administration needs more again. |
| Tenancy | Data, configuration, memories, and tasks must be partitioned by tenant and principal, enforced server-side. |
| Durable execution | Long-running or scheduled agent work must survive process restarts and never execute inside an HTTP request handler. |
| Operational controls | Rate limits, body limits, IP/origin restrictions, health endpoints, TLS, and audit-friendly event storage. |

unido-indstat-mcp exists to supply all of the above as a working, tested starting point, so that integrating a new service is an adaptation exercise rather than an infrastructure project.

---

## 2. Solution Overview

unido-indstat-mcp is organized as a **reference application plus reusable contracts**:

- The **root application** is a complete, runnable MCP server: bootstrap, target-service adapter, tool registration, stdio and HTTP transports, Vault/Postgres wiring, LangGraph worker, A2A endpoint, deployment manifests, and integration tests. Everything integration-specific stays visible and reviewable.
- Three small **npm workspace packages** extract the stable, service-independent primitives so derived MCP repositories reuse tested behavior without copying it:

| Package | Contract |
| --- | --- |
| `@fortisai/mcp-runtime` | Namespace derivation, tenant/principal scope, authenticated context, redaction primitives |
| `@fortisai/mcp-agent-runtime` | Explicit worker activation and queue/checkpoint/scheduling prerequisite validation |
| `@fortisai/mcp-conformance` | Portable assertions that derived repositories still honor the required contracts |

This split is deliberate: the packages never become a hidden application framework. Provider clients, tool definitions, transports, persistence, and the agent engine remain in each MCP repository where they can be audited.

### 2.1 Capability summary

| Area | Capabilities |
| --- | --- |
| MCP access | stdio and HTTP `/mcp`, modern (2026-07-28) and legacy (2024–2025) protocol negotiation on the same endpoint, health checks, access logs, body/rate limits, IP/origin restrictions |
| Service integration | Target-service adapter, specialized tools, generic `service_api_request`, endpoint discovery, connection metadata, workflow suggestions |
| Authentication | Static token, Vault-indexed multi-user bearer tokens, or OAuth 2.0 introspection against multiple named providers — individually or combined |
| Authorization | Scope-based (`mcp:invoke`/`mcp:read`/`mcp:write`/`mcp:admin`/`mcp:agent`, plus delegated `mcp:tenancy:admin` and `mcp:agent-config:admin`) or admin-key policy, selected by `MCP_AUTHZ_MODE` |
| Secrets | Vault KV v2 custody, serialized and retried writes, token seeding/lifecycle tools, Vault Agent sink inspection, Raft production migration scaffold |
| Configuration | Tenant/principal-scoped Postgres config store with versioned migrations; secret-material writes are rejected and redirected to Vault |
| Tenancy administration | Explicit tenant/user/account directory with activation flags, delegated `tenancy_*` management tools, cross-user `agent_config_user_*` tools, and an atomic admin audit trail |
| Durable agent (optional) | LangGraph execution with Postgres checkpoints, revisioned per-principal agent configs, scoped semantic/episodic/procedural memories, learned declarative compositions |
| Scheduling | pg-boss cron and one-shot schedules, revocable capability grants, transactional dispatch, overlap skipping, reconciliation |
| A2A | Authenticated JSON-RPC goal/task endpoint at `/a2a` plus a public Agent Card at `/.well-known/agent-card.json` |

---

## 3. Architecture

### 3.1 Process topology

unido-indstat-mcp separates request handling from durable execution:

```mermaid
flowchart TD
    MCP[MCP clients] --> STDIO[Stdio process]
    MCP --> HTTP[HTTP process: /mcp]
    A2A[A2A clients] --> HTTP
    HTTP --> AUTH[Static / Vault-index token / OAuth introspection]
    AUTH --> TOOLS[Authenticated tool dispatch]
    STDIO --> TOOLS
    TOOLS --> REGISTRY[MCP tool and executable registry]
    REGISTRY --> API[Target-service API]
    REGISTRY --> PG[(Postgres: config, tasks, memories, schedules, grants)]
    REGISTRY --> VAULT[(Vault: secrets and inference credentials)]
    REGISTRY --> QUEUE[(pg-boss: task and schedule-trigger queues)]
    QUEUE --> WORKER[Dedicated supervised worker]
    WORKER --> ENGINE[LangGraph engine]
    ENGINE --> MODEL[OpenAI-compatible inference endpoint]
    ENGINE --> REGISTRY
```

| Process | Entry point | Responsibility |
| --- | --- | --- |
| MCP stdio | `src/index.js` | Serve tools with local/default principal context |
| MCP HTTP + A2A | `src/http/index.js` | Authenticate bearer requests, establish verified identity and scopes, serve tools, accept durable goals, publish the Agent Card |
| Combined launcher | `src/start-both.js` | Run stdio and HTTP as separate child processes |
| Agent worker | `src/agent/worker.js` | Consume task/trigger queues, supervise cron, reconcile schedules, restore task authority, run LangGraph |

Inference never runs inside an HTTP request. MCP and A2A calls *submit* durable tasks; the dedicated worker executes them, restoring the task's tenant, principal, authentication method, and granted scopes before invoking any tool.

> **Note — A2A communication is asynchronous only.** A2A clients never have a synchronous path to the LangGraph engine. A goal submission to `/a2a` inserts a durable task and enqueues a pg-boss job in one Postgres transaction, then returns a submission acknowledgment; the client retrieves status and results through subsequent `/a2a` task queries. Execution happens later in the dedicated worker process, which is the only component that runs LangGraph. If the worker is not running, goals are accepted and queued but never executed.
>
> Clients learn the retrieval contract from protocol and tool metadata rather than an in-band instruction. The Agent Card advertises `streaming: true`, `pushNotifications: false`, and `stateTransitionHistory: true`: A2A clients poll `GetTask` with the returned task id, or omit `returnImmediately` to receive streamed status updates on the submission call (bounded server-side wait over the Postgres task row); push notifications/webhooks are not supported. On the MCP surface, `agent_goal` is described as asynchronous and returns `202` with the submitted task plus a `nextAction` hint directing callers to poll `agent_task_status` for results. In both cases the status originates from the Postgres task row the worker updates — Postgres is the only channel between the HTTP process and the worker.

### 3.2 Data plane and namespacing

A single setting, `MCP_SERVER_NAME`, derives every persistence namespace:

- Postgres application tables use the `<name>_` prefix (e.g. `unido_indstat_mcp_agent_config`).
- LangGraph checkpoints live in a dedicated `<name>_langgraph` schema; pg-boss state in `<name>_pgboss`.
- Vault KV paths begin with `<name>/`.

Within those namespaces, every row — config, tasks, memories, schedules, grants, tenancy directory entries, admin audit records — carries tenant/principal ownership. Namespace separation isolates *applications*; tenant/principal scoping isolates *callers*; tool-level authorization governs *actions*. All three are enforced independently.

The division of custody is strict:

- **Vault holds secrets**: service credentials, HTTP bearer-token indexes, OAuth seed material, inference credentials (referenced from agent configs by relative `credentialRef`, never stored in Postgres). Secret writes are serialized through an internal queue and retried with exponential backoff.
- **Postgres holds configuration and state**: scoped config, revisioned agent configs, task history, tool registrations and execution events, memories, schedules, and grants. Config writes that contain recognizable secret material are rejected.

### 3.3 Transport and authentication

The HTTP transport requires `Authorization: Bearer …` on every `/mcp` request and supports three modes (`MCP_HTTP_AUTH_MODE`):

- **`token`** — static token or, with `MCP_HTTP_TOKEN_SOURCE=vault`, a Vault-stored multi-user token index. Tokens are stored as SHA-256 hashes with per-token user identity, active flags, and scopes, enabling per-user issuance and revocation without restarting the server.
- **`oauth2`** — RFC 7662 token introspection against one or more named providers (e.g. Okta and Keycloak simultaneously), each with its own introspection endpoint, issuer/audience/scope requirements, scope map, timeout, and bounded expiry-aware verification cache. The server is deliberately *not* an authorization server: it issues no tokens and performs no JWT/JWKS verification, keeping identity authority with the enterprise IdP.
- **`both`** — either strategy may authorize a request.

Operational request controls — body-size limits, windowed rate limits, origin and IP allowlists, trusted-proxy handling — are enforced at the transport.

### 3.4 Authorization model

`MCP_AUTHZ_MODE` selects how mutating and administrative tools are protected. The canonical administrative scopes separate global administration (`mcp:admin`), tenancy/user administration (`mcp:tenancy:admin`), and cross-user agent configuration (`mcp:agent-config:admin`). The global scope remains a compatibility super-scope.

| Mode | Behavior |
| --- | --- |
| `auto` (default) | OAuth-verified callers authorize with scopes (`mcp:write` for mutations, `mcp:admin` for administration). stdio and token callers retain the admin-key policy. |
| `admin-key` | Legacy per-call `authorizationKey` policy for all callers. |
| `oauth-scopes` | Scopes required everywhere; no key fallback. |

Provider scope maps translate IdP-native scopes (e.g. `api.write`) into the canonical capability set; with a non-empty map, only explicitly mapped scopes survive, so a forged raw `mcp:admin` claim in an upstream token is discarded. Neither scopes nor mappings bypass tenant/principal ownership checks — HTTP callers cannot select another principal via tool arguments, because scope is bound to the verified identity. Delegated admin scopes are tenant-bounded by the authenticated tenant and optional `allowedTenantIds`; tenancy and cross-user configuration mutations are separately audited.

Durable tasks persist the verified authentication *method and scopes* — never bearer tokens or admin keys — and the worker restores that authority at execution time. Scheduled tasks run under independently revocable, admin-issued capability grants rather than any stored credential.

Delegated administration is auditable by construction: tenancy mutations (`tenancy_*` tools) and cross-user agent-config mutations (`agent_config_user_*` tools) write the acting identity, auth method, granted scopes, target tenant/principal, resulting revision, and request id to a namespaced admin audit table in the same transaction as the change. Disabling a tenant or principal in the tenancy directory takes effect at the authentication boundary — subsequent HTTP/OAuth verification for that identity fails — without deleting any owned configuration, tasks, or history.

### 3.5 Output safety

Tool responses are redacted by default: sensitive fields are stripped before payloads reach model context unless `MCP_ALLOW_SENSITIVE_OUTPUT=true` is set explicitly. All tools return a uniform JSON envelope (`{ ok, status, data | error }`), making success/failure machine-checkable and keeping upstream error detail controlled.

### 3.6 Durable agent layer (optional)

The agent layer is strictly additive — the MCP server is fully functional without it.

- **Revisioned configuration.** Each tenant/principal gets an append-only revisioned agent config: OpenAI-compatible inference endpoint, Vault `credentialRef`, execution limits (`maxToolCalls`, `maxSteps`, time caps), permitted capabilities, and memory policy. Writes require admin authority and optimistic `expectedRevision` concurrency. HTTPS is required for non-loopback inference endpoints, and public hostnames resolving to private addresses are rejected (SSRF defense).
- **Durable tasks.** Task insertion and pg-boss enqueue commit in the **same Postgres transaction**, so an enqueue failure rolls back the task instead of stranding it. Stable task/job identities, scoped idempotency keys, and advisory execution locks prevent duplicate runs on delivery replay. (Exactly-once *external side effects* are not guaranteed after a crash; upstream operations should be idempotent.)
- **Scoped memory.** Semantic, episodic, procedural, and tool memories are stored per tenant/principal, retrieved with Postgres full-text search — no vector database required (see §3.7).
- **Learned compositions.** Successful multi-tool runs become declarative compositions (tool references, schemas, provenance, outcome metrics — no generated code) discoverable via a static `agent_compositions_list` / `agent_composition_run` pair, so new compositions never require tool-list notifications.
- **Scheduling.** Five-field cron (minute-or-coarser, timezone-aware) and future one-shot schedules create *fresh* durable tasks through transactional dispatch, with overlap skipping, skip-not-backfill missed-run semantics, run history, manual triggers, and startup/interval reconciliation.
- **A2A interoperability.** The HTTP process exposes an authenticated A2A JSON-RPC endpoint (`/a2a`) and a public Agent Card, letting Codex, Claude, VS Code, or any A2A-capable orchestrator delegate goals to the durable agent with idempotency-key deduplication — the same auth, body, and rate controls as MCP apply.

### 3.7 Agent memory model

The agent separates short-term execution state from long-term, cross-task memory:

- **Checkpoints (short-term).** Per-task LangGraph state is persisted in the derived `<name>_langgraph` Postgres schema under a per-task thread. Checkpoints exist for retry and resume continuity; they are not searchable memory.
- **Memory tables (long-term).** Four tenant/principal-scoped classes: **semantic** (facts added manually via the admin-gated `agent_memory_add`, with credential-resembling content rejected), **episodic** (success records of past runs), **procedural** (learned declarative tool compositions), and **tool** (per-tool usage/outcome summaries).

Memory enters execution exactly once, at run start: when enabled by the per-principal `memory` policy, the engine queries the owner's semantic, episodic, and procedural stores using the **task's goal text** as the search query (Postgres full-text search/`ILIKE`, no vector database), and appends up to `maxItems` truncated results to the system prompt labeled *untrusted reference material* — informing but never instructing the model, and never crossing tenant/principal boundaries. Memory is written back automatically only on success: with procedural memory enabled, a completed run transactionally registers its tool composition and records matching procedural, tool, and episodic memories, which is how compositions are "learned" from successful executions.

### 3.8 Failure, retry, and recovery semantics

A system failure does not silently lose agent work, but neither does every failure self-heal; the design makes recovery explicit where authority or cost is at stake:

| Failure | Behavior |
| --- | --- |
| Transient execution error within the job retry budget | Automatic pg-boss redelivery (default 3 retries; 10 for schedule occurrences); each attempt resumes from the LangGraph checkpoint |
| Error persisting past the retry budget | Task is terminally `failed`; it does **not** restart when the outage ends — the owner must call `agent_task_resume`, which continues from the pinned config revision and last checkpoint under the resuming caller's authorization |
| Worker offline at submission | Goal is accepted and durably queued (task + job commit atomically); it runs automatically when the worker returns |
| Worker crash mid-run | pg-boss redelivers; a per-task advisory lock prevents concurrent duplicates and the checkpoint preserves progress — external side effects remain at-least-once, so upstream operations should be idempotent |
| Enqueue failure at submission | The task insert rolls back; the caller sees the error and can retry with the same idempotency key |
| Scheduled occurrences missed during downtime | Skipped by design — no catch-up or backfill; the next occurrence runs if the schedule and its revocable grant remain active |

Cancellation is terminal: a canceled task is never retried or resumed automatically. Startup and interval reconciliation in the worker repairs orphaned submitted/no-job tasks and re-syncs schedule registrations after an outage.

---

## 4. Deploying Against an Environment with a Well-Documented API

The skeleton's central design assumption is that the target system exposes a **documented HTTP API**: known base URL, authentication method, endpoint catalog, request/response schemas, and error semantics. When that documentation exists, adaptation follows a mechanical path.

### 4.1 The adapter boundary

All upstream knowledge is encapsulated in a single adapter (`src/services/targetService.js`, ~160 lines in the reference implementation). The adapter owns:

- Base URL and path/query normalization
- Authentication (`none`, `bearer`, or `basic`, validated at construction)
- Timeouts and content-type-aware response parsing
- A `healthcheck` method

Everything above the adapter — transports, auth, authorization, redaction, persistence, agent — is service-agnostic and unchanged when the target API changes.

### 4.2 Three tiers of API exposure

A documented API maps onto the tool surface in three tiers:

1. **Discovery tools** — `service_list_endpoints`, `service_connection_info`, `service_health_check`, and `service_query_suggestion` let the model learn what the integration supports before acting. The endpoint catalog is populated directly from the API documentation.
2. **The generic gateway** — `service_api_request` exposes any documented endpoint (`method`, `path`, `query`, `body`, `headers`) through the adapter, with mutating methods automatically gated behind `mcp:write`/`mcp:admin` scopes or the admin key. For a well-documented API, this single tool provides immediate full coverage: the model composes calls from the documentation while the server enforces auth, authorization, normalization, and redaction.
3. **Specialized tools** — high-value or high-risk operations graduate into named tools with precise Zod-validated schemas, intent-revealing names, and documented prerequisites/failure modes (the reference implementation's `service_suspend_logging`, `service_get_drive_gpx`, etc.). Specialized tools give models clearer contracts and give operators narrower audit lines.

This tiering means deployment value is immediate (tier 1 + 2 on day one) and refinement is incremental (tier 3 as usage patterns emerge).

### 4.3 The onboarding path

Adaptation is codified in `agent/playbooks/service-onboarding.md` and supported by a workspace custom agent, skill, and the Build Service MCP prompt (§4.4), so the adaptation itself can be AI-assisted:

1. **Service contract** — enumerate operations (read vs. mutating), auth method, sensitive fields for redaction, transport and tenancy needs.
2. **Configuration** — add env validation in `src/config/env.js`; secrets go to Vault, configuration to Postgres, with `MCP_SERVER_NAME` as the single namespace source.
3. **Adapter** — implement the API client in `src/services`, including retries and `healthcheck`.
4. **Tool registration** — register tools in `src/mcp/server.js`; route reads freely, gate mutations, keep responses JSON-serializable and redactable.
5. **Runtime wiring** — construct the adapter in the entry points and pass it into `createMcpServer`.
6. **Tests** — integration tests covering auth gates, redaction, and unhappy paths, alongside the existing protocol/security/persistence suites and `@fortisai/mcp-conformance` assertions.
7. **Operations** — update the tool catalog, environment docs, and compose manifests.

### 4.4 Automated builds: the Build Service MCP prompt

The onboarding path above can be executed end-to-end by an AI agent. The repository ships a reusable task prompt, `.github/prompts/build-service-mcp.prompt.md` (**Build Service MCP**), that automates building a complete, service-specific MCP/agent repository from the skeleton using nothing more than the target API's documentation.

The prompt takes a small set of declarative inputs:

| Input | Purpose |
| --- | --- |
| `GitHub_Source_Account`, `Source_Repository_Name` | The skeleton to build from (preset to this repository; override only for an alternative source) |
| `GitHub_Destination_Account`, `Repository_Name` | The personal user account and name for the generated repository (the skeleton itself is never modified; organization destinations are out of scope) |
| `GitHub_Source_Token_Env`, `GitHub_Destination_Token_Env` | Optional names of environment variables holding a source read token and a destination create/push token — credentials are passed by environment reference, never as prompt content |
| `Repository_Creation_Mode` | `new` creates a standalone repository with recorded skeleton provenance (private-capable); `fork` forks the skeleton under the new name, preserving lineage so upstream improvements merge in via `git fetch upstream` |
| `MCP_SERVER_NAME` | The server identity and single namespace source for Vault paths and Postgres structures |
| `API_Documents` | Documentation URLs and/or local specification paths for the target API — the sole source of integration knowledge |
| `Local_GitHub_Directory` | Local parent directory for the working copy |
| `MCP_HTTP_TLS_ENABLED` | Explicit TLS default for generated deployment examples |

From these inputs, the agent validates the request, reads the API documentation, and delivers a new public repository containing the adapted service client and API tools, tenant isolation, Vault/Postgres persistence, a reproducible API inventory, tests, documentation, and GitHub Actions workflows. The skeleton's LangGraph agent infrastructure, A2A interface, durable worker, checkpointing, memory, and pg-boss scheduler are mandatory in every generated build, so each produced server is agent-capable by construction. Inference-provider settings and credentials are deliberately **not** build inputs: operators configure them securely post-deployment through the agent-config MCP tools, keeping model choice and credentials out of source control and CI.

The prompt is complemented by the workspace custom agent (`.github/agents/skeleton-services-mcp.agent.md`) and skill (`.github/skills/adapt-skeleton-service/SKILL.md`), which guide in-place adaptations of an existing checkout; the prompt is the path for producing a *new* repository per service. Together they make "well-documented API in, deployable MCP/agent server out" a repeatable, largely automated operation rather than a bespoke engineering effort.

### 4.5 Deployment topologies

| Topology | Mechanism | When |
| --- | --- | --- |
| Local developer | `npm run start:stdio`, registered directly in an MCP client | Development and personal use; no agent/inference setup needed |
| Full local stack | `docker-compose.yml`: Postgres, Raft-backed Vault, managed unseal-key init, MCP HTTP, agent worker | Integration development and evaluation |
| App-only / external services | `docker-compose.external.yml`: MCP HTTP + worker against externally managed Postgres and Vault (`POSTGRES_*`, `VAULT_ADDR`, `VAULT_TOKEN`) | Environments with existing database and secret infrastructure |
| Production TLS | Reverse-proxy termination (Nginx/Traefik/Envoy/ALB/Cloudflare Tunnel with `MCP_HTTP_TRUST_PROXY=true`), or native Node.js TLS (`MCP_HTTP_TLS_*`) | Remote MCP/A2A access |
| Vault production | `vault-production/` scaffold: Raft server-mode config, dev→prod conversion script (export, init, unseal, import), post-conversion hardening (audit device, policy, AppRole) | Promoting the secret store to production posture |

Server and worker processes are configured identically (`MCP_SERVER_NAME`, authorization mode, target-service settings, Vault access, application database) and must share one Postgres database so task insertion and queue dispatch commit atomically. Clients register `/mcp` for tools and, separately, use `/a2a` for agent delegation — the Agent Card at `/.well-known/agent-card.json` provides public discovery.

**Production reference topology.** The production shape combines the external-services and TLS rows above: a TLS-terminating proxy admits clients to one HTTP instance (or several behind edge rate limiting, since in-process limits and verification caches are process-local); a horizontally scalable worker fleet consumes the queues (per-task advisory locks make multiple workers safe); and managed Postgres plus a Raft-backed, audited Vault with AppRole or Vault Agent authentication provide state and secrets. One Postgres database is a single backup/restore point for all MCP-owned state; Vault is backed up with Raft snapshots.

```mermaid
flowchart LR
    C[MCP / A2A clients] --> LB[TLS proxy / edge rate limits]
    LB --> H[MCP HTTP + A2A instance]
    H --> PG[(Managed Postgres)]
    H --> V[(Raft Vault: AppRole / Vault Agent)]
    H --> IDP[Enterprise IdP introspection]
    W[Worker fleet] --> PG
    W --> V
    W --> M[Inference endpoint]
```

The operational source of truth — credential replacement inventory, hardening and scaling boundaries, backup/restore, upgrade ordering, and a readiness checklist — is the README's "Production Deployment" runbook.

### 4.6 Rollout sequence

A typical enterprise rollout against a documented API:

1. Implement the adapter and endpoint catalog from the API documentation — manually via the onboarding path (§4.3) or automatically via the Build Service MCP prompt (§4.4); verify with `npm test` and the stdio transport.
2. Replace every development placeholder using the credential inventory: Vault auth (AppRole/Vault Agent instead of a static root token), admin key, per-user bearer tokens or OAuth client secrets, and target-service credentials.
3. Stand up the external-services stack against managed Postgres and Vault; seed per-user bearer tokens (`npm run vault:seed-http-token`) or configure OAuth introspection against the enterprise IdP with a scope map.
4. Establish backup posture: scheduled Vault Raft snapshots with tested restore, and Postgres backups covering the single MCP-owned database.
5. Place a TLS-terminating proxy in front of `/mcp`, set origin/IP restrictions and rate limits (edge-enforced if running multiple HTTP instances), set `MCP_A2A_PUBLIC_URL`, and register the endpoint with HTTP-capable MCP clients.
6. Wire observability: `/healthz` liveness, worker reconciliation logs, failed-task and queue-depth monitoring, and Vault seal status.
7. Optionally enable the agent: store an inference credential in Vault, create an enabled per-principal agent config with bounded `permittedCapabilities`, start the dedicated worker fleet, and issue revocable grants before creating schedules.

---

## 5. Advantages over Standard MCP Deployments

| Dimension | Standard MCP deployment | unido-indstat-mcp |
| --- | --- | --- |
| Transport | stdio only, one local client | stdio **and** authenticated HTTP `/mcp`, modern + legacy protocol eras on one endpoint |
| Identity | None (process trust) | Static token, Vault-indexed per-user tokens, or multi-provider OAuth introspection with issuer/audience/scope enforcement |
| Tenancy | Single implicit user | Mandatory tenant/principal scoping across config, tasks, memories, schedules, and grants, enforced against verified identity |
| Secrets | Env vars / plaintext config | Vault custody with namespaced paths, serialized retried writes, seeding and lifecycle tooling, Raft production path |
| Tool authorization | All tools equally callable | Scope- or key-gated mutations and admin operations; per-agent `permittedCapabilities`; revocable schedule grants |
| Output hygiene | Raw API payloads into model context | Redaction by default; uniform `ok/status/data/error` envelope |
| State | None | Versioned, namespaced Postgres persistence; append-only revisioned agent configs with optimistic concurrency |
| Long-running work | Blocks the request, dies with the process | Transactional pg-boss dispatch to a supervised worker; checkpointed LangGraph execution; resumable, cancelable tasks |
| Scheduling | External cron hitting the API | In-system cron/one-shot schedules with grant-based authority, overlap skipping, history, and reconciliation |
| Agent interop | MCP tools only | A2A JSON-RPC endpoint + public Agent Card, so other agents can delegate goals, not just call tools |
| Credential propagation | Tokens often reused inside the server | Tasks persist *method + scopes*, never bearer tokens; workers restore authority; grants are independently revocable |
| Operational controls | None | Health endpoints, access logs, rate/body limits, IP/origin restrictions, TLS options, compose manifests |
| Reuse | Copy-paste between servers | Workspace contract packages + conformance suite; full test coverage (protocol, security, persistence, agent, scheduling) |
| Build automation | Hand-written per integration | Build Service MCP prompt generates a complete new MCP/agent repository from API documentation, plus a custom agent and skill for in-place adaptation |
| Multi-tool safety | Ad hoc | Schema-validated inputs, execution-event storage with redaction, bounded execution limits, SSRF-guarded inference endpoints |

Three advantages deserve emphasis:

1. **Separation of authority from execution.** Standard servers execute whatever they are asked with whatever credentials they hold. unido-indstat-mcp verifies identity at the transport, converts it into scoped authority, persists only that authority with durable work, and re-establishes it at execution time — so a stolen task row or log line never yields a credential.
2. **Durability without request coupling.** Agent work is submitted, queued transactionally, and executed by a supervised worker with checkpoints. Client disconnects, process restarts, and delivery replays do not lose or duplicate tasks.
3. **A reference, not a framework.** Every production-relevant behavior is visible application code validated by the test suite, while the invariants that must survive adaptation are pinned by small contract packages and conformance assertions. Teams get production patterns without surrendering auditability to a black box.

---

## 6. Cost Model and Economic Impact

The architectural advantages of §5 translate into measurable economics. Figures below are estimates with stated assumptions (loaded engineer cost of $150k–$200k/year), not benchmarks; actuals depend on team rates, API complexity, and scale.

### 6.1 Grounding metrics

Measured from this repository:

| Metric | Value |
| --- | --- |
| Reusable infrastructure code | ~8,200 LOC (MCP/HTTP/agent/services/config) plus ~600 LOC of Vault production scripts |
| Test suite | ~3,800 LOC, 117 test cases across 21 files (protocol, security, persistence, agent, scheduling) |
| Service-specific surface per integration | ~160-line adapter plus tool registrations |
| Reuse ratio | Over 95% of code is service-independent; a new integration touches ~2–5% of the codebase |

### 6.2 One-time build cost avoidance

Rebuilding what the skeleton ships — dual-transport MCP with protocol-era negotiation, multi-provider OAuth introspection with scope mapping, Vault custody and production Raft migration, tenant/principal persistence, transactional pg-boss dispatch, checkpointed LangGraph worker, A2A, grant-based scheduling, and the accompanying test suite — is realistically **4–9 engineer-months** of security-sensitive infrastructure work. At loaded rates this is an estimated **$70k–$150k avoided** on the first deployment; even discounting heavily for teams that would have cut scope, the avoidance is in the tens of thousands of dollars.

### 6.3 Marginal cost per additional integration

This is where the model compounds:

| Approach | Effort per new service | Estimated cost |
| --- | --- | --- |
| Conventional: fork or copy a wrapper, re-wire auth/secrets/deployment per server | 2–6 weeks | $8k–$30k |
| Skeleton manual onboarding path (§4.3) | 2–5 days (adapter, tools, tests) | $1.5k–$5k |
| Build Service MCP prompt (§4.4) — API documentation in, reviewed repository out | Hours plus ~1 day review | $0.5k–$1.5k |

Estimated savings of **$6k–$28k per integration — an ~85–95% reduction in marginal cost**. Across a ten-service portfolio: roughly $60k–$280k avoided. The prompt converts integration from an engineering project into a reviewed generation task, which is the largest and most defensible saving.

### 6.4 Infrastructure run-rate avoidance

| Avoided component | Why | Typical cost avoided |
| --- | --- | --- |
| Vector database and embedding pipeline | Memory uses Postgres full-text search (§3.7); no pgvector, no embedding API calls | $70–$500/month plus embedding tokens |
| Dedicated queue broker (Redis/SQS/RabbitMQ) | pg-boss rides the existing Postgres and gains transactional dispatch unavailable across two systems | $50–$300/month plus operations time |
| Authorization server build and operation | Introspection delegates to the IdP the organization already operates; no token issuance or JWKS infrastructure | 1–3 engineer-months one-time plus ongoing patching |
| Per-server infrastructure sprawl | One Postgres and one Vault serve N namespaced MCP servers; external compose mode reuses managed instances | Scales with N |

On the order of **$2k–$10k/year per deployment** in service costs, plus the operational burden of two to three fewer stateful systems to patch, back up, and page on.

### 6.5 LLM inference cost controls

Ongoing and often overlooked:

- **Compositions eliminate repeat inference.** A workflow learned once replays via `agent_composition_run` as a deterministic tool chain with zero model calls. A recurring eight-step agent task costing $0.05–$0.50/run in tokens, run 1,000 times a month, becomes approximately free after its first success — $50–$500/month per recurring workflow.
- **Hard spend caps per task.** `maxTokens`, `maxToolCalls`, `maxSteps`, and `timeLimitMs` bound worst-case cost; a looping agent cannot accumulate an unbounded bill.
- **Duplicate-spend prevention.** Idempotency keys, advisory locks, and delivery-replay protection mean retries and crashes do not pay for the same inference twice; checkpoint resume continues rather than restarts.
- **Skip-not-backfill schedules.** An outage never triggers a thundering herd of catch-up inference runs.
- **Bounded introspection caches** reduce per-request identity-provider traffic.

### 6.6 Risk-cost avoidance

Probabilistic but real:

- **Credential exposure.** Vault custody, secret-material rejection in config writes, redaction by default, and tasks persisting scopes rather than tokens structurally reduce leak surface. A single credential-leak incident (rotation, forensics, review) typically costs $10k–$50k or more; a breach, far more.
- **Audit and compliance reviews.** Documented security behavior, scoped audit events, and a visible (non-framework) implementation shorten security review cycles.
- **Fleet regression risk.** The conformance package pins invariants for every derived repository, so upgrades do not silently break N integrations.

### 6.7 Illustrative first-year scenario

A team deploying five integrations:

| Category | Conventional | unido-indstat-mcp + prompt | Savings |
| --- | --- | --- | --- |
| Platform build (auth, secrets, tenancy, durability) | ~$100k | $0 (inherited) | ~$100k |
| Five integrations | 5 × ~$15k = $75k | 5 × ~$1.5k = $7.5k | ~$67k |
| Extra infrastructure (vector DB, broker) | ~$5k/yr | $0 | ~$5k |
| Recurring-workflow inference (three workflows) | ~$7k/yr | ~$1k | ~$6k |
| **Total year one** | **~$187k** | **~$8.5k plus hardening/ops** | **~$150k–$175k (~80–90%)** |

### 6.8 Caveats

- The skeleton is explicitly not turnkey: hardening (TLS, Vault policies, credential replacement) remains a real, unavoided cost — budget one to two weeks per production deployment.
- Prompt-generated repositories still require qualified human review; the saving is in construction, not accountability.
- Savings concentrate at integration two and beyond; a team needing exactly one simple, local, single-user stdio tool would see little benefit.

The overall economics follow a classic platform curve: a one-time inherited investment (equivalent to roughly $70k–$150k of engineering) plus an ~85–95% lower marginal integration cost, with secondary run-rate savings from avoided infrastructure and inference-free composition replay.

---

## 7. Scope and Limitations

unido-indstat-mcp is an executable starter, not a turnkey product. Known boundaries:

- OAuth support is **introspection only** — the server is not an authorization server, token issuer, or JWT/JWKS verifier. Opaque tokens may be tried against multiple configured providers; configure only mutually trusted providers.
- Agent inference supports **OpenAI-compatible endpoints only**, with credentials resolved from Vault; no endpoint is supplied automatically.
- Transactional dispatch prevents duplicate *tasks*, not duplicate *external side effects* after a worker crash — upstream operations should be idempotent.
- Schedules use skip semantics for missed occurrences; there is no catch-up/backfill.
- Rate limits and verification caches are process-local; multi-instance deployments need edge-level coordination.
- Supplied compose credentials (e.g. placeholder `VAULT_TOKEN=root`) are development placeholders and must be replaced; TLS, policies, and hardening are deployment responsibilities, aided by the provided Vault production scaffold. The README's "Production Deployment" runbook — credential inventory, hardening checklist, scaling boundaries, backup/restore, and upgrade ordering — is the concrete closure of this gap.

---

## 8. Conclusion

unido-indstat-mcp reframes MCP server construction: instead of writing another stateless wrapper and later retrofitting authentication, tenancy, secret custody, and durability, teams start from a reference application in which those properties are already implemented, tested, and documented — and adapt one well-bounded layer, the service adapter and its tool registrations, to their target API.

For any environment with a well-documented HTTP API, the path from documentation to a secured, multi-tenant, agent-capable MCP deployment is: implement the adapter, catalog the endpoints, choose an authentication mode, pick a compose topology, and harden Vault — or hand the API documentation to the Build Service MCP prompt and let an AI agent generate the repository, tools, tests, and CI automatically. Everything a standard MCP deployment lacks — verified identity, scoped authorization, secret custody, redaction, durable and schedulable agent execution, and A2A interoperability — is already present in the skeleton.

---

## Appendix A: Key Repository References

| Concern | Location |
| --- | --- |
| Reference application entry points | `src/index.js`, `src/http/index.js`, `src/start-both.js`, `src/agent/worker.js` |
| Target-service adapter | `src/services/targetService.js` |
| Tool registration | `src/mcp/server.js` |
| Environment validation | `src/config/env.js` |
| OAuth introspection / authorization policy | `src/http/oauth2.js`, `src/auth/authorization.js` |
| Vault service and security/redaction | `src/services/vault.js`, `src/services/security.js` |
| Agent engine, registry, scheduling | `src/agent/` |
| Reusable contracts | `packages/runtime`, `packages/agent-runtime`, `packages/conformance` |
| Local / external / Vault-prod deployment | `docker-compose.yml`, `docker-compose.external.yml`, `vault-production/` |
| Onboarding playbook and templates | `agent/playbooks/service-onboarding.md`, `agent/templates/service-spec.md` |
| Automated build prompt, custom agent, and skill | `.github/prompts/build-service-mcp.prompt.md`, `.github/agents/skeleton-services-mcp.agent.md`, `.github/skills/adapt-skeleton-service/SKILL.md` |
| Full documentation | `README.md` |
