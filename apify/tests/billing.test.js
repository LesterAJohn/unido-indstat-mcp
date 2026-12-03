import assert from "node:assert/strict";
import test from "node:test";
import { collectCharges, createBiller } from "../src/billing.js";

test("selects billing events from the called tool name", () => {
  const body = Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "service_suspend_logging",
      arguments: { id: 4 }
    }
  }));

  const charges = collectCharges(body, new Map([
    ["service_suspend_logging", "service-mutation"],
    ["*", "tool-request"]
  ]));

  assert.deepEqual(charges, [{
    eventName: "service-mutation",
    count: 1,
    toolName: "service_suspend_logging"
  }]);
});

test("uses wildcard pricing only when explicitly configured", () => {
  const body = Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "unlisted_tool" }
  }));

  assert.equal(
    collectCharges(body, new Map([["*", "tool-request"]]))[0].eventName,
    "tool-request"
  );
  assert.throws(
    () => collectCharges(body, new Map([["known_tool", "known-event"]])),
    /No billing event/
  );
});

test("charges each tool event with request and idempotency metadata", async () => {
  const requests = [];
  const biller = createBiller({
    apiUrl: new URL("https://api.example.test"),
    actorRunId: "run/1",
    apifyToken: "secret",
    enabled: true,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ chargedCount: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  });

  await biller.charge({
    requestId: "actor-request-1",
    charges: [{
      eventName: "service-mutation",
      count: 1,
      toolName: "service_suspend_logging"
    }]
  });

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url.pathname,
    "/v2/actor-runs/run%2F1/charge"
  );
  assert.equal(requests[0].options.headers.authorization, "Bearer secret");
  assert.match(requests[0].options.headers["idempotency-key"], /service_suspend_logging/);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    eventName: "service-mutation",
    count: 1,
    requestId: "actor-request-1"
  });
});

test("rejects partial charges and missing request IDs", async () => {
  const biller = createBiller({
    apiUrl: new URL("https://api.example.test"),
    actorRunId: "run-1",
    apifyToken: "secret",
    enabled: true,
    fetchImpl: async () => new Response(JSON.stringify({ chargedCount: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })
  });

  await assert.rejects(
    biller.charge({ requestId: "", charges: [{ eventName: "tool-request", count: 1 }] }),
    (error) => error.status === 400
  );
  await assert.rejects(
    biller.charge({
      requestId: "request-1",
      charges: [{ eventName: "tool-request", count: 1 }]
    }),
    (error) => error.status === 402
  );
});
