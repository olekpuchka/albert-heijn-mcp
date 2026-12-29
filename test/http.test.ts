// The HTTP transport: the OAuth login in front of it, and MCP behind it for old and new clients.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { Session } from "../src/auth/session.ts";
import { serveHttp } from "../src/server/http.ts";
import { newToolContext, registerTools } from "../src/tools/index.ts";

const SECRET = "a-made-up-secret-of-at-least-32-characters";
const REDIRECT = "https://app.example/callback";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

/** A free port; the server needs to know it up front for its Host check. */
async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** Starts the server, not logged in to AH; login() goes through OAuth as an app would. */
async function start(t: TestContext) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const ctx = newToolContext(new Session("/nonexistent/tokens.json"), { remote: true, hosted: true });
  const newServer = () => {
    const server = new McpServer({ name: "test", version: "0" });
    registerTools(server, ctx);
    return server;
  };
  const http = await serveHttp(newServer, { host: "127.0.0.1", port, baseUrl: base, secret: SECRET });
  t.after(() => {
    http.close();
    http.closeAllConnections();
  });

  const register = async (redirect_uris: string[] = [REDIRECT]) => {
    const res = await fetch(`${base}/register`, { method: "POST", body: JSON.stringify({ redirect_uris, client_name: "Test app" }) });
    return { status: res.status, id: ((await res.json()) as { client_id: string }).client_id };
  };
  const authorize = (clientId: string, change: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    fetch(`${base}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers,
      body: new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
        state: "s1",
        password: SECRET,
        ...change,
      }),
    });
  const codeFrom = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("code")!;
  const token = async (params: Record<string, string>) => {
    const res = await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams(params) });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const exchange = (clientId: string, code: string, change: Record<string, string> = {}) =>
    token({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...change });
  const login = async () => {
    const { id } = await register();
    const { body } = await exchange(id, codeFrom(await authorize(id)));
    return { id, access: body.access_token!, refresh: body.refresh_token! };
  };
  const mcp = (bearer: string | undefined, init: RequestInit = {}) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      ...init,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(bearer && { Authorization: `Bearer ${bearer}` }),
        ...(init.headers as Record<string, string>),
      },
    });
  return { base, port, register, authorize, codeFrom, token, exchange, login, mcp };
}

for (const [name, versionNegotiation] of [
  ["2025", { mode: "legacy" }],
  ["2026-07-28", { mode: { pin: "2026-07-28" } }],
] as const) {
  test(`a client on the ${name} protocol lists and calls tools after the OAuth login`, async (t) => {
    const { base, login } = await start(t);
    const { access } = await login();
    const client = new Client({ name: "test", version: "0" }, { versionNegotiation });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${access}` } } }),
    );
    t.after(() => client.close());
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "ah_search_products"));
    const r = await client.callTool({ name: "ah_get_shopping_list", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /not_authenticated/);
  });
}

