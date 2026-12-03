#!/usr/bin/env node
import vault from "node-vault";
import { env } from "../src/config/env.js";
import { normalizeAppName } from "../src/config/vaultAuthTokenIndex.js";
import { normalizeVaultNamespace } from "../src/config/namespace.js";

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--dry-run") args.dryRun = true;
    else if (argv[index] === "--help" || argv[index] === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const oldPrefix = normalizeAppName(process.env.APP_NAME ?? env.legacyAppName).replace(/\/+$/g, "");
  const newPrefix = normalizeVaultNamespace(process.env.MCP_SERVER_NAME ?? env.mcpServerName).replace(/\/+$/g, "");
  const mount = String(process.env.VAULT_KV_MOUNT ?? env.vault.kvMount).replace(/^\/+|\/+$/g, "");
  if (args.help) {
    console.log("Copy all KV v2 secrets from the legacy APP_NAME prefix to the MCP_SERVER_NAME prefix; source data is retained. Use --dry-run to inspect.");
    return;
  }
  if (!process.env.VAULT_ADDR || !process.env.VAULT_TOKEN) {
    throw new Error("VAULT_ADDR and VAULT_TOKEN are required for an explicit namespace migration");
  }
  if (oldPrefix === newPrefix || oldPrefix.startsWith(`${newPrefix}/`) || newPrefix.startsWith(`${oldPrefix}/`)) {
    throw new Error("Legacy and destination Vault prefixes must be distinct and non-nested");
  }

  const client = vault({ endpoint: process.env.VAULT_ADDR, token: process.env.VAULT_TOKEN, apiVersion: "v1" });
  let copied = 0;
  let skipped = 0;
  const pending = [oldPrefix];
  while (pending.length) {
    const prefix = pending.pop();
    let response;
    try {
      response = await client.list(`${mount}/metadata/${prefix}`);
    } catch (error) {
      if (error?.response?.statusCode === 404) continue;
      throw new Error(`Unable to list legacy Vault path ${prefix}; check list permissions`);
    }
    for (const key of response?.data?.keys ?? []) {
      const sourcePath = `${prefix}/${key}`.replace(/\/+/g, "/");
      if (key.endsWith("/")) {
        pending.push(sourcePath.slice(0, -1));
        continue;
      }
      const relativePath = sourcePath.slice(oldPrefix.length).replace(/^\/+/, "");
      const targetPath = `${newPrefix}/${relativePath}`;
      if (args.dryRun) {
        copied += 1;
        continue;
      }
      let existing;
      try {
        existing = await client.read(`${mount}/data/${targetPath}`);
      } catch (error) {
        if (error?.response?.statusCode !== 404) throw new Error(`Unable to inspect destination Vault path ${targetPath}`);
      }
      if (existing?.data?.data) {
        skipped += 1;
        continue;
      }
      const secret = await client.read(`${mount}/data/${sourcePath}`);
      await client.write(`${mount}/data/${targetPath}`, { data: secret?.data?.data ?? {} });
      copied += 1;
    }
  }
  console.log(JSON.stringify({ oldPrefix, newPrefix, mount, dryRun: args.dryRun, copied, skipped }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Vault namespace migration failed");
  process.exitCode = 1;
});
