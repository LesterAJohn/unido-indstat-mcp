function required(name, value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function positiveInteger(name, value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function validateUpstreamUrl(value) {
  const raw = required("UPSTREAM_MCP_URL", value);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("UPSTREAM_MCP_URL must be an absolute URL");
  }

  if (url.protocol !== "https:") {
    throw new Error("UPSTREAM_MCP_URL must use HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("UPSTREAM_MCP_URL must not contain embedded credentials");
  }
  if (url.hash) {
    throw new Error("UPSTREAM_MCP_URL must not contain a fragment");
  }
  return url;
}

function parseToolBilling(value) {
  if (value === undefined || value.trim() === "") {
    return new Map([["*", "tool-request"]]);
  }

  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("MCP_PROXY_TOOL_BILLING must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MCP_PROXY_TOOL_BILLING must be an object");
  }

  const entries = Object.entries(parsed);
  if (!entries.length) {
    throw new Error("MCP_PROXY_TOOL_BILLING must contain at least one tool/event mapping");
  }
  for (const [toolName, eventName] of entries) {
    if (!toolName || typeof eventName !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(eventName)) {
      throw new Error("MCP_PROXY_TOOL_BILLING values must be valid Apify event names");
    }
  }
  return new Map(entries);
}

export function loadConfig(input = process.env) {
  const upstreamUrl = validateUpstreamUrl(input.UPSTREAM_MCP_URL);
  const upstreamToken = required("UPSTREAM_OAUTH_TOKEN", input.UPSTREAM_OAUTH_TOKEN);
  const actorRunId = input.ACTOR_RUN_ID?.trim() ?? "";
  const apifyToken = input.APIFY_TOKEN?.trim() ?? "";
  const proxyBootstrapToken = input.UPSTREAM_PROXY_BOOTSTRAP_TOKEN?.trim() ?? "";

  if (Boolean(actorRunId) !== Boolean(apifyToken)) {
    throw new Error("ACTOR_RUN_ID and APIFY_TOKEN must be configured together");
  }
  if (!actorRunId && input.APIFY_PROXY_ALLOW_UNBILLED_LOCAL !== "true") {
    throw new Error(
      "ACTOR_RUN_ID and APIFY_TOKEN are required unless APIFY_PROXY_ALLOW_UNBILLED_LOCAL=true"
    );
  }

  return {
    host: "0.0.0.0",
    port: positiveInteger(
      "ACTOR_WEB_SERVER_PORT",
      input.ACTOR_WEB_SERVER_PORT,
      3001
    ),
    mcpPath: "/mcp",
    requestTimeoutMs: positiveInteger(
      "UPSTREAM_REQUEST_TIMEOUT_MS",
      input.UPSTREAM_REQUEST_TIMEOUT_MS,
      30_000
    ),
    maxRequestBytes: positiveInteger(
      "MCP_PROXY_MAX_REQUEST_BYTES",
      input.MCP_PROXY_MAX_REQUEST_BYTES,
      1_048_576
    ),
    maxResponseBytes: positiveInteger(
      "MCP_PROXY_MAX_RESPONSE_BYTES",
      input.MCP_PROXY_MAX_RESPONSE_BYTES,
      10_485_760
    ),
    upstreamUrl,
    upstreamToken,
    proxyBootstrapToken,
    actorRunId,
    apifyToken,
    billingApiUrl: new URL(
      String(input.APIFY_API_BASE_URL ?? "https://api.apify.com").replace(/\/+$/, "")
    ),
    billingTimeoutMs: positiveInteger(
      "MCP_PROXY_BILLING_TIMEOUT_MS",
      input.MCP_PROXY_BILLING_TIMEOUT_MS,
      10_000
    ),
    toolBilling: parseToolBilling(input.MCP_PROXY_TOOL_BILLING),
    billingEnabled: Boolean(actorRunId && apifyToken),
    requireApifyUserId: Boolean(actorRunId || proxyBootstrapToken)
  };
}
