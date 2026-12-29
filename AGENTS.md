# Working on albert-heijn-mcp

Instructions for coding agents, and a good start for people. What the server does and how it is used is in [README.md](README.md); what we know about Albert Heijn's undocumented API is in [docs/ah-api.md](docs/ah-api.md). Read that one before touching `src/ahapi/`.

## Commands

Node 24 runs the TypeScript directly, so only `dist/` needs a build.

| Command | What it does |
|---|---|
| `npm run lint` | Type-check `src/`, `test/` and `scripts/` |
| `npm test` | Tests, with a fake Albert Heijn; no login or network needed |
| `npm run build` | Compile to `dist/` |
| `npm run check:live` | Call the read-only tools on a real account; needs a login (`node src/index.ts login`) |
| `npm run check:live -- --write` | The same, plus changes with temporary items that it removes again |
| `npm run ah-api -- '<query or path>'` | Send one request to AH, to explore the API |

Before calling a change done, run lint, tests and build. If it touches `src/ahapi/` or what a tool sends to AH, run `check:live` too, with `--write` if it changes something on the account. If you can't log in, say that this check is still open.

## Where things go

- `src/ahapi/`: requests to AH and their types, no MCP. Turns AH's answers into our own shapes.
- `src/tools/`: the MCP tools, one file per area. `common.ts` has the shared parts: `addAuthedTool`, `structured`, `link`, `nonFatal`, `changeQueue`.
- `src/tools/matching.ts`: matching recipe ingredients to products.
- `src/auth/`, `src/server/`: login and tokens; the HTTP transport with its OAuth login.
- `test/server.ts`: `connect(t, ah)` starts the server with a function that plays AH. A request it doesn't answer fails the test. `test/http.test.ts` has the HTTP transport with its login, `test/session.test.ts` the stored AH login.

## Adding or changing a tool

1. Register it with `addAuthedTool`: a `kind` (`readOnly`, `additive` or `destructive`), a description that says when to use it and which tool gives its ids, and an `output` schema for structured results.
2. Limit what one call can write (`MAX_ITEMS`, `MAX_QUANTITY`, `itemText`). Clearing or deleting in bulk needs `confirm="yes"`.
3. A change that reads something at AH and writes it back gets a `queue` (see `changeQueue`), so that parallel calls don't undo each other.
4. Return a `url` for every product, recipe and offer, and use `link()` or `productLinks()` in confirmations, so names are clickable in the reply.
5. Fields AH may leave out are optional. Extra information that fails to load must not fail the tool (`nonFatal`), but don't hide that a result is incomplete.
6. Add a test, a check in `scripts/check-live.ts` and a row in the README's tools table. A test compares that table with the tools.

## Conventions

- As few dependencies as possible: the MCP SDK and Zod at runtime. Ask before adding one.
- Imports end in `.ts`. No enums, namespaces or parameter properties (`erasableSyntaxOnly`).
- Comments say why, not what, in plain sentences. Match the code around you.
- The server is for every MCP client. Don't write docs, descriptions or advice for one app only.
- Don't write in the README, comments or docs what was or wasn't tested.
- `manifest.json` repeats the texts in `listing/app.json`; change both.
- `@types/node` stays on the major version in `.nvmrc`.
- When updating dependencies, take the newest versions. Besides `package.json`, update the packages under it (`npm update`), `mcpb` in both workflows, and `mcp-publisher` with its checksum in `.github/actions/`.

## Safety

The login belongs to a real person, with a real shopping list and real orders that cost money.

- Without the owner's explicit request, never log in or out, activate an offer, clear the shopping list, or change an order.
- Anything else you change while testing must be a temporary item that you remove again. Check that the account is as it was.
- Never print, log or commit `tokens.json`, `.env` or account data such as receipts, orders and addresses. Tests use made-up data. Logs leave out AH's response text (`logText` in `src/log.ts`).

## Commits and releases

Ask the maintainer before every commit, push, merge, tag and release; an earlier yes doesn't carry over.

- One conventional-commit subject line (`feat: …`, `fix: …`), no body, no AI attribution.
- Delete a branch after merging it.

A release is one commit with the change and the new version. Follow [`.agents/skills/release/SKILL.md`](.agents/skills/release/SKILL.md), also available as the `release` skill. A test checks that the version is the same everywhere.
