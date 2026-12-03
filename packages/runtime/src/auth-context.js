import { AsyncLocalStorage } from "node:async_hooks";

const authenticatedContext = new AsyncLocalStorage();

export function withAuthenticatedContext(context, operation) {
  return authenticatedContext.run(context ?? {}, operation);
}

export function getAuthenticatedContext() {
  return authenticatedContext.getStore() ?? null;
}

export function resolveAuthenticatedScope(context = getAuthenticatedContext(), defaults = {}) {
  if (!context?.metadata) return defaults;
  const metadata = context.metadata;
  return {
    tenantId: metadata.tenantId ?? defaults.tenantId,
    ...(metadata.principalType === "account" || metadata.accountId
      ? { accountId: metadata.accountId ?? metadata.principalId }
      : { userId: metadata.userId ?? metadata.principalId })
  };
}
