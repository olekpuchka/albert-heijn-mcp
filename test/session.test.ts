// The stored Albert Heijn login: refreshing it, and never losing or replacing one that works.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { extractCode } from "../src/auth/login.ts";
import { NotLoggedInError, Session, SessionExpiredError } from "../src/auth/session.ts";

const HOUR = 60 * 60_000;
const REFRESH = "/mobile-auth/v1/auth/token/refresh";
const EXCHANGE = "/mobile-auth/v1/auth/token";
const inOneHour = () => new Date(Date.now() + HOUR).toISOString();

/** A tokens file, and AH answering with ah(path, body, token). stored() reads the file back. */
function setup(t: TestContext, tokens: object | string | undefined, ah: (path: string, body: any, token?: string) => Response | object) {
  const dir = mkdtempSync(join(tmpdir(), "albert-heijn-mcp-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "config", "tokens.json");
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const at = url.replace("https://api.ah.nl", "");
    requests.push(at);
    // AH takes a moment, so calls made at once overlap.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const token = new Headers(init.headers).get("authorization")?.replace("Bearer ", "");
    const answer = ah(at, init.body ? JSON.parse(init.body as string) : undefined, token);
    return answer instanceof Response ? answer : Response.json(answer);
  });
  const session = new Session(path);
  const ready = tokens === undefined ? Promise.resolve() : write(path, tokens);
  return { session, path, requests, ready, stored: () => JSON.parse(readFileSync(path, "utf8")) };
}

async function write(path: string, tokens: object | string): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof tokens === "string" ? tokens : JSON.stringify(tokens));
}

test("a token about to expire is refreshed once, however many calls need it", async (t) => {
  let n = 0;
  const { session, requests, ready, stored } = setup(
    t,
    { access_token: "old", refresh_token: "r0", expires_at: new Date(Date.now() + 30_000).toISOString() },
    (_path, body) => {
      assert.equal(body.refreshToken, `r${n}`);
      n++;
      return { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600 };
    },
  );
  await ready;
  const clients = await Promise.all(Array.from({ length: 5 }, () => session.client()));
  assert.deepEqual(clients.map((c) => c.token), Array(5).fill("a1"));
  assert.deepEqual(requests, [REFRESH]);
  assert.equal(stored().refresh_token, "r1");
});

test("a token AH rejects is refreshed and the call is tried again", async (t) => {
  const { session, ready } = setup(t, { access_token: "old", refresh_token: "r0", expires_at: inOneHour() }, (path, _body, token) => {
    if (path === REFRESH) return { access_token: "new", refresh_token: "r1", expires_in: 3600 };
    return token === "new" ? { ok: true } : new Response("", { status: 401 });
  });
  await ready;
  assert.deepEqual(await session.withClient((c) => c.request("/x")), { ok: true });
});

test("only a refresh AH refuses means the login expired; an outage keeps it", async (t) => {
  let status = 503;
  const tokens = { access_token: "old", refresh_token: "r0", expires_at: "2000-01-01T00:00:00Z" };
  const { session, ready, stored } = setup(t, tokens, () => new Response("", { status }));
  await ready;
  await assert.rejects(session.client(), (err: Error) => !(err instanceof SessionExpiredError) && /503/.test(err.message));
  assert.deepEqual(stored(), tokens);
  status = 400;
  await assert.rejects(session.client(), SessionExpiredError);
  assert.equal((await session.loginStatus()).state, "stale");
});

test("a login is saved where only the user can read it, and a working one is never replaced", async (t) => {
  const { session, path, requests, stored } = setup(t, undefined, (_path, body) => ({ access_token: `a-${body.code}`, refresh_token: `r-${body.code}` }));
  await assert.rejects(session.client(), NotLoggedInError);
  assert.equal(await session.completeLogin("first", undefined), true);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(await session.completeLogin("planted", undefined), false);
  assert.equal(stored().refresh_token, "r-first");
  assert.deepEqual(requests, [EXCHANGE]);
  assert.equal(await session.logout(), true);
  assert.equal(existsSync(path), false);
});

test("a damaged tokens file counts as not logged in, and its contents stay out of the error", async (t) => {
  const { session, ready } = setup(t, '{"access_token": "secret-token', () => ({}));
  await ready;
  assert.equal((await session.loginStatus()).state, "none");
  await assert.rejects(session.client(), (err: Error) => /damaged/.test(err.message) && !err.message.includes("secret-token"));
});

test("a login code is taken only from AH's own link, or as a bare code", () => {
  assert.equal(extractCode("Failed to launch 'appie://login-exit?code=abc12345' because"), "abc12345");
  assert.equal(extractCode(" abc12345 "), "abc12345");
  assert.throws(() => extractCode("https://evil.example/?code=abc12345"), /no login code/);
});
