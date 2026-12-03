const SENSITIVE_KEY_PARTS = [
  "token", "secret", "password", "apikey", "api_key", "private_key", "credential", "authorization", "cookie"
];

export function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

export function redactText(value) {
  return String(value ?? "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|ghp|gho|xox[baprs])-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*)["']?[^,\s"']+/gi, "$1[REDACTED]");
}

export function redactObject(value, allowSensitiveOutput) {
  if (allowSensitiveOutput) return value;
  if (Array.isArray(value)) return value.map((entry) => redactObject(entry, false));
  if (typeof value === "string") return redactText(value);
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, nestedValue] of Object.entries(value)) {
      output[key] = isSensitiveKey(key) ? "[REDACTED]" : redactObject(nestedValue, false);
    }
    return output;
  }
  return value;
}
