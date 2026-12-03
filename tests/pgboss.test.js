import assert from "node:assert/strict";
import test from "node:test";

import { createMcpServer } from "../src/mcp/server.js";
import { PgBossService } from "../src/services/pgBoss.js";

function setEnv(updates) {
  const previous = {};
  for (const [key, value] of Object.entries(updates)) {
    previous[key] = process.env[key];
    if (value === undefined || value === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }

  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

function createFakeBoss(overrides = {}) {
  const calls = [];
  const record = (method) => (...args) => {
    calls.push({ method, args });
    if (overrides[method]) {
      return overrides[method](...args);
    }
    return undefined;
  };

  const boss = {
    calls,
    started: 0,
    stopped: 0,
    on() {},
    async start() {
      boss.started += 1;
      return boss;
    },
    async stop() {
      boss.stopped += 1;
    },
    isInstalled: record("isInstalled"),
    schemaVersion: record("schemaVersion"),
    isMaintaining: () => false,
    isTimekeeping: () => false,
    createQueue: record("createQueue"),
    updateQueue: record("updateQueue"),
    deleteQueue: record("deleteQueue"),
    getQueue: record("getQueue"),
    getQueues: record("getQueues"),
    getQueueStats: record("getQueueStats"),
    deleteQueuedJobs: record("deleteQueuedJobs"),
    deleteStoredJobs: record("deleteStoredJobs"),
    deleteAllJobs: record("deleteAllJobs"),
    send: record("send"),
    sendAfter: record("sendAfter"),
    sendThrottled: record("sendThrottled"),
    sendDebounced: record("sendDebounced"),
    insert: record("insert"),
    schedule: record("schedule"),
    unschedule: record("unschedule"),
    getSchedules: record("getSchedules"),
    getSchedule: record("getSchedule"),
    previewSchedule: record("previewSchedule"),
    fetch: record("fetch"),
    getJobById: record("getJobById"),
    findJobs: record("findJobs"),
    cancel: record("cancel"),
    resume: record("resume"),
    retry: record("retry"),
    deleteJob: record("deleteJob"),
    complete: record("complete"),
    fail: record("fail"),
    supervise: record("supervise")
  };

  return boss;
}

function createServiceWithFakeBoss(overrides = {}, serviceOptions = {}) {
  const fakeBoss = createFakeBoss(overrides);
  const service = new PgBossService({
    enabled: true,
    appName: "skeleton",
    createBoss: () => fakeBoss,
    ...serviceOptions
  });
  return { service, fakeBoss };
}

function createServiceClientStub() {
  return {
    getConnectionInfo() {
      return { baseUrl: "http://127.0.0.1:4000", authMode: "none" };
    },
    listKnownEndpoints() {
      return [];
    },
    async healthCheck() {
      return { status: 200, data: null };
    },
    async request(payload) {
      return { status: 200, ...payload };
    }
  };
}

function createServer(pgBossService) {
  return createMcpServer({
    name: "unido-indstat-mcp",
    version: "0.1.0",
    serviceClient: createServiceClientStub(),
    pgBossService
  });
}

async function invokeTool(server, name, args = {}) {
  const registeredTools = server._registeredTools;
  assert.ok(registeredTools[name], `Expected tool ${name} to be registered`);
  const result = await registeredTools[name].handler(args);
  const payload = JSON.parse(result.content[0].text);
  return { result, payload };
}

const EXPECTED_PGBOSS_TOOLS = [
  "pgboss_health",
  "pgboss_status",
  "pgboss_get_queues",
  "pgboss_get_queue",
  "pgboss_get_queue_stats",
  "pgboss_get_job",
  "pgboss_find_jobs",
  "pgboss_get_schedules",
  "pgboss_preview_schedule",
  "pgboss_create_queue",
  "pgboss_update_queue",
  "pgboss_delete_queue",
  "pgboss_purge_queue",
  "pgboss_send",
  "pgboss_send_after",
  "pgboss_send_throttled",
  "pgboss_send_debounced",
  "pgboss_insert_jobs",
  "pgboss_schedule",
  "pgboss_unschedule",
  "pgboss_fetch_jobs",
  "pgboss_cancel_jobs",
  "pgboss_resume_jobs",
  "pgboss_retry_jobs",
  "pgboss_delete_jobs",
  "pgboss_complete_jobs",
  "pgboss_fail_jobs",
  "pgboss_supervise"
];

const MUTATING_PGBOSS_TOOLS = EXPECTED_PGBOSS_TOOLS.filter(
  (name) =>
    ![
      "pgboss_health",
      "pgboss_status",
      "pgboss_get_queues",
      "pgboss_get_queue",
      "pgboss_get_queue_stats",
      "pgboss_get_job",
      "pgboss_find_jobs",
      "pgboss_get_schedules",
      "pgboss_preview_schedule"
    ].includes(name)
);

test("pg-boss tools are registered when the service is provided", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service } = createServiceWithFakeBoss();
    const server = createServer(service);

    for (const toolName of EXPECTED_PGBOSS_TOOLS) {
      assert.ok(
        server._registeredTools[toolName],
        `Expected tool ${toolName} to be registered`
      );
    }
  } finally {
    restoreEnv();
  }
});

