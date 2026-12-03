import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { collectCharges } from "./billing.js";

function writeJson(response, statusCode, value) {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function writeError(response, statusCode, message) {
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

function responseHeaders(headers) {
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

async function relayResponseBody({
  upstreamBody,
  upstreamHeaders,
  response,
  maxResponseBytes
}) {
  if (!upstreamBody) {
    response.end();
    return;
  }

  if (String(upstreamHeaders.get("content-type") ?? "").includes("text/event-stream")) {
    await pipeline(Readable.fromWeb(upstreamBody), response);
    return;
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of upstreamBody) {
    length += chunk.length;
    if (length > maxResponseBytes) {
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
  biller,
  logger = console
}) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (
      request.method === "GET" &&
      url.pathname === "/" &&
      request.headers["x-apify-container-server-readiness-probe"]
    ) {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("Ready\n");
      return;
    }

    if (request.method === "GET" && url.pathname === "/healthz") {
      writeJson(response, 200, { ok: true, upstreamConfigured: true });
      return;
    }

    if (url.pathname !== config.mcpPath) {
      writeError(response, 404, "Not found");
      return;
    }
    if (!["GET", "POST", "DELETE"].includes(String(request.method))) {
      writeError(response, 405, "Method not allowed");
      return;
    }
    if (config.requireApifyUserId && !request.headers["x-apify-user-id"]) {
      writeError(response, 401, "Missing Apify caller identity");
      return;
    }

    try {
      const body = request.method === "POST"
        ? await readRequestBody(request, config.maxRequestBytes)
        : undefined;
      const charges = body ? collectCharges(body, config.toolBilling) : [];
      const upstreamResponse = await upstream.request({
        method: request.method,
        headers: request.headers,
        body,
        signal: request.signal
      });

      if (upstreamResponse.status >= 200 && upstreamResponse.status < 300) {
        await biller.charge({
          requestId: request.headers["x-actor-request-id"],
          charges
        });
      }

      response.writeHead(
        upstreamResponse.status,
        responseHeaders(upstreamResponse.headers)
      );
      await relayResponseBody({
        upstreamBody: upstreamResponse.body,
        upstreamHeaders: upstreamResponse.headers,
        response,
        maxResponseBytes: config.maxResponseBytes
      });
    } catch (error) {
      const status = Number(error?.status) || 500;
      logger.error("MCP proxy request failed", {
        error: error?.message ?? "Unknown proxy error",
        status
      });
      if (!response.headersSent) {
        writeError(
          response,
          status === 500 ? 502 : status,
          status === 500 ? "Upstream MCP request failed" : error.message
        );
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
