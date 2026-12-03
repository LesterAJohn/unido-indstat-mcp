import { timingSafeEqual } from "node:crypto";

const PROXY_PLATFORM_HEADER = "x-mcp-proxy-platform";
const PROXY_USER_HEADER = "x-mcp-proxy-user-id";
const PROXY_TOKEN_HEADER = "x-mcp-proxy-token";

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function normalizedUserId(value) {
  const userId = String(value ?? "").trim();
  if (!userId || userId.length > 256 || /[\u0000-\u001f\u007f]/.test(userId)) {
    throw Object.assign(new Error("Invalid proxy caller identity"), { status: 401 });
  }
  return userId;
}

function tokensMatch(expected, candidate) {
  if (!expected || !candidate) return false;
  const expectedBuffer = Buffer.from(expected);
  const candidateBuffer = Buffer.from(candidate);
  return expectedBuffer.length === candidateBuffer.length &&
    timingSafeEqual(expectedBuffer, candidateBuffer);
}

export function createTrustedProxyIdentityResolver({ secrets = {} } = {}) {
  const normalizedSecrets = Object.fromEntries(
    Object.entries(secrets)
      .map(([platform, secret]) => [String(platform).trim().toLowerCase(), String(secret ?? "").trim()])
      .filter(([, secret]) => secret)
  );

  return {
    async resolve(headers, metadata) {
      if (!Object.keys(normalizedSecrets).length) return metadata;
      const platformValue = headerValue(headers, PROXY_PLATFORM_HEADER);
      const userValue = headerValue(headers, PROXY_USER_HEADER);
      const tokenValue = headerValue(headers, PROXY_TOKEN_HEADER);
      const supplied = [platformValue, userValue, tokenValue].some((value) => value !== undefined);
      if (!supplied) return metadata;
      if (!platformValue || !userValue || !tokenValue) {
        throw Object.assign(new Error("Incomplete trusted proxy identity"), { status: 401 });
      }

      const platform = String(platformValue).trim().toLowerCase();
      const expectedToken = normalizedSecrets[platform];
      if (!expectedToken || !tokensMatch(expectedToken, String(tokenValue).trim())) {
        throw Object.assign(new Error("Invalid trusted proxy identity"), { status: 401 });
      }
      const userId = normalizedUserId(userValue);
      if (platform !== "apify" && platform !== "mcpize") {
        throw Object.assign(new Error("Unsupported trusted proxy platform"), { status: 401 });
      }

      return {
        ...metadata,
        actor: {
          tenantId: metadata?.tenantId ?? null,
          principalType: metadata?.principalType ?? null,
          principalId: metadata?.principalId ?? metadata?.accountId ?? metadata?.userId ?? null,
          authMethod: metadata?.authMethod ?? null
        },
        proxy: {
          platform,
          userId
        },
        tenantId: platform,
        principalType: "user",
        principalId: userId,
        userId,
        accountId: null,
        allowedTenantIds: [platform]
      };
    }
  };
}