test("pg-boss tools are absent when no service is provided", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const server = createMcpServer({
      name: "unido-indstat-mcp",
      version: "0.1.0",
      serviceClient: createServiceClientStub()
    });

    for (const toolName of EXPECTED_PGBOSS_TOOLS) {
      assert.equal(server._registeredTools[toolName], undefined);
    }

    const { payload } = await invokeTool(server, "service_query_suggestion", {});
    const schemaTools = payload.data.toolSchemas.map((item) => item.name);
    assert.equal(schemaTools.some((name) => name.startsWith("pgboss_")), false);
  } finally {
    restoreEnv();
  }
});

test("service_query_suggestion includes pg-boss tool schemas when wired", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service } = createServiceWithFakeBoss();
    const server = createServer(service);

    const { payload } = await invokeTool(server, "service_query_suggestion", {});
    const schemaTools = payload.data.toolSchemas.map((item) => item.name);

    for (const toolName of EXPECTED_PGBOSS_TOOLS) {
      assert.ok(
        schemaTools.includes(toolName),
        `Expected ${toolName} in toolSchemas catalog`
      );
    }

    for (const entry of payload.data.toolSchemas.filter((item) => item.name.startsWith("pgboss_"))) {
      assert.equal(
        entry.requiresAuthorizationKey,
        MUTATING_PGBOSS_TOOLS.includes(entry.name),
        `Catalog auth flag mismatch for ${entry.name}`
      );
    }
  } finally {
    restoreEnv();
  }
});

test("adapter lazily starts pg-boss once and reuses the instance", async () => {
  const { service, fakeBoss } = createServiceWithFakeBoss({
    isInstalled: () => true,
    schemaVersion: () => 27,
    getQueues: () => []
  });

  assert.equal(fakeBoss.started, 0);

  const health = await service.healthcheck();
  assert.equal(health.installed, true);
  assert.equal(health.schemaVersion, 27);

  await service.getQueues();
  assert.equal(fakeBoss.started, 1);

  await service.stop();
  assert.equal(fakeBoss.stopped, 1);
});

test("adapter rejects operations when disabled", async () => {
  const { service } = createServiceWithFakeBoss({}, { enabled: false });

  await assert.rejects(
    () => service.healthcheck(),
    (error) => {
      assert.equal(error.status, 503);
      assert.match(error.message, /disabled/i);
      return true;
    }
  );
});

test("adapter connection info redacts credentials and connection strings", () => {
  const service = new PgBossService({
    enabled: true,
    connectionString: "postgres://user:secret-password@db.internal:5432/app",
    password: "secret-password",
    user: "secret-user"
  });

  const info = service.getConnectionInfo();
  const serialized = JSON.stringify(info);

  assert.equal(serialized.includes("secret-password"), false);
  assert.equal(serialized.includes("secret-user"), false);
  assert.equal(serialized.includes("db.internal"), false);
  assert.equal(info.connectionStringConfigured, true);
  assert.equal(info.passwordConfigured, true);
  assert.equal(info.userConfigured, true);
});

test("pgboss_status redacts credentials", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service } = createServiceWithFakeBoss(
      {
        isInstalled: () => true,
        schemaVersion: () => 27
      },
      {
        password: "super-secret-password",
        connectionString: "postgres://mcp:super-secret-password@127.0.0.1/mcp"
      }
    );
    const server = createServer(service);

    const { payload } = await invokeTool(server, "pgboss_status");

    assert.equal(payload.ok, true);
    assert.equal(payload.data.installed, true);
    assert.equal(payload.data.schemaVersion, 27);
    assert.equal(JSON.stringify(payload).includes("super-secret-password"), false);
  } finally {
    restoreEnv();
  }
});

