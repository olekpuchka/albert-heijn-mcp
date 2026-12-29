// Files that repeat each other must agree; a release fails or docs go stale otherwise.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { connect } from "./server.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const json = (path: string) => JSON.parse(read(path));

test("the version is the same everywhere", () => {
  const { version } = json("package.json");
  const lock = json("package-lock.json");
  const server = json("server.json");
  assert.deepEqual(
    [lock.version, lock.packages[""].version, json("manifest.json").version, server.version, ...server.packages.map((p: { version: string }) => p.version)],
    Array(5).fill(version),
  );
});

test("the README lists exactly the tools the server has", async (t) => {
  const { client } = await connect(t, () => undefined);
  const { tools } = await client.listTools();
  const documented = [...read("README.md").matchAll(/^\| `(ah_\w+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(documented.sort(), tools.map((tool) => tool.name).sort());
});

test("the .mcpb manifest repeats the listing texts", () => {
  const listing = json("listing/app.json");
  const manifest = json("manifest.json");
  assert.equal(manifest.display_name, listing.displayName);
  assert.equal(manifest.description, listing.shortDescription);
  assert.deepEqual(manifest.keywords, listing.keywords);
  // The manifest adds a login hint and says "extension" for "app".
  const features = (text: string) => text.split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(features(manifest.long_description), features(listing.longDescription));
});
