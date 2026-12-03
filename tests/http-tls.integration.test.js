import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import https from "node:https";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHttpMcpServer } from "../src/http/server.js";
import { createMcpServer } from "../src/mcp/server.js";

const hasOpenssl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
const skipReason = hasOpenssl ? false : "openssl is required to generate the test certificate";

let certDir;
let certPath;
let keyPath;

before(async () => {
  if (!hasOpenssl) {
    return;
  }

  certDir = await mkdtemp(join(tmpdir(), "mcp-tls-"));
  certPath = join(certDir, "server.crt");
  keyPath = join(certDir, "server.key");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-keyout",
      keyPath,
      "-out",
      certPath
    ],
    { stdio: "ignore" }
  );
});

after(async () => {
  if (certDir) {
    await rm(certDir, { recursive: true, force: true });
  }
});

function createServiceClientMock() {
  return {
    getConnectionInfo() {
      return { baseUrl: "http://127.0.0.1:4000", authMode: "none" };
    },
    listKnownEndpoints() {
      return [];
    },
    async healthCheck() {
      return { status: 200, data: null };
    },
    async request(payload) {
      return { status: 200, ...payload };
    }
  };
}

function createTlsTestServer(tlsOverrides = {}) {
  const serviceClient = createServiceClientMock();
  return createHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    healthPath: "/healthz",
    authTokens: ["test-token"],
    trustedProxy: false,
    allowedOrigins: [],
    allowedIps: [],
    maxBodyBytes: 1024 * 1024,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 60,
    tls: {
      enabled: true,
      certPath,
      keyPath,
      ...tlsOverrides
    },
    createMcpServer: () =>
      createMcpServer({
        name: "unido-indstat-mcp",
        version: "0.1.0",
        serviceClient
      })
  });
}

function httpsRequest({ port, path, method = "GET", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers,
        rejectUnauthorized: false
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => resolve({ statusCode: res.statusCode, body: data }));
      }
    );
    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

test("HTTPS server serves health endpoint when TLS is enabled", { skip: skipReason }, async () => {
  const server = createTlsTestServer();
  assert.equal(server.protocol, "https");
  await server.start();

  try {
    const address = server.address();
    const response = await httpsRequest({ port: address.port, path: "/healthz" });
    assert.equal(response.statusCode, 200);
    const parsed = JSON.parse(response.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.transport, "http");
  } finally {
    await server.close();
  }
});

test("HTTPS server enforces bearer auth over TLS", { skip: skipReason }, async () => {
  const server = createTlsTestServer();
  await server.start();

  try {
    const address = server.address();
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" }
      }
    });

    const unauthorized = await httpsRequest({
      port: address.port,
      path: "/mcp",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    });
    assert.equal(unauthorized.statusCode, 401);

    const authorized = await httpsRequest({
      port: address.port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer test-token"
      },
      body: payload
    });
    assert.equal(authorized.statusCode, 200);
  } finally {
    await server.close();
  }
});

test("plain HTTP request to a TLS listener fails", { skip: skipReason }, async () => {
  const server = createTlsTestServer();
  await server.start();

  try {
    const address = server.address();
    await assert.rejects(
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: address.port, path: "/healthz" },
          (res) => resolve(res.statusCode)
        );
        req.on("error", reject);
        req.end();
      })
    );
  } finally {
    await server.close();
  }
});

test("TLS enabled without a certificate path fails fast", { skip: skipReason }, () => {
  assert.throws(
    () => createTlsTestServer({ certPath: "" }),
    /MCP_HTTP_TLS_CERT_PATH is required/
  );
});

test("TLS enabled without a key path fails fast", { skip: skipReason }, () => {
  assert.throws(
    () => createTlsTestServer({ keyPath: "" }),
    /MCP_HTTP_TLS_KEY_PATH is required/
  );
});

test("TLS enabled with an unreadable certificate fails fast", { skip: skipReason }, () => {
  assert.throws(
    () => createTlsTestServer({ certPath: "/nonexistent/server.crt" }),
    /Unable to read TLS certificate/
  );
});

test("tls disabled or omitted keeps the plain HTTP listener", async () => {
  const serviceClient = createServiceClientMock();
  const server = createHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    healthPath: "/healthz",
    authTokens: ["test-token"],
    trustedProxy: false,
    allowedOrigins: [],
    allowedIps: [],
    maxBodyBytes: 1024 * 1024,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 60,
    tls: { enabled: false, certPath: "", keyPath: "" },
    createMcpServer: () =>
      createMcpServer({
        name: "unido-indstat-mcp",
        version: "0.1.0",
        serviceClient
      })
  });

  assert.equal(server.protocol, "http");
  await server.start();

  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    assert.equal(response.status, 200);
  } finally {
    await server.close();
  }
});
