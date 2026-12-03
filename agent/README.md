# Agent Structure

This directory stores project-specific playbooks used by the workspace custom agent for adapting this skeleton into MCP servers for additional services.

## Contents

- `playbooks/service-onboarding.md`: Step-by-step checklist for adding a new service integration to the MCP skeleton.
- `templates/service-spec.md`: Structured input template for describing a new service integration request.
- `.github/skills/adapt-skeleton-service/SKILL.md`: Workspace skill for invoking structured service adaptation tasks from chat.

## How It Is Used

The VS Code custom agent at `.github/agents/skeleton-services-mcp.agent.md` uses this material as implementation guidance when asked to:

- Add a new external service integration
- Expose service operations as MCP tools
- Keep security defaults (redaction and authorization)
- Preserve dual transport behavior (stdio and HTTP)
- Preserve HTTP auth modes (token, oauth2, both)
- Keep secrets in Vault and config in Postgres
- Maintain multi-tenant defaults (Vault token fallback tenant/user or tenant/account and Postgres config tenant/principal defaults)
- Preserve Vault Raft persistence patterns in both local and production compose stacks
- Preserve bearer-token seeding for user access provisioning, exposed both as a CLI helper and an MCP tool
- Preserve OAuth access-token seeding for user access provisioning, exposed both as a CLI helper and an MCP tool
- Preserve startup ordering that runs the managed unseal key init helper before Vault starts
- Preserve support for external Vault and Postgres services via app-only compose startup
- Treat `MCP_SERVER_NAME` as the single naming source for current Vault prefixes, Postgres tables, LangGraph checkpoint schema, and pg-boss schema; use `APP_NAME` only for explicit legacy migration, with tenant/principal data scope nested underneath
- Add tests and documentation updates
