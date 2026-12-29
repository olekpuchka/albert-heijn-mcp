// The server as a local app starts it: a process that talks MCP over stdin and stdout.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

for (const [name, versionNegotiation, icon] of [
  ["2025", { mode: "legacy" }, /^data:image\/png;base64,/],
  // Every reply repeats the icon here, so it must not be the whole image.
  ["2026-07-28", { mode: { pin: "2026-07-28" } }, /^https:/],
] as const) {
  test(`a local app on the ${name} protocol starts the server and calls a tool`, async (t) => {
    const client = new Client({ name: "test", version: "0" }, { versionNegotiation });
    t.after(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
        env: { PATH: process.env.PATH ?? "", AH_TOKENS_PATH: "/nonexistent/tokens.json" },
        stderr: "ignore",
      }),
    );
    assert.match(client.getServerVersion()!.icons![0]!.src, icon);
    const r = await client.callTool({ name: "ah_get_shopping_list", arguments: {} });
    assert.match(JSON.stringify(r.content), /not_authenticated/);
    assert.ok(JSON.stringify(r).length < 1000);
  });
}