test("mutating pg-boss tools require authorizationKey when admin key is configured", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "pgboss-admin" });

  try {
    const { service, fakeBoss } = createServiceWithFakeBoss({
      send: () => "job-1",
      getSchedule: () => ({ name: "nightly", cron: "0 3 * * *" }),
      deleteQueuedJobs: () => 4
    });
    const server = createServer(service);

    const unauthorizedCases = [
      ["pgboss_send", { name: "emails" }],
      ["pgboss_schedule", { name: "nightly", cron: "0 3 * * *" }],
      ["pgboss_purge_queue", { name: "emails" }],
      ["pgboss_delete_queue", { name: "emails" }],
      ["pgboss_fetch_jobs", { name: "emails" }],
      ["pgboss_cancel_jobs", { name: "emails", ids: "job-1" }],
      ["pgboss_supervise", {}]
    ];

    for (const [toolName, args] of unauthorizedCases) {
      const { result, payload } = await invokeTool(server, toolName, args);
      assert.equal(result.isError, true, `${toolName} should be gated`);
      assert.equal(payload.status, 401, `${toolName} should return 401`);
    }

    assert.equal(fakeBoss.calls.length, 0, "no boss calls before authorization");

    const sent = await invokeTool(server, "pgboss_send", {
      name: "emails",
      data: { to: "user@example.com" },
      options: { retryLimit: 3, startAfter: 60 },
      authorizationKey: "pgboss-admin"
    });
    assert.equal(sent.payload.ok, true);
    assert.equal(sent.payload.data.jobId, "job-1");

    const sendCall = fakeBoss.calls.find((call) => call.method === "send");
    assert.deepEqual(sendCall.args, [
      "emails",
      { to: "user@example.com" },
      { retryLimit: 3, startAfter: 60 }
    ]);

    const purged = await invokeTool(server, "pgboss_purge_queue", {
      name: "emails",
      scope: "queued",
      authorizationKey: "pgboss-admin"
    });
    assert.equal(purged.payload.ok, true);
    assert.equal(purged.payload.data.deletedCount, 4);
  } finally {
    restoreEnv();
  }
});

test("read-only pg-boss tools work without authorizationKey", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "pgboss-admin" });

  try {
    const { service } = createServiceWithFakeBoss({
      getSchedules: () => [
        {
          name: "nightly-report",
          key: "",
          kind: "cron",
          cron: "0 3 * * *",
          timezone: "America/Chicago"
        }
      ],
      getQueues: () => [{ name: "emails", queuedCount: 2 }],
      previewSchedule: () => ["2026-11-09T03:00:00.000Z"]
    });
    const server = createServer(service);

    const schedules = await invokeTool(server, "pgboss_get_schedules", {});
    assert.equal(schedules.payload.ok, true);
    assert.equal(schedules.payload.data.schedules[0].cron, "0 3 * * *");

    const queues = await invokeTool(server, "pgboss_get_queues", {});
    assert.equal(queues.payload.ok, true);
    assert.equal(queues.payload.data.queues[0].name, "emails");

    const preview = await invokeTool(server, "pgboss_preview_schedule", {
      cron: "0 3 * * *",
      tz: "America/Chicago"
    });
    assert.equal(preview.payload.ok, true);
    assert.equal(preview.payload.data.occurrences.length, 1);
  } finally {
    restoreEnv();
  }
});

test("scheduling tools pass cron, timezone, and key through to pg-boss", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service, fakeBoss } = createServiceWithFakeBoss({
      getSchedule: () => ({
        name: "reports",
        key: "weekly",
        cron: "0 8 * * MON",
        timezone: "Europe/Berlin"
      })
    });
    const server = createServer(service);

    const scheduled = await invokeTool(server, "pgboss_schedule", {
      name: "reports",
      cron: "0 8 * * MON",
      data: { reportType: "weekly" },
      options: { tz: "Europe/Berlin", key: "weekly", retryLimit: 2 }
    });

    assert.equal(scheduled.payload.ok, true);
    assert.equal(scheduled.payload.data.key, "weekly");

    const scheduleCall = fakeBoss.calls.find((call) => call.method === "schedule");
    assert.deepEqual(scheduleCall.args, [
      "reports",
      "0 8 * * MON",
      { reportType: "weekly" },
      { tz: "Europe/Berlin", key: "weekly", retryLimit: 2 }
    ]);

    const unscheduled = await invokeTool(server, "pgboss_unschedule", {
      name: "reports",
      key: "weekly"
    });
    assert.equal(unscheduled.payload.ok, true);
    assert.equal(unscheduled.payload.data.unscheduled, true);

    const unscheduleCall = fakeBoss.calls.find((call) => call.method === "unschedule");
    assert.deepEqual(unscheduleCall.args, ["reports", "weekly"]);
  } finally {
    restoreEnv();
  }
});

