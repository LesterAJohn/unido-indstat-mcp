import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";

import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { withAuthenticatedContext } from "../auth/context.js";

function normalizePath(path) {
  if (!path || path === "/") {
    return "/";
  }
  return path.startsWith("/") ? path : `/${path}`;
}

function stripPort(host) {
  if (!host) {
    return "";
  }

  const trimmed = host.trim();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }

  return trimmed.split(":")[0];
}

function normalizeIp(ip) {
  if (!ip) {
    return "";
  }

  if (ip.startsWith("::ffff:")) {
    return ip.slice(7);
  }

  return ip;
}

function getRequestIp(req, trustedProxy) {
  if (trustedProxy) {
    const forwardedFor = req.headers["x-forwarded-for"];
    const first = Array.isArray(forwardedFor)
      ? forwardedFor[0]
      : String(forwardedFor ?? "").split(",")[0];
    const forwardedIp = normalizeIp(String(first ?? "").trim());
    if (forwardedIp) {
      return forwardedIp;
    }
  }

  return normalizeIp(req.socket?.remoteAddress ?? "");
}

function hashToken(token) {
  return createHash("sha256").update(token).digest();
}

function tokenMatches(tokenDigests, candidate) {
  if (!candidate) {
    return false;
  }

  const digest = hashToken(candidate);
  return tokenDigests.some((knownDigest) => {
    if (knownDigest.length !== digest.length) {
      return false;
    }

    return timingSafeEqual(knownDigest, digest);
  });
}

function parseBearerToken(headerValue) {
  if (!headerValue) {
    return "";
  }

  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const match = /^Bearer\s+(.+)$/i.exec(String(value).trim());
  return match ? match[1].trim() : "";
}

function createRateLimiter({ windowMs, maxRequests }) {
  const buckets = new Map();

  return {
    check(key) {
      const now = Date.now();
      const bucketKey = key || "unknown";
      const bucket = buckets.get(bucketKey);

      if (!bucket || now - bucket.windowStart >= windowMs) {
        buckets.set(bucketKey, { count: 1, windowStart: now });
        return { allowed: true, remaining: Math.max(maxRequests - 1, 0) };
      }

      if (bucket.count >= maxRequests) {
        return { allowed: false, remaining: 0 };
      }

      bucket.count += 1;
      return { allowed: true, remaining: Math.max(maxRequests - bucket.count, 0) };
    }
  };
}

