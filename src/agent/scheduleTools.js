import { z } from "zod";
import { grantSchema, retrySchema, schedulePatchSchema, scheduleSchema, timingSchema } from "./schedules.js";

const descriptions = {
  create: "Create an owned cron or one-shot schedule with an admin-managed revocable grant.",
  once: "Create an owned future one-shot schedule. Each firing creates a new task.",
  update: "Update an owned schedule with optimistic revision checks.",
  get: "Read an owned schedule.",
  list: "List owned schedules, including disabled schedules.",
  enable: "Enable an owned schedule; does not change existing tasks.",
  disable: "Disable an owned schedule; does not cancel existing tasks.",
  delete: "Tombstone an owned schedule; keep run history and existing tasks.",
  run_now: "Queue one owned schedule trigger with a caller-supplied idempotent requestId; all trigger checks still apply.",
  preview: "Preview bounded cron/timezone or one-shot occurrences using the installed pg-boss parser; no task is run.",
  runs: "Read owned schedule run history and associated task status.",
  history: "Alias for owned schedule run history.",
  grant_create: "Create an independently revocable owner/capability-scoped schedule grant; no bearer tokens are stored.",
  grant_get: "Read an owned schedule grant.",
  grant_revoke: "Revoke an owned grant independently of schedule configuration."
};
const reads = new Set(["get", "list", "runs", "history", "grant_get"]);
export const SCHEDULE_TOOL_CATALOG = Object.entries(descriptions).map(([suffix, description]) => ({
  name: `agent_schedule_${suffix}`, description,
  category: reads.has(suffix) ? "read-only" : "mutating",
  risk: reads.has(suffix) ? "low" : "high",
  requiresAuthorizationKey: !reads.has(suffix), parameters: []
}));

export function registerScheduleTools({ server, service, scope, assertAdmin, wrap }) {
  const id = z.string().uuid();
  const revision = z.number().int().positive();
  const auth = { authorizationKey: z.string().min(1).optional() };
  const reference = { scheduleId: id, expectedRevision: revision };
  const limit = z.number().int().min(1).max(100).default(50);
  const register = (suffix, fields, handler) => {
    const read = reads.has(suffix);
    server.registerTool(`agent_schedule_${suffix}`, {
      description: descriptions[suffix],
      inputSchema: z.object({ ...fields, ...(!read ? auth : {}) }).strict()
    }, wrap(async ({ authorizationKey, ...input }) => {
      if (!read) assertAdmin(authorizationKey);
      return { ok: true, status: suffix === "run_now" ? 202 : 200, data: await handler(scope(), input) };
    }));
  };
  register("create", scheduleSchema.shape, (owner, input) => service.create(owner, input));
  register("once", {
    goal: scheduleSchema.shape.goal, grantId: id, at: z.string().datetime({ offset: true }),
    enabled: z.boolean().default(true), retryPolicy: retrySchema.optional()
  }, (owner, { at, ...input }) => service.create(owner, { ...input, timing: { kind: "once", at } }));
  register("update", { ...reference, patch: schedulePatchSchema }, (owner, input) =>
    service.update(owner, input.scheduleId, input.expectedRevision, input.patch));
  register("get", { scheduleId: id }, (owner, input) => service.get(owner, input.scheduleId));
  register("list", { limit }, (owner, input) => service.store.list(owner, input.limit));
  for (const suffix of ["enable", "disable", "delete"]) {
    register(suffix, reference, (owner, input) => service.update(owner, input.scheduleId, input.expectedRevision,
      suffix === "delete" ? { deleted: true } : { enabled: suffix === "enable" }));
  }
  register("run_now", { scheduleId: id, requestId: id }, (owner, input) => service.runNow(owner, input.scheduleId, input.requestId));
  register("preview", {
    timing: timingSchema, from: z.string().datetime({ offset: true }).optional(),
    count: z.number().int().min(1).max(20).optional()
  }, (_owner, { timing, ...options }) => service.preview(timing, options));
  for (const suffix of ["runs", "history"]) {
    register(suffix, { scheduleId: id, limit }, (owner, input) => service.store.history(owner, input.scheduleId, input.limit));
  }
  register("grant_create", grantSchema.shape, (owner, input) => service.createGrant(owner, input));
  register("grant_get", { grantId: id }, (owner, input) => service.getGrant(owner, input.grantId));
  register("grant_revoke", { grantId: id }, (owner, input) => service.revokeGrant(owner, input.grantId));
}
