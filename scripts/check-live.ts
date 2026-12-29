// Calls the tools against the real Albert Heijn API, with the login of this computer:
//
//   npm run check:live               read-only
//   npm run check:live -- --write    also changes the account, with temporary items it removes again
//
// AH's API is undocumented and changes without notice; the tests, with their fake AH, can't see that.
// Prints counts only, never what is on the account, so the output can be shared.
// Never called: logging in or out, activating offers, clearing the shopping list, and anything on an order.

import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** Marks everything --write creates, in case a run is cut off before it cleans up. */
const MARK = "mcp-check";
/** Checks at once: quick, without flooding AH. */
const PARALLEL = 5;

const write = process.argv.includes("--write");
const called = new Set<string>();
let failures = 0;

const client = new Client({ name: "check-live", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../src/index.ts", import.meta.url).pathname],
    env: process.env as Record<string, string>,
    stderr: "ignore",
  }),
);
// Also makes the client check results against the output schemas.
const { tools } = await client.listTools();

// Each check knows the shape of its tool's result.
type Data = any;

async function call(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  called.add(name);
  const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (r.isError) throw new Error(`${name}: ${r.content[0]?.type === "text" ? r.content[0].text.slice(0, 200) : "error"}`);
  return r.structuredContent;
}

function expect(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** A check; it returns what it found, and throws if something is wrong. */
type Check = [name: string, run: () => Promise<string>];

async function each<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
    }),
  );
}

