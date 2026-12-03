const EVENT_BY_METHOD = new Map([
  ["resources/read", "resource-request"],
  ["prompts/get", "prompt-request"]
]);

function chargeKey(value) {
  return encodeURIComponent(String(value));
}

export function collectCharges(body, toolBilling = new Map([["*", "tool-request"]])) {
  let messages;
  try {
    messages = JSON.parse(body.toString("utf8"));
  } catch {
    return [];
  }

  const requests = Array.isArray(messages) ? messages : [messages];
  const counts = new Map();
  for (const request of requests) {
    if (!request || typeof request !== "object" || !request.method || request.id === undefined) {
      continue;
    }
    let eventName = EVENT_BY_METHOD.get(request.method);
    let toolName;
    if (request.method === "tools/call") {
      toolName = request.params?.name;
      if (typeof toolName !== "string" || !toolName.trim()) {
        throw Object.assign(new Error("tools/call requires a tool name"), { status: 400 });
      }
      eventName = toolBilling.get(toolName) ?? toolBilling.get("*");
      if (!eventName) {
        throw Object.assign(
          new Error(`No billing event is configured for tool "${toolName}"`),
          { status: 400 }
        );
      }
    }
    if (eventName) {
      const key = `${eventName}\0${toolName ?? ""}`;
      const current = counts.get(key);
      counts.set(key, {
        eventName,
        count: (current?.count ?? 0) + 1,
        toolName: toolName || undefined
      });
    }
  }

  return Array.from(counts.values());
}

export function createBiller({
  apiUrl,
  actorRunId,
  apifyToken,
  enabled,
  timeoutMs = 10_000,
  fetchImpl = fetch
}) {
  return {
    async charge({ requestId, charges }) {
      if (!charges.length) {
        return;
      }
      if (!enabled) {
        return;
      }
      if (!requestId) {
        throw Object.assign(
          new Error("X-Actor-Request-ID is required for a billable Apify request"),
          { status: 400 }
        );
      }

      for (const charge of charges) {
        const idempotencyKey = [
          "mcp",
          chargeKey(requestId),
          chargeKey(charge.eventName),
          chargeKey(charge.toolName ?? "request")
        ].join(":");
        const endpoint = new URL(
          `/v2/actor-runs/${encodeURIComponent(actorRunId)}/charge`,
          apiUrl
        );
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apifyToken}`,
            "content-type": "application/json",
            "idempotency-key": idempotencyKey
          },
          body: JSON.stringify({
            eventName: charge.eventName,
            count: charge.count,
            requestId
          }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error"
        });

        if (!response.ok) {
          throw Object.assign(
            new Error(`Apify charging failed with HTTP ${response.status}`),
            { status: 502 }
          );
        }

        const result = await response.json().catch(() => null);
        if (
          result &&
          Number.isInteger(result.chargedCount) &&
          result.chargedCount < charge.count
        ) {
          throw Object.assign(
            new Error("Apify spending limit prevented the complete charge"),
            { status: 402 }
          );
        }
      }
    }
  };
}
