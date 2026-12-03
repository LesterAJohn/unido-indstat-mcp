const canonicalScopes = new Set([
  "mcp:invoke",
  "mcp:read",
  "mcp:write",
  "mcp:admin",
  "mcp:agent",
  "mcp:tenancy:admin",
  "mcp:proxy:initialize",
  "mcp:agent-config:admin"
]);

export function loadOAuth2Providers(source = process.env) {
  const names = String(source.MCP_HTTP_OAUTH2_PROVIDERS ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const normalized = names.map((name) => name.toUpperCase());
  if (new Set(normalized).size !== names.length || names.some((name) => !/^[a-z][a-z0-9_]*$/i.test(name))) {
    throw new Error("MCP_HTTP_OAUTH2_PROVIDERS must contain unique alphanumeric/underscore names starting with a letter");
  }
  return (names.length ? names : ["default"]).map((name) => {
    const prefix = names.length ? `MCP_HTTP_OAUTH2_${name.toUpperCase()}_` : "MCP_HTTP_OAUTH2_";
    const value = (key, fallback = "") => source[`${prefix}${key}`] ?? fallback;
    const duration = (key, fallback, allowZero = false) => {
      const number = Number(value(key, fallback));
      if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0)) {
        throw new Error(`${prefix}${key} must be ${allowZero ? "non-negative" : "positive"}`);
      }
      return number;
    };
    const introspectionUrl = value("INTROSPECTION_URL");
    if (names.length && !introspectionUrl) throw new Error(`${prefix}INTROSPECTION_URL is required`);
    if (introspectionUrl) {
      const url = new URL(introspectionUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error(`${prefix}INTROSPECTION_URL must be an HTTP(S) URL without embedded credentials`);
      }
    }
    const scopeMap = {};
    for (const entry of String(value("SCOPE_MAP")).split(",").map((item) => item.trim()).filter(Boolean)) {
      const match = /^([^\s,]+):(mcp:(?:invoke|read|write|admin|agent|tenancy:admin|proxy:initialize|agent-config:admin))$/.exec(entry);
      if (!match || Object.hasOwn(scopeMap, match[1]) || !canonicalScopes.has(match[2])) {
        throw new Error(`${prefix}SCOPE_MAP must contain unique provider.scope:mcp:scope entries`);
      }
      Object.defineProperty(scopeMap, match[1], { value: match[2], enumerable: true });
    }
    return {
      name, introspectionUrl,
      clientId: value("CLIENT_ID"),
      clientSecret: value("CLIENT_SECRET"),
      issuer: value("ISSUER"),
      requiredScopes: String(value("REQUIRED_SCOPES")).split(",").map((scope) => scope.trim()).filter(Boolean),
      requiredAudience: value("REQUIRED_AUDIENCE"),
      timeoutMs: duration("TIMEOUT_MS", "5000"),
      cacheTtlMs: duration("CACHE_TTL_MS", "30000", true),
      scopeMap
    };
  });
}
