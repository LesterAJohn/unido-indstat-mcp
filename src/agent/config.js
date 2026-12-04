import { lookup } from "node:dns/promises";
import net from "node:net";
import { redactText } from "../services/security.js";

const SECRET_KEY = /(api.?key|access.?token|refresh.?token|password|secret|private.?key|credential(?!ref))/i;
const MAX_INSTRUCTIONS_LENGTH = 20_000;

function normalizeInferenceHostname(hostname) {
  return String(hostname).trim().toLowerCase().replaceAll("[", "").replaceAll("]", "");
}

function trustedPrivateInferenceHosts() {
  return new Set(String(process.env.MCP_AGENT_PRIVATE_INFERENCE_HOSTS ?? "")
    .split(",")
    .map(normalizeInferenceHostname)
    .filter(Boolean));
}

function isTrustedPrivateInferenceHost(hostname) {
  return trustedPrivateInferenceHosts().has(normalizeInferenceHostname(hostname));
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function isPrivateIpv4(address) {
  const [a, b] = address.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && [0, 2, 88, 168].includes(b)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0);
}

function ipv6Bytes(address) {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (net.isIP(value) !== 6) return null;
  const [before, after = ""] = value.split("::");
  const expand = (part) => (part ? part.split(":") : []).flatMap((word) => {
    if (!word.includes(".")) return [word];
    const octets = word.split(".").map(Number);
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return [];
    }
    return [((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)];
  });
  const left = expand(before);
  const right = expand(after);
  const words = value.includes("::")
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  const bytes = [];
  for (const word of words) {
    const parsed = Number.parseInt(word || "0", 16);
    bytes.push((parsed >> 8) & 255, parsed & 255);
  }
  return bytes.length === 16 ? bytes : null;
}

function isPrivateAddress(address) {
  const value = String(address).replace(/^\[|\]$/g, "").split("%")[0];
  const ipVersion = net.isIP(value);
  if (ipVersion === 4) return isPrivateIpv4(value);
  if (ipVersion !== 6) return false;
  const bytes = ipv6Bytes(value);
  if (!bytes) return true;
  const mappedIpv4 = bytes.slice(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 255 && bytes[11] === 255;
  if (mappedIpv4) return isPrivateIpv4(bytes.slice(12).join("."));
  return bytes.every((byte) => byte === 0) || bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1 ||
    bytes.slice(0, 12).every((byte) => byte === 0) ||
    (bytes[0] & 0xfe) === 0xfc || bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80 ||
    bytes[0] === 0xff || bytes[0] === 0x20 && bytes[1] === 0x01 &&
    ((bytes[2] === 0x0d && bytes[3] === 0xb8) || (bytes[2] === 0x00 && (bytes[3] & 0xf0) === 0x10));
}

export function validateInferenceUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw badRequest("inference.baseUrl must be an absolute URL");
  }
  const localHost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname.toLowerCase());
  const trustedPrivateHost = isTrustedPrivateInferenceHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (localHost || trustedPrivateHost))) {
    throw badRequest("inference.baseUrl must use HTTPS (HTTP is allowed only for loopback or an explicitly trusted private host)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw badRequest("inference.baseUrl must not include credentials, query parameters, or a fragment");
  }
  if ((url.hostname.endsWith(".local") && !trustedPrivateHost) || url.hostname === "metadata.google.internal") {
    throw badRequest("inference.baseUrl hostname is not permitted");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

export async function assertSafeInferenceUrl(baseUrl) {
  const url = validateInferenceUrl(baseUrl);
  if (isTrustedPrivateInferenceHost(url.hostname)) return url;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const localHost = ["localhost", "127.0.0.1", "::1"].includes(hostname.toLowerCase());
  if (!localHost && !net.isIP(hostname)) {
    let addresses;
    try {
      addresses = await lookup(url.hostname, { all: true, verbatim: true });
    } catch {
      throw badRequest("inference.baseUrl hostname could not be resolved");
    }
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
      throw badRequest("inference.baseUrl must resolve only to public addresses");
    }
  } else if (!localHost && isPrivateAddress(hostname)) {
    throw badRequest("inference.baseUrl must not use a private IP address");
  }
  return url;
}

function rejectSecrets(value, location = "config") {
  if (typeof value === "string") {
    if (redactText(value) !== value) {
      throw badRequest(`${location} appears to contain secret material; store credentials in Vault`);
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) throw badRequest(`${location}.${key} must not contain secret material; store credentials in Vault`);
    rejectSecrets(nested, `${location}.${key}`);
  }
}

function requiredString(value, field, max = 2000) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw badRequest(`${field} must be a non-empty string of at most ${max} characters`);
  }
  return value.trim();
}

