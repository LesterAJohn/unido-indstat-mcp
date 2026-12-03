import { loadConfig } from "./config.js";
import { createProxyServer } from "./server.js";
import { createUpstreamClient } from "./upstream.js";

const config = loadConfig();
const upstream = createUpstreamClient({
  url: config.upstreamUrl,
  token: config.upstreamToken,
  timeoutMs: config.requestTimeoutMs,
  proxyBootstrapToken: config.proxyBootstrapToken,
  forwardMcpizeIdentity: config.forwardMcpizeIdentity
});
const server = createProxyServer({ config, upstream });

await server.start();
console.log(
  `MCPize proxy listening on http://${config.host}:${config.port}${config.mcpPath}`
);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await server.close();
    console.log(`MCPize proxy stopped after ${signal}`);
  } catch (error) {
    console.error("MCPize proxy shutdown failed", error.message);
    process.exitCode = 1;
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
