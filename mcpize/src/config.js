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

function booleanValue(name, value, fallback = false) {
  if (value === undefined || value === "") {
    return fallback;
  }
  if (String(value).toLowerCase() === "true") {
    return true;
  }
  if (String(value).toLowerCase() === "false") {
    return false;
  }
  throw new Error(`${name} must be either true or false`);
}

function parseUpstreamUrl(value) {
  let url;
  try {
    url = new URL(required("UPSTREAM_MCP_URL", value));
  } catch (error) {
    if (error?.message === "UPSTREAM_MCP_URL is required") {
      throw error;
    }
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

export function loadConfig(input = process.env) {
  return {
    host: "0.0.0.0",
    port: positiveInteger("PORT", input.PORT, 8080),
    mcpPath: "/mcp",
    healthPath: "/health",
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
    upstreamUrl: parseUpstreamUrl(input.UPSTREAM_MCP_URL),
    upstreamToken: required("UPSTREAM_OAUTH_TOKEN", input.UPSTREAM_OAUTH_TOKEN),
    proxyBootstrapToken: input.UPSTREAM_PROXY_BOOTSTRAP_TOKEN?.trim() ?? "",
    requireMcpizeUserId: Boolean(input.UPSTREAM_PROXY_BOOTSTRAP_TOKEN?.trim()),
    forwardMcpizeIdentity: booleanValue(
      "FORWARD_MCPIZE_IDENTITY",
      input.FORWARD_MCPIZE_IDENTITY,
      false
    )
  };
}
