import { loadConfig } from "./config.js";
import { createBiller } from "./billing.js";
import { createProxyServer } from "./server.js";
import { createUpstreamClient } from "./upstream.js";

const config = loadConfig();
const upstream = createUpstreamClient({
  url: config.upstreamUrl,
  token: config.upstreamToken,
  proxyBootstrapToken: config.proxyBootstrapToken,
  timeoutMs: config.requestTimeoutMs
});
const biller = createBiller({
  apiUrl: config.billingApiUrl,
  actorRunId: config.actorRunId,
  apifyToken: config.apifyToken,
  enabled: config.billingEnabled,
  timeoutMs: config.billingTimeoutMs
});
const server = createProxyServer({ config, upstream, biller });

await server.start();
console.log(
  `Apify MCP proxy listening on http://${config.host}:${config.port}${config.mcpPath}`
);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await server.close();
    console.log(`Apify MCP proxy stopped after ${signal}`);
  } catch (error) {
    console.error("Apify MCP proxy shutdown failed", error.message);
    process.exitCode = 1;
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