test("job lifecycle tools map to the pg-boss API", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service, fakeBoss } = createServiceWithFakeBoss({
      fetch: () => [{ id: "job-1", name: "emails", data: {} }],
      cancel: () => ({ affected: 1 }),
      complete: () => ({ affected: 1 }),
      fail: () => ({ affected: 1 }),
      retry: () => ({ affected: 2 }),
      deleteJob: () => ({ affected: 1 }),
      insert: () => ["job-1", "job-2"]
    });
    const server = createServer(service);

    const fetched = await invokeTool(server, "pgboss_fetch_jobs", {
      name: "emails",
      batchSize: 5,
      includeMetadata: true
    });
    assert.equal(fetched.payload.data.count, 1);
    const fetchCall = fakeBoss.calls.find((call) => call.method === "fetch");
    assert.deepEqual(fetchCall.args, ["emails", { batchSize: 5, includeMetadata: true }]);

    const completed = await invokeTool(server, "pgboss_complete_jobs", {
      name: "emails",
      ids: ["job-1"],
      data: { deliveredAt: "2026-11-08T00:00:00Z" }
    });
    assert.equal(completed.payload.ok, true);
    const completeCall = fakeBoss.calls.find((call) => call.method === "complete");
    assert.deepEqual(completeCall.args, [
      "emails",
      ["job-1"],
      { deliveredAt: "2026-11-08T00:00:00Z" }
    ]);

    const inserted = await invokeTool(server, "pgboss_insert_jobs", {
      name: "emails",
      jobs: [{ data: { to: "a@example.com" } }, { data: { to: "b@example.com" } }]
    });
    assert.equal(inserted.payload.data.requestedCount, 2);
    assert.deepEqual(inserted.payload.data.jobIds, ["job-1", "job-2"]);

    const retried = await invokeTool(server, "pgboss_retry_jobs", {
      name: "emails",
      ids: ["job-1", "job-2"]
    });
    assert.equal(retried.payload.ok, true);
  } finally {
    restoreEnv();
  }
});

test("pgboss_get_job returns 404 for unknown job and pgboss_get_queue for unknown queue", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service } = createServiceWithFakeBoss({
      getJobById: () => null,
      getQueue: () => null
    });
    const server = createServer(service);

    const job = await invokeTool(server, "pgboss_get_job", {
      name: "emails",
      id: "missing"
    });
    assert.equal(job.result.isError, true);
    assert.equal(job.payload.status, 404);

    const queue = await invokeTool(server, "pgboss_get_queue", { name: "missing" });
    assert.equal(queue.result.isError, true);
    assert.equal(queue.payload.status, 404);
  } finally {
    restoreEnv();
  }
});

test("pg-boss adapter errors propagate as tool errors", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service } = createServiceWithFakeBoss({
      getQueues: () => {
        throw new Error("connection refused");
      }
    });
    const server = createServer(service);

    const { result, payload } = await invokeTool(server, "pgboss_get_queues", {});
    assert.equal(result.isError, true);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /connection refused/);
  } finally {
    restoreEnv();
  }
});

test("disabled pg-boss service returns 503 from tools", async () => {
  const restoreEnv = setEnv({ MCP_ADMIN_AUTH_KEY: "" });

  try {
    const { service } = createServiceWithFakeBoss({}, { enabled: false });
    const server = createServer(service);

    const { result, payload } = await invokeTool(server, "pgboss_health");
    assert.equal(result.isError, true);
    assert.equal(payload.status, 503);
  } finally {
    restoreEnv();
  }
});

test("purgeQueue rejects invalid scopes at the adapter level", async () => {
  const { service } = createServiceWithFakeBoss();

  await assert.rejects(
    () => service.purgeQueue("emails", "everything"),
    (error) => {
      assert.equal(error.status, 400);
      return true;
    }
  );
});
