const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id"
];

const FORWARDED_RESPONSE_HEADERS = [
  "cache-control",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "retry-after"
];

function selectHeaders(source, names) {
  const headers = new Headers();
  for (const name of names) {
    const value = readHeader(source, name);
    if (value !== undefined) {
      headers.set(name, Array.isArray(value) ? value[0] : String(value));
    }
  }
  return headers;
}

function readHeader(source, name) {
  return source instanceof Headers ? source.get(name) : source[name];
}

export function createUpstreamClient({
  url,
  token,
  proxyBootstrapToken = "",
  timeoutMs,
  fetchImpl = fetch
}) {
  if (!url || !token) {
    throw new Error("Upstream URL and OAuth token are required");
  }

  return {
    async request({ method, headers, body, signal }) {
      const requestHeaders = selectHeaders(headers, FORWARDED_REQUEST_HEADERS);
      requestHeaders.set("authorization", `Bearer ${token}`);

      const requestId = readHeader(headers, "x-actor-request-id");
      if (requestId) {
        requestHeaders.set("x-actor-request-id", String(requestId));
      }
      if (proxyBootstrapToken) {
        const userId = readHeader(headers, "x-apify-user-id");
        if (userId) {
          requestHeaders.set("x-mcp-proxy-platform", "apify");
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
        headers: selectHeaders(response.headers, FORWARDED_RESPONSE_HEADERS),
        body: response.body
      };
    }
  };
}