export function validateAgentConfig(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw badRequest("Agent config must be an object");
  }
  rejectSecrets(input);
  const inference = input.inference;
  if (!inference || typeof inference !== "object") throw badRequest("inference settings are required");
  if (inference.protocol !== "openai-compatible") {
    throw badRequest("inference.protocol must be openai-compatible");
  }
  const baseUrl = requiredString(inference.baseUrl, "inference.baseUrl", 2048);
  validateInferenceUrl(baseUrl);
  const model = requiredString(inference.model, "inference.model", 256);
  const credentialRef = requiredString(input.credentialRef, "credentialRef", 512);
  if (credentialRef.startsWith("/") || credentialRef.split("/").some((part) => !part || part === "." || part === "..")) {
    throw badRequest("credentialRef must be a relative Vault KV path without empty or traversal segments");
  }
  if (!/^[a-zA-Z0-9._/-]+$/.test(credentialRef)) {
    throw badRequest("credentialRef contains unsupported path characters");
  }
  const temperature = Number(input.temperature ?? 0);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw badRequest("temperature must be between 0 and 2");
  }
  const maxTokens = Number(input.maxTokens ?? 1024);
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) {
    throw badRequest("maxTokens must be an integer between 1 and 8192");
  }
  const timeLimitMs = Number(input.timeLimitMs ?? 120000);
  if (!Number.isInteger(timeLimitMs) || timeLimitMs < 1000 || timeLimitMs > 600000) {
    throw badRequest("timeLimitMs must be an integer between 1000 and 600000");
  }
  const instructions = typeof input.instructions === "string" ? input.instructions : "";
  if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
    throw badRequest(`instructions must be at most ${MAX_INSTRUCTIONS_LENGTH} characters`);
  }
  const limits = input.executionLimits ?? {};
  const maxToolCalls = Number(limits.maxToolCalls ?? 8);
  const maxSteps = Number(limits.maxSteps ?? 12);
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0 || maxToolCalls > 50) {
    throw badRequest("executionLimits.maxToolCalls must be an integer between 0 and 50");
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) {
    throw badRequest("executionLimits.maxSteps must be an integer between 1 and 50");
  }
  const permittedCapabilities = input.permittedCapabilities ?? [];
  if (!Array.isArray(permittedCapabilities) || permittedCapabilities.some((name) => typeof name !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(name))) {
    throw badRequest("permittedCapabilities must be an array of MCP tool names");
  }
  const memory = input.memory ?? {};
  for (const key of ["semantic", "episodic", "procedural"]) {
    if (memory[key] !== undefined && typeof memory[key] !== "boolean") {
      throw badRequest(`memory.${key} must be boolean`);
    }
  }
  const memoryLimit = Number(memory.maxItems ?? 8);
  if (!Number.isInteger(memoryLimit) || memoryLimit < 1 || memoryLimit > 50) {
    throw badRequest("memory.maxItems must be an integer between 1 and 50");
  }
  return {
    inference: { protocol: "openai-compatible", baseUrl, model },
    credentialRef,
    temperature,
    maxTokens,
    timeLimitMs,
    instructions,
    executionLimits: { maxToolCalls, maxSteps },
    permittedCapabilities: [...new Set(permittedCapabilities)],
    memory: {
      semantic: memory.semantic !== false,
      episodic: memory.episodic !== false,
      procedural: memory.procedural !== false,
      maxItems: memoryLimit
    }
  };
}

export function redactAgentConfig(config) {
  if (!config) return null;
  return {
    ...config,
    credentialRef: config.credentialRef ? "[VAULT REFERENCE]" : undefined
  };
}
