import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment
} from "@modelcontextprotocol/client/stdio";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

async function connectStdioClient(versionNegotiation) {
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    versionNegotiation ? { versionNegotiation } : undefined
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(repositoryRoot, "src/index.js")],
    cwd: repositoryRoot,
    env: {
      ...getDefaultEnvironment(),
      MCP_TRANSPORT_MODE: "stdio"
    },
    stderr: "pipe"
  });

  await client.connect(transport);
  return client;
}

test("stdio serves both modern and legacy MCP clients", async () => {
  const modernClient = await connectStdioClient({ mode: "auto" });

  try {
    assert.equal(modernClient.getProtocolEra(), "modern");
    const { tools } = await modernClient.listTools();
    assert.ok(tools.some((tool) => tool.name === "service_health_check"));
  } finally {
    await modernClient.close();
  }

  const legacyClient = await connectStdioClient(undefined);

  try {
    assert.equal(legacyClient.getProtocolEra(), "legacy");
    const { tools } = await legacyClient.listTools();
    assert.ok(tools.some((tool) => tool.name === "service_health_check"));
  } finally {
    await legacyClient.close();
  }
});
