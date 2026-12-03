import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { env } from "./config/env.js";
import { createMcpServer } from "./mcp/server.js";
import { createRuntimeServices } from "./services/runtime.js";

async function main() {
  if (env.transport.mode === "http") {
    await import("./http/index.js");
    return;
  }

  if (env.transport.mode === "both") {
    await import("./start-both.js");
    return;
  }

  const runtime = createRuntimeServices();

  const server = serveStdio(() =>
    createMcpServer({
      name: env.mcpServerName,
      version: env.mcpServerVersion,
      serviceClient: runtime.targetServiceClient,
      pgBossService: runtime.pgBossService,
      configStore: runtime.configStore,
      vaultService: runtime.vaultService
    })
  );

  const shutdown = async () => {
    await runtime.close().catch((error) => console.error("Runtime shutdown failed", error));
    await server.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("MCP server failed to start", error);
  process.exit(1);
});
