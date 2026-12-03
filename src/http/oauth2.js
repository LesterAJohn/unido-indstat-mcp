import { createHash } from "node:crypto";

function parseScopes(scopeValue) {
  return String(scopeValue ?? "")
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function parseAudience(audValue) {
  if (Array.isArray(audValue)) {
    return audValue.map((item) => String(item));
  }

  if (typeof audValue === "string") {
    return [audValue];
  }

  return [];
}

function parseAllowedTenants(payload) {
  const value = payload.allowed_tenant_ids ?? payload.allowedTenantIds ?? payload.tenant_ids ?? payload.tenantIds;
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === "string") return value.split(/[,\s]+/).filter(Boolean);
  return payload.tenant_id ?? payload.tenantId ? [String(payload.tenant_id ?? payload.tenantId)] : [];
}

export function createOAuth2IntrospectionVerifier({
  introspectionUrl,
  clientId,
  clientSecret,
  requiredScopes = [],
  requiredAudience,
  name = "default",
  issuer,
  scopeMap = {},
  timeoutMs = 5000,
  cacheTtlMs = 30000,
  logger = console
}) {
  if (!introspectionUrl) {
    throw new Error("OAuth2 introspection URL is required when OAuth2 auth mode is enabled");
  }

  const cache = new Map();

  async function introspectToken(token) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const body = new URLSearchParams({ token });
      if (clientId && !clientSecret) {
        body.set("client_id", clientId);
      }

      const headers = {
        "content-type": "application/x-www-form-urlencoded"
      };

      if (clientId && clientSecret) {
        const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
        headers.authorization = `Basic ${credentials}`;
      }

      const response = await fetch(introspectionUrl, {
        method: "POST",
        headers,
        body: body.toString(),
        signal: controller.signal
      });

      if (!response.ok) {
        logger.warn(`OAuth2 introspection failed with status ${response.status}`);
        return { ok: false, reason: "introspection_failed" };
      }

      const payload = await response.json();
      if (!payload || payload.active !== true) {
        return { ok: false, reason: "inactive_token" };
      }

      if (payload.exp !== undefined && (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) * 1000 <= Date.now())) {
        return { ok: false, reason: "expired_token" };
      }
      if (issuer && payload.iss !== issuer) {
        return { ok: false, reason: "invalid_issuer" };
      }

      const tokenScopes = new Set(parseScopes(payload.scope));
      for (const scope of requiredScopes) {
        if (!tokenScopes.has(scope)) {
          return { ok: false, reason: `missing_scope:${scope}` };
        }
      }

      const tokenAudience = parseAudience(payload.aud);
      if (requiredAudience && !tokenAudience.includes(requiredAudience)) {
        return { ok: false, reason: "invalid_audience" };
      }

      return {
        ok: true,
        expiresAt: payload.exp === undefined ? undefined : Number(payload.exp) * 1000,
        metadata: {
          authMethod: "oauth2",
          provider: name,
          issuer: payload.iss ?? null,
          clientId: payload.client_id ?? null,
          subject: payload.sub ?? null,
          tenantId: payload.tenant_id ?? payload.tenantId ?? null,
          principalType: payload.principal_type ?? payload.principalType ?? (payload.account_id ?? payload.accountId ? "account" : "user"),
          principalId: payload.principal_id ?? payload.principalId ?? payload.account_id ?? payload.accountId ?? payload.user_id ?? payload.userId ?? payload.sub ?? null,
          userId: payload.user_id ?? payload.userId ?? payload.sub ?? null,
          accountId: payload.account_id ?? payload.accountId ?? null,
          allowedTenantIds: parseAllowedTenants(payload),
          scopes: Object.keys(scopeMap).length
            ? [...new Set([...tokenScopes].filter((scope) => Object.hasOwn(scopeMap, scope)).map((scope) => scopeMap[scope]))]
            : Array.from(tokenScopes),
          audience: tokenAudience
        }
      };
    } catch (error) {
      logger.warn("OAuth2 introspection request failed", error);
      return { ok: false, reason: "introspection_error" };
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async verify(token) {
      if (!token) {
        return { ok: false, reason: "missing_token" };
      }

      const key = createHash("sha256").update(token).digest("hex");
      const cached = cache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.result;
      }

      const result = await introspectToken(token);
      if (cache.size >= 1000) cache.delete(cache.keys().next().value);
      cache.set(key, {
        result,
        expiresAt: Math.min(Date.now() + cacheTtlMs, result.expiresAt ?? Infinity)
      });
      return result;
    }
  };
}

export function createMultiProviderOAuth2Verifier({ providers, logger = console }) {
  if (!Array.isArray(providers) || !providers.length) throw new Error("At least one OAuth2 provider is required");
  const verifiers = providers.map((provider) => ({
    issuer: provider.issuer,
    verifier: createOAuth2IntrospectionVerifier({ ...provider, logger })
  }));
  return {
    async verify(token) {
      if (!token) return { ok: false, reason: "missing_token" };
      let issuer;
      const parts = token.split(".");
      if (parts.length === 3) {
        try {
          issuer = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))?.iss;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          // Non-JWT opaque tokens may also contain dots.
        }
      }
      // The unverified issuer only narrows routing; introspection validates it.
      const candidates = issuer
        ? verifiers.filter((entry) => !entry.issuer || entry.issuer === issuer)
        : verifiers;
      for (const { verifier } of candidates) {
        const result = await verifier.verify(token);
        if (result.ok) return result;
      }
      return { ok: false, reason: "invalid_token" };
    }
  };
}
