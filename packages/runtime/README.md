# @fortisai/mcp-runtime

Reusable, service-independent primitives demonstrated by the executable `unido-indstat-mcp` reference application:

- collision-safe Postgres and Vault namespace derivation;
- tenant and user/account scope normalization;
- authenticated async context propagation; and
- secret-aware output redaction.

The package does not register tools or start a server. Consumers retain their service-specific bootstrap and tool catalog. See the repository root for a complete working MCP server.
