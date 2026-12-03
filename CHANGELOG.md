# Changelog

## 0.1.0

Initial release of unido-indstat-mcp, built from the skeleton-mcp reference
architecture (https://github.com/LesterAJohn/skeleton-mcp, commit
bfbf26a6939a3c3c387a34bd2461f1bb5d0b8eec).

- Dedicated MCP tools for all 49 documented UNIDO Statistics Portal frontend
  and SDMX 3.0 API operations, generated from the committed OpenAPI documents.
- Reproducible API inventory (`npm run inventory:generate` / `inventory:check`)
  with endpoint-to-tool coverage reporting.
- Read-only schema discovery (`unido_operation_schema`) and query suggestion
  tooling with schema-valid, never-executed example calls.
- Scoped inference credential lifecycle tools
  (`agent_credential_set|rotate|delete|inspect`).
- Full skeleton feature set retained: stdio/HTTP transports, OAuth2/token
  authentication, tenant/principal isolation, Vault secret storage, Postgres
  configuration, LangGraph agent with A2A, durable pg-boss scheduling, and the
  dedicated agent worker.
