// Sends one request to AH's API with the login of this computer, to find out what the API can do:
//
//   npm run ah-api -- '{ storesFavouriteStore { id } }'                       GraphQL
//   npm run ah-api -- 'query Q($id: Int!) { recipe(id: $id) { title } }' '{"id": 1200160}'
//   npm run ah-api -- /mobile-services/shoppinglist/v2/items                  REST, GET only
//
// Mutations change the account and need --write. Answers hold personal data: don't paste them anywhere public.

import { defaultTokensPath } from "../src/auth/tokens.ts";
import { Session } from "../src/auth/session.ts";

const args = process.argv.slice(2);
const [request, variables] = args.filter((a) => a !== "--write");
if (!request) {
  console.error("usage: npm run ah-api -- <GraphQL query | /rest/path> [variables as JSON] [--write]");
  process.exit(2);
}
if (/\bmutation\b/.test(request) && !args.includes("--write")) {
  console.error("a mutation changes the account: add --write if that is what you want");
  process.exit(2);
}

try {
  const answer = await new Session(process.env.AH_TOKENS_PATH || defaultTokensPath()).withClient<unknown>(async (c) => {
    if (request.startsWith("/")) return c.request(request);
    const { data, errors } = await c.graphqlPartial(request, variables ? (JSON.parse(variables) as Record<string, unknown>) : undefined);
    return { data, errors: errors?.message };
  });
  console.log(JSON.stringify(answer, null, 2));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
