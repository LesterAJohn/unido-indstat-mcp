# @fortisai/mcp-agent-runtime

Shared activation and safety contract for optional MCP agent workers. It validates queue, checkpoint, scheduling, and pg-boss prerequisites before an application starts autonomous processing.

The executable worker, LangGraph engine, A2A endpoint, tool registry, and scheduling implementation remain visible in the root reference application. This keeps `unido-indstat-mcp` useful as a model while giving other MCP repositories a stable compatibility boundary.