function writeJson(res, statusCode, payload) {
  if (res.headersSent) {
    return;
  }

  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function writeJsonRpcError(res, statusCode, message, code = -32000) {
  writeJson(res, statusCode, {
    jsonrpc: "2.0",
    error: {
      code,
      message
    },
    id: null
  });
}

async function readJsonBody(req, maxBytes) {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (declaredLength > maxBytes) {
    throw Object.assign(new Error("Request body exceeds configured maximum"), { status: 413 });
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      throw Object.assign(new Error("Request body exceeds configured maximum"), { status: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON"), { status: 400 });
  }
}

function createAccessLogger({ logger = console }) {
  return ({ req, path, statusCode, startTime, requestId, ip }) => {
    const durationMs = Date.now() - startTime;
    const log = {
      event: "mcp_http_access",
      time: new Date().toISOString(),
      requestId,
      method: req.method,
      path,
      statusCode,
      durationMs,
      ip,
      userAgent: req.headers["user-agent"] ?? null
    };

    logger.info(JSON.stringify(log));
  };
}

function readTlsFile(path, label) {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Error(`Unable to read ${label} at "${path}": ${error.message}`);
  }
}

function resolveTlsOptions(tls) {
  if (!tls || !tls.enabled) {
    return null;
  }

  if (!tls.certPath) {
    throw new Error("MCP_HTTP_TLS_CERT_PATH is required when MCP_HTTP_TLS_ENABLED=true");
  }

  if (!tls.keyPath) {
    throw new Error("MCP_HTTP_TLS_KEY_PATH is required when MCP_HTTP_TLS_ENABLED=true");
  }

  const options = {
    cert: readTlsFile(tls.certPath, "TLS certificate (MCP_HTTP_TLS_CERT_PATH)"),
    key: readTlsFile(tls.keyPath, "TLS private key (MCP_HTTP_TLS_KEY_PATH)"),
    minVersion: tls.minVersion || "TLSv1.2"
  };

  if (tls.keyPassphrase) {
    options.passphrase = tls.keyPassphrase;
  }

  return options;
}

export function createHttpMcpServer({
  host,
  port,
  mcpPath,
  healthPath,
  authMode = "token",
  authTokens,
  tokenVerifier,
  oauth2Verifier,
  identityResolver,
  trustedProxy,
  allowedOrigins,
  allowedIps,
  maxBodyBytes,
  rateLimitWindowMs,
  rateLimitMaxRequests,
  tls,
  a2aService,
  a2aPath = "/a2a",
  a2aCardPath = "/.well-known/agent-card.json",
  createMcpServer,
  logger = console
}) {
  const hasStaticTokens = Array.isArray(authTokens) && authTokens.length > 0;
  if ((authMode === "token" || authMode === "both") && !tokenVerifier && !hasStaticTokens) {
    throw new Error("MCP_HTTP_AUTH_TOKENS must include at least one bearer token for HTTP transport");
  }

  if ((authMode === "oauth2" || authMode === "both") && !oauth2Verifier) {
    throw new Error("OAuth2 verifier is required when MCP_HTTP_AUTH_MODE is oauth2 or both");
  }

  const normalizedMcpPath = normalizePath(mcpPath);
  const normalizedHealthPath = normalizePath(healthPath);
  const normalizedA2aPath = normalizePath(a2aPath);
  const normalizedA2aCardPath = normalizePath(a2aCardPath);
  const tokenDigests = hasStaticTokens ? authTokens.map((token) => hashToken(token)) : [];
  const rateLimiter = createRateLimiter({
    windowMs: Math.max(rateLimitWindowMs, 1),
    maxRequests: Math.max(rateLimitMaxRequests, 1)
  });
  const accessLog = createAccessLogger({ logger });
  const mcpHandler = createMcpHandler(createMcpServer, {
    maxRequestBodySize: maxBodyBytes,
    onerror(error) {
      logger.error("Unhandled HTTP MCP server error", error);
    }
  });
  const handleMcpRequest = toNodeHandler(mcpHandler, {
    maxRequestBodySize: maxBodyBytes,
    onerror(error) {
      logger.error("Unhandled HTTP MCP server error", error);
    }
  });

  const tlsOptions = resolveTlsOptions(tls);
  const requestHandler = async (req, res) => {
    const startTime = Date.now();
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    const requestId = req.headers["x-request-id"] ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const ip = getRequestIp(req, trustedProxy);
    let finalized = false;

    const finalize = (statusCode) => {
      if (finalized) {
        return;
      }
      finalized = true;
      accessLog({ req, path, statusCode, startTime, requestId, ip });
    };

    try {
      if (req.method === "GET" && path === normalizedHealthPath) {
        writeJson(res, 200, {
          ok: true,
          status: 200,
          transport: "http",
          path: normalizedMcpPath
        });
        finalize(200);
        return;
      }

      const isMcpPath = path === normalizedMcpPath;
      const isA2aPath = Boolean(a2aService) && path === normalizedA2aPath;
      const isA2aCardPath = Boolean(a2aService) && path === normalizedA2aCardPath;
      if (!isMcpPath && !isA2aPath && !isA2aCardPath) {
        writeJsonRpcError(res, 404, "Not found");
        finalize(404);
        return;
      }

      const method = String(req.method ?? "").toUpperCase();
      const methodAllowed = isMcpPath
        ? ["GET", "POST", "DELETE"].includes(method)
        : isA2aCardPath
          ? method === "GET"
          : method === "POST";
      if (!methodAllowed) {
        writeJsonRpcError(res, 405, "Method not allowed");
        finalize(405);
        return;
      }

      if (allowedIps.length > 0 && !allowedIps.includes(ip)) {
        writeJsonRpcError(res, 403, "Forbidden: IP address is not allowed");
        finalize(403);
        return;
      }

      const origin = String(req.headers.origin ?? "").trim();
      if (allowedOrigins.length > 0 && origin && !allowedOrigins.includes(origin)) {
        writeJsonRpcError(res, 403, "Forbidden: origin is not allowed");
        finalize(403);
        return;
      }

      const hostHeader = stripPort(String(req.headers.host ?? ""));
      if (allowedOrigins.length > 0 && !origin && hostHeader && !allowedOrigins.includes(hostHeader)) {
        writeJsonRpcError(res, 403, "Forbidden: host is not allowed");
        finalize(403);
        return;
      }

      const rateCheck = rateLimiter.check(ip);
      if (!rateCheck.allowed) {
        res.setHeader("Retry-After", String(Math.ceil(rateLimitWindowMs / 1000)));
        writeJsonRpcError(res, 429, "Too many requests");
        finalize(429);
        return;
      }

      if (isA2aCardPath) {
        res.setHeader("cache-control", "public, max-age=300");
        writeJson(res, 200, a2aService.card);
        finalize(200);
        return;
      }

      const bearerToken = parseBearerToken(req.headers.authorization);
      const tokenResult =
        authMode === "token" || authMode === "both"
          ? tokenVerifier
            ? await tokenVerifier.verify(bearerToken)
            : { ok: tokenMatches(tokenDigests, bearerToken), metadata: null }
          : { ok: false };
      const oauth2Result =
        !tokenResult.ok && (authMode === "oauth2" || authMode === "both")
          ? await oauth2Verifier.verify(bearerToken)
          : { ok: false };
      const authenticated = tokenResult.ok
        ? { ...tokenResult, metadata: tokenResult.metadata ? { ...tokenResult.metadata, authMethod: "token" } : null }
        : { ...oauth2Result, metadata: oauth2Result.metadata ? { ...oauth2Result.metadata, authMethod: "oauth2" } : null };

      if (!authenticated.ok) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="mcp"');
        writeJsonRpcError(res, 401, "Unauthorized");
        finalize(401);
        return;
      }
      const metadata = identityResolver
        ? await identityResolver.resolve(req.headers, authenticated.metadata ?? null)
        : authenticated.metadata ?? null;

      res.once("finish", () => {
        finalize(res.statusCode || 200);
      });
      res.once("close", () => {
        finalize(res.writableFinished ? res.statusCode || 200 : 499);
      });
      if (isA2aPath) {
        if (!String(req.headers["content-type"] ?? "").toLowerCase().includes("application/json")) {
          writeJsonRpcError(res, 415, "A2A JSON-RPC endpoint requires application/json", -32600);
          finalize(415);
          return;
        }
        const requestBody = await readJsonBody(req, maxBodyBytes);
        const response = await a2aService.handle(requestBody, {
          identity: metadata,
          requestId
        });
        if (response && typeof response[Symbol.asyncIterator] === "function") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive"
          });
          for await (const event of response) {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          }
          res.end();
          finalize(200);
        } else {
          writeJson(res, 200, response);
          finalize(200);
        }
        return;
      }
      await withAuthenticatedContext(
        { metadata, requestId, ip },
        () => handleMcpRequest(req, res)
      );
    } catch (error) {
      const status = Number(error?.status);
      if ([400, 401, 403, 413].includes(status)) {
        writeJsonRpcError(
          res,
          status,
          error.message,
          status === 400 || status === 413 ? -32600 : -32001
        );
        finalize(status);
      } else {
        logger.error("Unhandled HTTP MCP/A2A server error", error);
        writeJsonRpcError(res, 500, "Internal server error", -32603);
        finalize(500);
      }
    }
  };

  const server = tlsOptions
    ? https.createServer(tlsOptions, requestHandler)
    : http.createServer(requestHandler);

  return {
    host,
    port,
    protocol: tlsOptions ? "https" : "http",
    mcpPath: normalizedMcpPath,
    a2aPath: normalizedA2aPath,
    a2aCardPath: normalizedA2aCardPath,
    healthPath: normalizedHealthPath,
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
    },
    address() {
      return server.address();
    },
    async close() {
      await mcpHandler.close();
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}
