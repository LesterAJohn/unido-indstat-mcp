// UNIDO Statistics Portal API client.
//
// Target API: https://stat.unido.org/portal (frontend API + SDMX 3.0 API).
// The documented API is public and declares no security schemes, so this
// client sends unauthenticated requests. It implements explicit timeouts and
// bounded retries for transient failures on idempotent (GET) requests only.

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 500;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

function joinUrl(baseUrl, path, query) {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const url = new URL(`.${normalizedPath}`, base);

  if (query && typeof query === "object") {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, String(item));
        }
        continue;
      }
      url.searchParams.set(key, String(value));
    }
  }

  return url;
}

function parseResponseBody(contentType, text) {
  if (!text) {
    return null;
  }

  if (contentType.includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fillPathTemplate(template, pathParams = {}) {
  return template.replace(/\{([^}]+)\}/g, (_match, name) => {
    const value = pathParams[name];
    if (value === undefined || value === null || String(value) === "") {
      throw Object.assign(new Error(`Missing required path parameter: ${name}`), { status: 400 });
    }
    return encodeURIComponent(String(value));
  });
}

export class UnidoServiceClient {
  constructor({
    baseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    healthPath = "/countryProfile/countries",
    operations = []
  } = {}) {
    this.baseUrl = String(baseUrl ?? "https://stat.unido.org/portal").trim();
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.maxRetries = Number.isInteger(Number(maxRetries)) && Number(maxRetries) >= 0
      ? Number(maxRetries)
      : DEFAULT_MAX_RETRIES;
    this.retryDelayMs = Number(retryDelayMs) >= 0 ? Number(retryDelayMs) : DEFAULT_RETRY_DELAY_MS;
    this.healthPath = String(healthPath ?? "/countryProfile/countries");
    this.operations = operations;

    let parsedBase;
    try {
      parsedBase = new URL(this.baseUrl);
    } catch {
      throw new Error("UNIDO_API_BASE_URL must be a valid absolute http(s) URL");
    }
    if (!["http:", "https:"].includes(parsedBase.protocol)) {
      throw new Error("UNIDO_API_BASE_URL must use http or https");
    }
  }

  getConnectionInfo() {
    return {
      baseUrl: this.baseUrl,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      retryDelayMs: this.retryDelayMs,
      authMode: "none",
      upstreamAuthentication:
        "The documented UNIDO Statistics Portal API is public and declares no security schemes."
    };
  }

  listKnownEndpoints() {
    return this.operations.map((operation) => ({
      method: operation.method,
      path: operation.path,
      toolName: operation.toolName,
      operationId: operation.operationId,
      source: operation.source,
      classification: operation.classification,
      description: operation.summary || `${operation.method} ${operation.path}`
    }));
  }

  async request({ method = "GET", path = "/", query, body, headers = {} }) {
    const upperMethod = String(method).toUpperCase();
    const url = joinUrl(this.baseUrl, path, query);
    const requestHeaders = {
      Accept: "application/json, application/xml, text/plain, text/csv, */*",
      ...headers
    };

    let payload;
    if (body !== undefined && body !== null && upperMethod !== "GET") {
      if (typeof body === "string") {
        payload = body;
      } else {
        payload = JSON.stringify(body);
        if (!requestHeaders["Content-Type"] && !requestHeaders["content-type"]) {
          requestHeaders["Content-Type"] = "application/json";
        }
      }
    }

    const retryable = upperMethod === "GET";
    const attempts = retryable ? this.maxRetries + 1 : 1;
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await fetch(url, {
          method: upperMethod,
          headers: requestHeaders,
          body: payload,
          signal: controller.signal
        });

        const text = await response.text();
        const contentType = String(response.headers.get("content-type") ?? "");
        const parsed = parseResponseBody(contentType, text);

        if (!response.ok) {
          const error = new Error(
            `UNIDO API request failed: ${upperMethod} ${url.pathname} -> ${response.status}`
          );
          error.status = response.status;
          error.response = parsed;
          if (retryable && RETRYABLE_STATUS.has(response.status) && attempt < attempts) {
            lastError = error;
            await sleep(this.retryDelayMs * attempt);
            continue;
          }
          throw error;
        }

        return {
          method: upperMethod,
          path: url.pathname,
          url: url.toString(),
          status: response.status,
          contentType,
          attempts: attempt,
          data: parsed
        };
      } catch (error) {
        if (
          retryable &&
          attempt < attempts &&
          (error.name === "AbortError" || error.code === "ECONNRESET" || error.code === "ECONNREFUSED")
        ) {
          lastError = error;
          await sleep(this.retryDelayMs * attempt);
          continue;
        }
        if (error.name === "AbortError") {
          const timeoutError = new Error(
            `UNIDO API request timed out after ${this.timeoutMs}ms: ${upperMethod} ${url.pathname}`
          );
          timeoutError.status = 504;
          throw timeoutError;
        }
        throw error;
      } finally {
        clearTimeout(timeoutId);
      }
    }

    throw lastError ?? new Error("UNIDO API request failed after retries");
  }

  // Executes one documented operation from the generated inventory.
  // pathParams fill the template, query holds query-string parameters, and
  // body is the JSON request body for operations that accept one.
  async executeOperation(operation, { pathParams = {}, query = {}, body } = {}) {
    const path = fillPathTemplate(operation.path, pathParams);
    return this.request({
      method: operation.method,
      path,
      query,
      body
    });
  }

  // Live reachability probe against a documented lightweight endpoint.
  // Note: this performs a real HTTP request to the configured UNIDO API.
  async healthCheck() {
    const result = await this.request({ method: "GET", path: this.healthPath });
    return {
      ok: true,
      status: result.status,
      probePath: this.healthPath,
      url: result.url
    };
  }
}