const run = (checks: Check[], limit = PARALLEL) =>
  each(checks, limit, async ([name, check]) => {
    const start = Date.now();
    try {
      const found = await check();
      console.log(`ok    ${name}: ${found} (${Date.now() - start} ms)`);
    } catch (err) {
      failures++;
      console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

/** The values an array input accepts, e.g. the search filters. */
const options = (tool: string, input: string): string[] =>
  (tools.find((t) => t.name === tool)?.inputSchema.properties?.[input] as { items: { enum: string[] } }).items.enum;

const results = async (args: Record<string, unknown>): Promise<Data[]> => {
  const [search] = (await call("ah_search_products", args)).searches;
  expect(!search.error, `search failed: ${search.error}`);
  return search.results;
};

const reads: Check[] = [
  [
    "product search",
    async () => {
      const found = await results({ queries: ["melk"], limit: 5 });
      expect(found.length === 5, `${found.length} results for melk instead of 5`);
      expect(found.every((p) => p.price > 0 && p.url && p.image_url), "a product without price, url or image");
      return `${found.length} products`;
    },
  ],
  [
    "product sorting",
    async () => {
      const paid = (p: Data) => p.bonus_price ?? p.price;
      const prices = (await results({ queries: ["pasta"], sort: "price_low_high", limit: 10 })).map(paid);
      expect(prices.length > 1 && prices.at(-1) >= prices[0], "price_low_high is not sorted");
      for (const sort of ["price_high_low", "nutriscore", "most_bought"]) {
        expect((await results({ queries: ["yoghurt"], sort, limit: 3 })).length, `nothing with sort ${sort}`);
      }
      return "4 orders";
    },
  ],
  [
    "product filters",
    async () => {
      const filters = options("ah_search_products", "filters");
      const empty: string[] = [];
      await each(filters, 3, async (f) => {
        if (!(await results({ queries: ["brood"], filters: [f], limit: 1 })).length) empty.push(f);
      });
      expect(!empty.length, `nothing for ${empty.join(", ")}: AH may have renamed them`);
      return `${filters.length} filters`;
    },
  ],
  [
    "bought before",
    async () => {
      const all = await results({ previously_bought: true, limit: 5 });
      await results({ previously_bought: true, queries: ["kaas"], sort: "price_low_high" });
      const [best] = await results({ previously_bought: true, sort: "nutriscore", limit: 1 });
      if (best) {
        // Search results leave the score out.
        const { products } = await call("ah_get_products", { product_ids: [best.id] });
        expect(products[0]?.nutri_score, "sorting by Nutri-Score starts with a product without one");
      }
      return all.length ? "has products" : "none on this account";
    },
  ],
  [
    "product details",
    async () => {
      const [first] = await results({ queries: ["halfvolle melk"], limit: 1 });
      const details = await call("ah_get_products", { product_ids: [first.id], include_nutritional_info: true });
      expect(details.products[0]?.id === first.id, "the product is missing");
      await call("ah_get_products", { barcodes: ["8710400280507"] });
      const { products } = await call("ah_get_product_alternatives", { product_id: first.id });
      return `details, barcode, ${products.length} alternatives`;
    },
  ],
  [
    "categories",
    async () => {
      const { categories } = await call("ah_get_categories");
      expect(categories.length > 10, `only ${categories.length} categories`);
      const sub = await call("ah_get_categories", { parent_id: categories[0].id });
      expect(sub.categories.length, "no subcategories");
      return `${categories.length} categories`;
    },
  ],
  [
    "bonus",
    async () => {
      const { offers } = await call("ah_get_bonus_offers", { limit: 200 });
      expect(offers.length > 20, `only ${offers.length} offers`);
      const group = offers.find((o: Data) => o.bonus_segment_id);
      expect(group, "no offer has a bonus_segment_id");
      const { products } = await call("ah_get_bonus_group_products", { segment_id: String(group.bonus_segment_id) });
      expect(products.length, "a bonus group without products");
      return `${offers.length} offers`;
    },
  ],
  ["personal offers", async () => `${(await call("ah_get_personal_offers")).offers.length} offers`],
  [
    "recipes",
    async () => {
      const { recipes } = await call("ah_search_recipes", { query: "lasagne", limit: 1 });
      expect(recipes.length, "no recipes for lasagne");
      const id = recipes[0].id;
      const recipe = await call("ah_get_recipe", { recipe_id: id, servings: 6 });
      expect(recipe.ingredients.length && recipe.steps.length, "a recipe without ingredients or steps");
      const dry = await call("ah_add_recipe_to_shopping_list", { recipe_id: id, dry_run: true });
      expect(dry.added.length > dry.not_found.length, `products for only ${dry.added.length} ingredients`);
      return `${recipe.ingredients.length} ingredients, ${dry.added.length} matched to products`;
    },
  ],
  [
    "recipe filters",
    async () => {
      const filters = options("ah_search_recipes", "filters");
      const empty: string[] = [];
      await each(filters, 3, async (f) => {
        if (!((await call("ah_search_recipes", { filters: [f], limit: 1 })).total > 0)) empty.push(f);
      });
      expect(!empty.length, `nothing for ${empty.join(", ")}: AH may have renamed them`);
      return `${filters.length} filters`;
    },
  ],
  ["saved recipes", async () => `${(await call("ah_get_saved_recipes")).categories.length} categories`],
  ["meal plan", async () => `${(await call("ah_get_meal_plan", { include_empty_days: true })).days.length} days`],
  [
    "stores",
    async () => {
      const { stores } = await call("ah_search_stores", { postal_code: "1012AB" });
      expect(stores.length, "no stores in Amsterdam");
      expect(stores[0].opening_hours?.length === 7, "no opening hours for 7 days");
      const { items } = await call("ah_get_last_chance_items", { store_id: stores[0].id, limit: 3 });
      return `${stores.length} stores, ${items.length} vandaag-af items`;
    },
  ],
  [
    "orders",
    async () => {
      const { orders } = await call("ah_get_orders", { past: true });
      if (orders[0]) await call("ah_get_order_details", { order_id: orders[0].id });
      await call("ah_get_orders");
      return `${orders.length} past orders`;
    },
  ],
  ["frequent items", async () => `${(await call("ah_get_frequent_items")).products.length} products`],
  [
    "receipts",
    async () => {
      const { receipts } = await call("ah_get_receipts", { limit: 1 });
      if (!receipts[0]) return "none on this account";
      const { items } = await call("ah_get_receipt_details", { id: receipts[0].id });
      expect(items.length, "a receipt without items");
      return `${items.length} items, ${items.filter((i: Data) => i.url).length} linked to a product`;
    },
  ],
  ["delivery slots", async () => `${(await call("ah_get_delivery_slots", { days: 3 })).days.length} days`],
  ["order in progress", async () => ((await call("ah_get_cart"))?.order ? "yes" : "no")],
  ["favourite lists", async () => `${(await call("ah_get_favorite_lists")).lists.length} lists`],
];

// What --write must leave as it was.
const listItems = async (): Promise<Data[]> => (await call("ah_get_shopping_list")).items;
const savedRecipes = async (): Promise<Data[]> => (await call("ah_get_saved_recipes")).categories;
const favoriteLists = async (): Promise<Data[]> => (await call("ah_get_favorite_lists")).lists;

/** Runs a change that undoes itself, and checks that the account is as it was. */
async function restoring(read: () => Promise<Data[]>, change: (before: Data[]) => Promise<string>): Promise<string> {
  const before = await read();
  const done = await change(before);
  expect(isDeepStrictEqual(await read(), before), `not restored: look for "${MARK}" and the products of this check in the AH app`);
  return `${done}; restored`;
}

const writes: Check[] = [
  [
    "change the shopping list",
    () =>
      restoring(listItems, async (before) => {
        const product = (await results({ queries: ["keukenzout"], limit: 10 })).find((p) => !before.some((i) => i.product_id === p.id));
        expect(product, "every test product is on the list already");
        const ids = { product_ids: [product.id], names: [`${MARK} ${Date.now()}`] };
        const mine = async () => (await listItems()).filter((i) => i.product_id === product.id || i.name === ids.names[0]);
        try {
          await call("ah_add_to_shopping_list", { items: [{ product_id: product.id, quantity: 2 }] });
          await call("ah_add_to_shopping_list", { items: [{ product_id: product.id, quantity: 1 }] });
          await call("ah_add_free_text_to_shopping_list", { name: ids.names[0] });
          await call("ah_check_shopping_list_items", ids);
          const items = await mine();
          expect(items.length === 2 && items.every((i) => i.checked), "the items were not added and ticked off");
          expect(items.find((i) => i.product_id)?.quantity === 3, "the quantity is not 2 + 1");
          await call("ah_check_shopping_list_items", { ...ids, checked: false });
          expect((await mine()).every((i) => !i.checked), "the items were not unticked");
        } finally {
          if ((await mine()).length) await call("ah_remove_from_shopping_list", ids);
        }
        return "added, ticked, unticked and removed";
      }),
  ],
  [
    "change saved recipes",
    () =>
      restoring(savedRecipes, async () => {
        const { id } = await call("ah_create_recipe_category", { name: MARK });
        try {
          const { recipes } = await call("ah_search_recipes", { query: "lasagne", limit: 1 });
          const args = { recipe_id: recipes[0].id, category_ids: [id] };
          await call("ah_save_recipe", args);
          expect((await savedRecipes()).find((c) => c.id === id)?.recipes.length === 1, "the recipe was not saved");
          await call("ah_unsave_recipe", args);
        } finally {
          await call("ah_delete_recipe_category", { category_id: id, confirm: "yes" });
        }
        return "saved and removed";
      }),
  ],
  [
    "change favourite lists",
    () =>
      restoring(favoriteLists, async () => {
        const { id } = await call("ah_create_favorite_list", { name: MARK });
        try {
          const [product] = await results({ queries: ["melk"], limit: 1 });
          await call("ah_add_to_favorite_list", { list_id: id, items: [{ product_id: product.id, quantity: 1 }] });
          expect((await favoriteLists()).find((l) => l.id === id)?.item_count === 1, "the product was not added");
          await call("ah_remove_from_favorite_list", { list_id: id, product_ids: [product.id] });
        } finally {
          await call("ah_delete_favorite_list", { list_id: id, confirm: "yes" });
        }
        return "created, filled and deleted";
      }),
  ],
];

try {
  await call("ah_get_member_profile").catch((err: unknown) => {
    throw new Error(`can't use your account; log in with "node src/index.ts login". ${err instanceof Error ? err.message : ""}`);
  });
  // With an order in progress the app has no shopping list: its items are in the order.
  const ordering = Boolean((await call("ah_get_cart"))?.order);
  if (!ordering) reads.push(["shopping list", async () => `${(await listItems()).length} items`]);
  await run(reads);
  // One at a time, so that a check that fails to restore something is easy to tell.
  if (write) await run(ordering ? writes.slice(1) : writes, 1);
  if (ordering) console.log("skip  shopping list: there is an order in progress");

  const unchecked = tools.filter((t) => !called.has(t.name)).map((t) => t.name);
  const missing = tools.filter((t) => t.annotations?.readOnlyHint && unchecked.includes(t.name) && !(ordering && t.name === "ah_get_shopping_list"));
  if (missing.length) {
    failures++;
    console.log(`FAIL  no check for ${missing.map((t) => t.name).join(", ")}: add one to scripts/check-live.ts`);
  }
  console.log(`\n${failures ? `${failures} failed` : "all passed"}. Not called: ${unchecked.join(", ")}`);
} catch (err) {
  failures++;
  console.log(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await client.close();
}
process.exitCode = failures ? 1 : 0;
