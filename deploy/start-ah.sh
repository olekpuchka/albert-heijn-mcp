#!/bin/sh
# JustRunMyApp: run with "sh /app/start-ah.sh". Keep /app on persistent storage.
# On each restart this installs the latest version on npm if it isn't installed yet, from the bundle on GitHub
# that has everything in it: "npm install" needs more memory than a small server has. If that fails, the
# installed version starts. The version before it stays in /app/ah-old.
set -eu
cd /app
export PATH="/app/runtime24/bin:$PATH"

# Downloads the bundle to ah.zip, unless that version is installed already.
download() {
  node --input-type=module - <<'JS'
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const signal = AbortSignal.timeout(30_000);
const get = async (url) => {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
};
const { version } = await (await get("https://registry.npmjs.org/albert-heijn-mcp/latest")).json();
const installed = existsSync("ah/package.json") ? JSON.parse(readFileSync("ah/package.json")).version : "none";
console.log(`[startup] Installed: ${installed}, latest: ${version}`);
if (installed !== version) {
  const bundle = await get(`https://github.com/olekpuchka/albert-heijn-mcp/releases/download/v${version}/albert-heijn-mcp.mcpb`);
  writeFileSync("ah.zip", Buffer.from(await bundle.arrayBuffer()));
}
JS
}

update() {
  rm -rf ah.zip ah-new
  download || return 1
  [ -f ah.zip ] || return 0
  mkdir ah-new && unzip -q ah.zip -d ah-new || return 1
  rm ah.zip
  # Only replace the installed version with one that starts.
  node ah-new/dist/index.js --version || return 1
  rm -rf ah-old
  if [ -d ah ]; then mv ah ah-old || return 1; fi
  mv ah-new ah
}

echo "[startup] Checking for a new albert-heijn-mcp version"
update || echo "[startup] WARNING: update failed; starting the installed version" >&2

server=/app/ah/dist/index.js
[ -f "$server" ] || server=/app/node_modules/albert-heijn-mcp/dist/index.js
exec node "$server" --transport streamable-http --remote
