// The MCP server with a fake Albert Heijn behind it, for tests: nothing here reaches the network.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Session } from "../src/auth/session.ts";
import { newToolContext, registerTools } from "../src/tools/index.ts";

export interface AhRequest {
  method: string;
  /** Path and query, e.g. "/graphql". */
  path: string;
  /** GraphQL operation name, if any. */
  operation?: string;
  // Tests know the shape they expect.
  body?: any;
  token?: string;
}

/** Answers a request with the JSON body, or a Response; undefined is an unexpected request, which fails the test. */
export type FakeAh = (req: AhRequest) => unknown;

/** Connects a client to the server, logged in, with ah answering its requests. requests collects them. */
export async function connect(t: TestContext, ah: FakeAh) {
  const requests: AhRequest[] = [];
  const unexpected: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const req: AhRequest = {
      method: init.method ?? "GET",
      path: String(url).replace("https://api.ah.nl", ""),
      operation: /^(?:query|mutation) (\w+)/.exec(body?.query ?? "")?.[1],
      body,
      token: new Headers(init.headers).get("authorization")?.replace("Bearer ", ""),
    };
    requests.push(req);
    const answer = ah(req);
    if (answer === undefined) {
      unexpected.push(`${req.method} ${req.path} ${req.operation ?? ""}`);
      return new Response("unexpected request", { status: 500 });
    }
    return answer instanceof Response ? answer : Response.json(answer);
  });

  const dir = mkdtempSync(join(tmpdir(), "albert-heijn-mcp-test-"));
  const tokens = join(dir, "tokens.json");
  writeFileSync(tokens, JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_at: "2999-01-01T00:00:00Z" }));

  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, newToolContext(new Session(tokens), { remote: true, hosted: false }));
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true });
    if (unexpected.length) throw new Error(`unexpected requests to AH: ${unexpected.join(", ")}`);
  });

  /** Calls a tool. The client checks the result against the tool's output schema. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    // Lists the tools first: the client only validates results of tools it knows.
    await client.listTools();
    const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const texts = r.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
    return { isError: Boolean(r.isError), texts, text: texts[0] ?? "", data: r.structuredContent as any };
  };
  return { client, call, requests };
}