test("MCP needs an access token, and says where to log in", async (t) => {
  const { base, login, mcp } = await start(t);
  const { access, refresh } = await login();
  assert.equal((await mcp(access)).status, 200);
  const none = await mcp(undefined);
  assert.equal(none.status, 401);
  assert.match(none.headers.get("www-authenticate")!, new RegExp(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`));
  // Neither the server's secret nor another kind of token is an access token, nor one that was changed.
  const [payload, mac] = access.split(".") as [string, string];
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const later = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 9999 })).toString("base64url");
  for (const bad of [SECRET, refresh, `${later}.${mac}`]) assert.equal((await mcp(bad)).status, 401);
});

test("access and refresh tokens expire, and refreshing ends 90 days after the login", async (t) => {
  const { login, mcp, token } = await start(t);
  const { id, access, refresh } = await login();
  const day = 24 * 60 * 60_000;
  const start0 = Date.now();
  const clock = t.mock.method(Date, "now", () => start0 + 61 * 60_000);
  assert.equal((await mcp(access)).status, 401);
  let latest = refresh;
  for (const days of [29, 58, 87]) {
    clock.mock.mockImplementation(() => start0 + days * day);
    const r = await token({ grant_type: "refresh_token", client_id: id, refresh_token: latest });
    assert.equal(r.status, 200, `after ${days} days`);
    assert.equal((await mcp(r.body.access_token)).status, 200);
    latest = r.body.refresh_token!;
  }
  clock.mock.mockImplementation(() => start0 + 91 * day);
  assert.equal((await token({ grant_type: "refresh_token", client_id: id, refresh_token: latest })).status, 400);
});

test("a login code works once, only for the app that asked for it", async (t) => {
  const { register, authorize, codeFrom, exchange } = await start(t);
  const { id } = await register();
  const other = await register(["https://other.example/callback"]);
  const res = await authorize(id);
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get("location")!);
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get("state"), "s1");
  const code = codeFrom(res);
  assert.equal((await exchange(id, code, { code_verifier: "w".repeat(43) })).status, 400);
  assert.equal((await exchange(other.id, code)).status, 400);
  assert.equal((await exchange(id, code)).status, 200);
  assert.equal((await exchange(id, code)).status, 400);
});

test("a wrong secret, another site or a changed link gets no code and no redirect", async (t) => {
  const { register, authorize } = await start(t);
  const { id } = await register();
  const refused: [status: number, change: Record<string, string>, headers?: Record<string, string>][] = [
    [401, { password: "wrong" }],
    [400, {}, { Origin: "https://evil.example" }],
    [400, { redirect_uri: "https://evil.example/callback" }],
    [400, { code_challenge_method: "plain" }],
    [400, { resource: "https://evil.example/mcp" }],
    [400, { client_id: `${id}x` }],
  ];
  for (const [status, change, headers] of refused) {
    const res = await authorize(id, change, headers);
    assert.deepEqual([res.status, res.headers.get("location")], [status, null], JSON.stringify([change, headers]));
  }
});

test("apps can't register a redirect that runs or leaks something", async (t) => {
  const { register } = await start(t);
  for (const uri of ["javascript:alert(1)", "data:text/html,x", "http://evil.example/cb", "https://app.example/cb#x"]) {
    assert.equal((await register([uri])).status, 400, uri);
  }
  for (const uri of ["https://app.example/cb", "http://127.0.0.1:1234/cb", "cursor://callback"]) {
    assert.equal((await register([uri])).status, 201, uri);
  }
});

test("the login page escapes what the app calls itself and can't be framed", async (t) => {
  const { base } = await start(t);
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "<script>x</script>" }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256" });
  const page = await fetch(`${base}/authorize?${query}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /<script>/);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
});

test("other hosts, idle streams and oversized requests are refused", async (t) => {
  const { login, mcp, port } = await start(t);
  const { access } = await login();
  assert.equal((await mcp(access, { method: "GET", body: undefined })).status, 405);
  // The server answers and hangs up without reading it all, so the app may notice the closed connection first.
  const oversized = mcp(access, { body: JSON.stringify("x".repeat(5 * 1024 * 1024)) });
  assert.equal(await oversized.then((res) => res.status, (err: Error) => ((err.cause as { code?: string }).code ? 413 : err)), 413);
  assert.equal((await mcp(access)).status, 200);
  // fetch sets Host itself, so this one is sent by hand.
  const { request } = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    request({ port, host: "127.0.0.1", path: "/mcp", headers: { Host: "evil.example" } }, (res) => resolve(res.resume().statusCode))
      .on("error", reject)
      .end();
  });
  assert.equal(status, 403);
});

test("the server doesn't start without a long enough secret", async () => {
  for (const secret of [undefined, "short"]) {
    await assert.rejects(
      serveHttp(() => new McpServer({ name: "test", version: "0" }), { host: "127.0.0.1", port: 0, baseUrl: "http://localhost", secret }),
      /AH_MCP_TOKEN of at least 32 characters/,
    );
  }
});
