import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

function writeJson(response, statusCode, value) {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function writeMcpError(response, statusCode, message) {
  writeJson(response, statusCode, {
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32000,
      message
    }
  });
}

async function readRequestBody(request, maxBytes) {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw Object.assign(new Error("Request body exceeds configured maximum"), {
      status: 413
    });
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) {
      throw Object.assign(new Error("Request body exceeds configured maximum"), {
        status: 413
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function copyResponseHeaders(headers) {
  const result = {};
  for (const name of [
    "cache-control",
    "content-type",
    "mcp-protocol-version",
    "mcp-session-id",
    "retry-after"
  ]) {
    const value = headers.get?.(name);
    if (value) {
      result[name] = value;
    }
  }
  return result;
}

async function relayResponse({
  response,
  body,
  headers,
  maxBytes
}) {
  if (!body) {
    response.end();
    return;
  }

  if (String(headers.get("content-type") ?? "").includes("text/event-stream")) {
    await pipeline(Readable.fromWeb(body), response);
    return;
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.length;
    if (length > maxBytes) {
      throw Object.assign(new Error("Upstream response exceeds configured maximum"), {
        status: 502
      });
    }
    chunks.push(Buffer.from(chunk));
  }
  response.end(Buffer.concat(chunks));
}

export function createProxyServer({
  config,
  upstream,
  logger = console
}) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.method === "GET" && url.pathname === config.healthPath) {
      writeJson(response, 200, {
        status: "healthy",
        upstreamConfigured: true
      });
      return;
    }

    if (url.pathname !== config.mcpPath) {
      writeMcpError(response, 404, "Not found");
      return;
    }
    if (!["GET", "POST", "DELETE"].includes(String(request.method))) {
      writeMcpError(response, 405, "Method not allowed");
      return;
    }
    if (config.requireMcpizeUserId && !request.headers["x-mcpize-user-id"]) {
      writeMcpError(response, 401, "Missing MCPize caller identity");
      return;
    }

    try {
      const body = request.method === "POST"
        ? await readRequestBody(request, config.maxRequestBytes)
        : undefined;
      const upstreamResponse = await upstream.request({
        method: request.method,
        headers: request.headers,
        body,
        signal: request.signal
      });

      response.writeHead(
        upstreamResponse.status,
        copyResponseHeaders(upstreamResponse.headers)
      );
      await relayResponse({
        response,
        body: upstreamResponse.body,
        headers: upstreamResponse.headers,
        maxBytes: config.maxResponseBytes
      });
    } catch (error) {
      const status = Number(error?.status) || 502;
      logger.error("MCPize proxy request failed", {
        error: error?.message ?? "Unknown proxy error",
        status
      });
      if (!response.headersSent) {
        writeMcpError(response, status, error.message ?? "Upstream MCP request failed");
      } else {
        response.destroy();
      }
    }
  });

  return {
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, resolve);
      });
    },
    address() {
      return server.address();
    },
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  };
}
