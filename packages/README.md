# Reusable packages

These packages capture stable infrastructure contracts without replacing the root executable reference application.

| Package | Intended consumers |
| --- | --- |
| `@fortisai/mcp-runtime` | Every managed Node MCP |
| `@fortisai/mcp-agent-runtime` | MCPs that ship the optional durable agent worker |
| `@fortisai/mcp-conformance` | Repository CI and migration validation |

Package boundaries are intentionally small. Provider-specific clients, tool definitions, server bootstrap, transports, persistence services, and agent implementation remain in each MCP repository. This keeps integration code reviewable and prevents a shared package from becoming a hidden application framework.

Versions are initially coordinated with this repository. Publishing is a separate release action; ordinary application builds use npm workspaces.
