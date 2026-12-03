const MCP_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id"
];

const MCP_RESPONSE_HEADERS = [
  "cache-control",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "retry-after"
];

const MCPIZE_IDENTITY_HEADERS = [
  "x-mcpize-user-id",
  "x-mcpize-server-id",
  "x-mcpize-subscription-id"
];

function readHeader(source, name) {
  return source instanceof Headers ? source.get(name) : source[name];
}

function selectHeaders(source, names) {
  const headers = new Headers();
  for (const name of names) {
    const value = readHeader(source, name);
    if (value !== undefined && value !== null) {
      headers.set(name, Array.isArray(value) ? value[0] : String(value));
    }
  }
  return headers;
}

export function createUpstreamClient({
  url,
  token,
  timeoutMs,
  proxyBootstrapToken = "",
  forwardMcpizeIdentity = false,
  fetchImpl = fetch
}) {
  if (!url || !token) {
    throw new Error("Upstream URL and OAuth token are required");
  }

  return {
    async request({ method, headers, body, signal }) {
      const headerNames = forwardMcpizeIdentity
        ? [...MCP_REQUEST_HEADERS, ...MCPIZE_IDENTITY_HEADERS]
        : MCP_REQUEST_HEADERS;
      const requestHeaders = selectHeaders(headers, headerNames);
      requestHeaders.set("authorization", `Bearer ${token}`);
      if (proxyBootstrapToken) {
        const userId = readHeader(headers, "x-mcpize-user-id");
        if (userId) {
          requestHeaders.set("x-mcp-proxy-platform", "mcpize");
          requestHeaders.set("x-mcp-proxy-user-id", String(userId));
          requestHeaders.set("x-mcp-proxy-token", proxyBootstrapToken);
        }
      }

      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
      timer.unref?.();
      const requestSignal = signal
        ? AbortSignal.any([signal, timeoutController.signal])
        : timeoutController.signal;

      let response;
      try {
        response = await fetchImpl(url, {
          method,
          headers: requestHeaders,
          body,
          redirect: "manual",
          signal: requestSignal
        });
      } finally {
        clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        throw Object.assign(
          new Error("Upstream MCP redirects are not allowed"),
          { status: 502 }
        );
      }

      return {
        status: response.status,
        headers: selectHeaders(response.headers, MCP_RESPONSE_HEADERS),
        body: response.body
      };
    }
  };
}
