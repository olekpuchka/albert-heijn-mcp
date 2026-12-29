import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type AhRequest, connect } from "./server.ts";

const LIST = "/mobile-services/shoppinglist/v2/items";
const PRODUCTS = "/mobile-services/product/search/v2/products?";
const MILK = { webshopId: 1, title: "AH Halfvolle melk", priceBeforeBonus: 1.19 };
const MILK_LINK = "[AH Halfvolle melk](https://www.ah.nl/producten/product/wi1/ah-halfvolle-melk)";

/** A shopping list with two milks and a ticked-off note. */
const list = {
  items: [
    { position: 0, quantity: 2, strikedthrough: false, productDetails: { product: MILK } },
    { position: 1, quantity: 1, strikedthrough: true, description: "Verse bloemen" },
  ],
};
const shoppingList = (req: AhRequest) => {
  if (req.path === LIST) return req.method === "GET" ? list : {};
  if (req.path.startsWith(PRODUCTS)) return [MILK];
  return undefined;
};
const patched = (requests: AhRequest[]) => requests.find((r) => r.method === "PATCH")?.body.items;

test("ticking off keeps the quantity and matches names in any case", async (t) => {
  const { call, requests } = await connect(t, shoppingList);
  const r = await call("ah_check_shopping_list_items", { product_ids: [1], names: ["verse BLOEMEN"] });
  assert.equal(r.text, `Ticked off on the shopping list: ${MILK_LINK}, Verse bloemen`);
  assert.deepEqual(
    patched(requests).map((i: Record<string, unknown>) => [i.productId, i.description, i.quantity, i.strikeThrough]),
    [[1, "AH Halfvolle melk", 2, true], [undefined, "Verse bloemen", 1, true]],
  );
});

test("adding to the list adds to the quantity already there, and confirms with links", async (t) => {
  const { call, requests } = await connect(t, shoppingList);
  const r = await call("ah_add_to_shopping_list", { items: [{ product_id: 1, quantity: 3 }] });
  assert.equal(patched(requests)[0].quantity, 5);
  assert.equal(r.text, `Added to shopping list:\n- ${MILK_LINK} (x3)`);
});

/** A shopping list that remembers changes, at an AH that takes a moment: without a queue, calls made at once read it before either writes. */
async function slowList(t: TestContext) {
  const items: any[] = [{ productId: 1, quantity: 2 }];
  const { client, call } = await connect(t, (req) => {
    if (req.path !== LIST) return shoppingList(req);
    for (const change of req.method === "PATCH" ? req.body.items : []) {
      const at = items.findIndex((it) => (it.productId ? it.productId === change.productId : it.description === change.description));
      if (at >= 0) items.splice(at, 1);
      if (change.quantity > 0) items.push(change);
    }
    return { items: items.map((it, position) => ({ position, ...it, productDetails: it.productId && { product: MILK } })) };
  });
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const res = await answer(...args);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return res;
  });
  await client.listTools();
  const add = (quantity: number) => call("ah_add_to_shopping_list", { items: [{ product_id: 1, quantity }] });
  return { client, call, add, items };
}

test("additions made at the same time all count", async (t) => {
  const { add, items } = await slowList(t);
  await Promise.all([add(1), add(3)]);
  assert.deepEqual(items.map((it) => it.quantity), [6]);
});

test("changes made at the same time land in the order they were asked for", async (t) => {
  const { add, call, items } = await slowList(t);
  await Promise.all([
    add(1),
    call("ah_clear_shopping_list", { confirm: "yes" }),
    call("ah_add_free_text_to_shopping_list", { name: "verse bloemen" }),
  ]);
  assert.deepEqual(items.map((it) => it.description), ["verse bloemen"]);
});

test("a change the client gave up on while it waited is not made", async (t) => {
  const { client, add, items } = await slowList(t);
  const send = (quantity: number, timeout?: number) =>
    client.callTool({ name: "ah_add_to_shopping_list", arguments: { items: [{ product_id: 1, quantity }] } }, { timeout });
  const first = send(1);
  const abandoned = send(50, 10);
  await assert.rejects(abandoned, /timed out/i);
  await first;
  await add(1);
  assert.deepEqual(items.map((it) => it.quantity), [4]);
});

test("ticking off says which items are not on the list", async (t) => {
  const { call } = await connect(t, shoppingList);
  const r = await call("ah_check_shopping_list_items", { product_ids: [1, 999], names: ["Eieren"] });
  assert.match(r.text, /^Ticked off.*halfvolle-melk\)\nNot found, so not changed: product 999, "eieren"\./);
});

test("adding a ticked-off product starts from the new quantity", async (t) => {
  const { call, requests } = await connect(t, (req) => {
    const ticked = { items: [{ position: 0, quantity: 2, strikedthrough: true, productDetails: { product: MILK } }] };
    return req.path === LIST && req.method === "GET" ? ticked : shoppingList(req);
  });
  await call("ah_add_to_shopping_list", { items: [{ product_id: 1, quantity: 1 }] });
  assert.deepEqual([patched(requests)[0].quantity, patched(requests)[0].strikeThrough], [1, false]);
});

test("removing sets the quantity to 0; unknown items are an error and change nothing", async (t) => {
  const { call, requests } = await connect(t, shoppingList);
  assert.equal((await call("ah_remove_from_shopping_list", { product_ids: [999] })).isError, true);
  assert.equal(patched(requests), undefined);
  await call("ah_remove_from_shopping_list", { product_ids: [1] });
  assert.deepEqual(patched(requests).map((i: Record<string, unknown>) => i.quantity), [0]);
});

test("tools that clear or delete need confirm=yes and send nothing without it", async (t) => {
  const { client, call, requests } = await connect(t, () => undefined);
  const { tools } = await client.listTools();
  const guarded = tools.filter((tool) => tool.inputSchema.properties?.confirm);
  assert.ok(guarded.length >= 4);
  for (const tool of guarded) {
    assert.equal(tool.annotations?.destructiveHint, true, tool.name);
    const r = await call(tool.name, { confirm: "no", list_id: "x", category_id: 1 });
    assert.equal(r.isError, true, tool.name);
    assert.match(r.text, /confirm must be "yes"/, tool.name);
  }
  assert.equal(requests.length, 0);
});

test("an active order: the list tools point to the order tools", async (t) => {
  const { call } = await connect(t, () => new Response("Server in order mode", { status: 400 }));
  const r = await call("ah_get_shopping_list");
  assert.equal(r.isError, true);
  assert.match(r.text, /ah_get_cart/);
});

test("the order tools change only the active order", async (t) => {
  const order = {
    id: 42,
    orderedProducts: [
      { quantity: 2, product: MILK },
      { quantity: 1, product: { webshopId: 2, title: "AH Kaas" } },
    ],
  };
  const { call, requests } = await connect(t, (req) => {
    if (req.path.startsWith("/mobile-services/order/v1/summaries/active")) return order;
    if (req.path.startsWith("/mobile-services/order/v1/items")) return {};
    return req.path.startsWith(PRODUCTS) ? [MILK] : undefined;
  });
  assert.equal((await call("ah_update_cart_item", { product_id: 1, quantity: 5 })).text, `Quantity set to 5: ${MILK_LINK}.`);
  assert.equal((await call("ah_remove_from_cart", { product_id: 1 })).text, `Removed from the order: ${MILK_LINK}.`);
  await call("ah_clear_cart", { confirm: "yes" });
  const puts = requests.filter((r) => r.method === "PUT");
  assert.deepEqual(
    puts.map((r) => r.body.items.map((i: Record<string, unknown>) => [i.productId, i.quantity])),
    [[[1, 5]], [[1, 0]], [[1, 0], [2, 0]]],
  );
});

test("without an active order the order tools change nothing", async (t) => {
  const { call, requests } = await connect(t, () => new Response("Order does not exist", { status: 404 }));
  assert.equal((await call("ah_update_cart_item", { product_id: 1, quantity: 5 })).isError, true);
  await call("ah_remove_from_cart", { product_id: 1 });
  await call("ah_clear_cart", { confirm: "yes" });
  assert.ok(requests.every((r) => r.method === "GET"));
});

test("results with links ask for clickable names next to the data", async (t) => {
  const { call } = await connect(t, shoppingList);
  const r = await call("ah_get_shopping_list");
  assert.equal(r.texts.length, 2);
  assert.match(r.texts[1]!, /clickable Markdown link/);
  assert.deepEqual(JSON.parse(r.text), r.data);
});

test("a rejected token is refreshed once and the call repeated", async (t) => {
  const { call, requests } = await connect(t, (req) => {
    if (req.path === "/mobile-auth/v1/auth/token/refresh") return { access_token: "new", refresh_token: "new-refresh", expires_in: 3600 };
    return req.token === "new" ? list : new Response("", { status: 401 });
  });
  assert.equal((await call("ah_get_shopping_list")).data.items.length, 2);
  assert.deepEqual(requests.map((r) => r.token), ["access", undefined, "new"]);
});

test("bought-before search: options go to AH, sorting happens here", async (t) => {
  const products = [
    { id: 1, title: "Duur", priceV2: { now: { amount: 5 } } },
    { id: 2, title: "Goedkoop", priceV2: { now: { amount: 1 } } },
    { id: 3, title: "Zonder prijs" },
  ];
  const { call, requests } = await connect(t, (req) => {
    if (req.operation === "PreviouslyBought") return { data: { productSearch: { products } } };
    if (!req.path.startsWith(PRODUCTS)) return undefined;
    const ids = new URLSearchParams(req.path.split("?")[1]).getAll("ids").map(Number);
    return ids.map((id) => ({ webshopId: id, title: products.find((p) => p.id === id)!.title, priceBeforeBonus: 1 }));
  });
  const r = await call("ah_search_products", { previously_bought: true, bonus: true, filters: ["organic"], sort: "price_low_high" });
  assert.deepEqual(r.data.searches[0].results.map((p: { title: string }) => p.title), ["Goedkoop", "Duur"]);
  const { input } = requests[0]!.body.variables;
  assert.deepEqual([input.previouslyBought, input.bonus, input.properties], [true, "ALL", ["np_biologisch"]]);
});

test("bought-before search goes on past products AH no longer sells, and sorts by Nutri-Score", async (t) => {
  const products = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, title: `P${i + 1}`, icons: [i === 119 ? "NUTRISCORE_A" : "NUTRISCORE_C"] }));
  const { call, requests } = await connect(t, (req) => {
    if (req.operation === "PreviouslyBought") return { data: { productSearch: { products } } };
    if (!req.path.startsWith(PRODUCTS)) return undefined;
    const ids = new URLSearchParams(req.path.split("?")[1]).getAll("ids").map(Number);
    return ids.filter((id) => id > 100).map((id) => ({ webshopId: id, title: `P${id}`, priceBeforeBonus: 1 }));
  });
  const titles = async (args: Record<string, unknown>) =>
    (await call("ah_search_products", { previously_bought: true, limit: 2, ...args })).data.searches[0].results.map((p: { title: string }) => p.title);
  assert.deepEqual(await titles({}), ["P101", "P102"]);
  requests.length = 0;
  assert.equal((await titles({ sort: "nutriscore" }))[0], "P120");
});

const ingredient = (id: number, text: string, name: string) => ({ id, text, name: { singular: name } });
const recipe = {
  id: 7, title: "Soep", href: "/allerhande/recept/R-R7/soep", servings: { number: 4, type: "personen" },
  ingredients: [ingredient(1, "2 uien", "ui"), ingredient(2, "1 tl zout", "zout"), ingredient(3, "1 l water", "water"), ingredient(4, "1 prei", "prei")],
};
const graphqlProduct = (id: number, title: string) => ({ id, title, priceV2: { now: { amount: 1 }, was: { amount: 1 } } });

test("a recipe adds AH's products and quantities, leaves out pantry items, and searches for the rest", async (t) => {
  const { call, requests } = await connect(t, (req) => {
    if (req.operation === "Recipe") return { data: { recipe } };
    if (req.operation === "RecipeProducts") {
      const suggestions = [
        { ingredient: { id: 1 }, productSuggestion: { quantity: 2, product: graphqlProduct(11, "AH Gele uien") } },
        { ingredient: { id: 2 }, optional: true, productSuggestion: null },
      ];
      return { data: { recipeProductSuggestionsV2: suggestions } };
    }
    if (req.path.startsWith("/mobile-services/product/search/v2?")) return { products: [{ webshopId: 14, title: "AH Prei", priceBeforeBonus: 1 }] };
    return req.path === LIST ? { items: [] } : undefined;
  });
  const { data } = await call("ah_add_recipe_to_shopping_list", { recipe_id: 7 });
  assert.deepEqual([data.pantry, data.skipped, data.not_found], [["1 tl zout"], ["1 l water"], []]);
  assert.deepEqual(patched(requests).map((i: Record<string, unknown>) => [i.productId, i.quantity]), [[11, 2], [14, 1]]);
});

test("a recipe still works without AH's suggestions, and dry_run adds nothing", async (t) => {
  const { call, requests } = await connect(t, (req) => {
    if (req.operation === "Recipe") return { data: { recipe } };
    if (req.operation === "RecipeProducts") return { errors: [{ message: "failed" }] };
    return { products: [{ webshopId: 11, title: "AH Gele uien", priceBeforeBonus: 1 }] };
  });
  const { data } = await call("ah_add_recipe_to_shopping_list", { recipe_id: 7, dry_run: true });
  assert.deepEqual(data.added.map((a: { ingredient: string }) => a.ingredient), ["2 uien"]);
  assert.deepEqual(data.not_found, ["1 tl zout", "1 prei"]);
  assert.match(data.warnings[0], /suggestions were not available/);
  assert.equal(patched(requests), undefined);
});

test("ingredients that share a product: several packs add up, single ones share", async (t) => {
  const packs = async (quantities: number[]) => {
    const suggestions = quantities.map((quantity, i) => ({ ingredient: { id: [1, 4][i] }, productSuggestion: { quantity, product: graphqlProduct(11, "AH Boter") } }));
    const { call, requests } = await connect(t, (req) => {
      if (req.operation === "Recipe") return { data: { recipe: { ...recipe, ingredients: [recipe.ingredients[0], recipe.ingredients[3]] } } };
      if (req.operation === "RecipeProducts") return { data: { recipeProductSuggestionsV2: suggestions } };
      return req.path === LIST ? { items: [] } : undefined;
    });
    const { data } = await call("ah_add_recipe_to_shopping_list", { recipe_id: 7 });
    assert.match(data.warnings[0], /2 ingredients use AH Boter/);
    t.mock.restoreAll();
    return patched(requests)[0].quantity;
  };
  assert.deepEqual([await packs([1, 1]), await packs([2, 1]), await packs([2, 2])], [1, 2, 4]);
});

test("a receipt without product links says that the lookup failed", async (t) => {
  const { call } = await connect(t, (req) => {
    if (req.operation === "ConvertPosIds") return { errors: [{ message: "failed" }] };
    return { data: { posReceiptDetails: { id: "r", products: [{ id: 5, name: "MELK", quantity: 1, amount: { amount: 1 } }] } } };
  });
  const { data } = await call("ah_get_receipt_details", { id: "r" });
  assert.equal(data.items[0].url, undefined);
  assert.match(data.warnings[0], /could not look up the products/);
});

test("stores are found even if AH can't give the opening hours", async (t) => {
  const { call } = await connect(t, (req) => {
    if (req.body.query.includes("openingDays")) return { errors: [{ message: "Cannot query field openingDays" }] };
    if (req.operation === "FavouriteStore") return { data: { storesFavouriteStore: null } };
    return { data: { storesSearch: { result: [{ id: 5, name: "Dam" }] } } };
  });
  const { data } = await call("ah_search_stores", { postal_code: "1012AB" });
  assert.deepEqual(data.stores, [{ id: 5, name: "Dam" }]);
});

test("store opening hours start today and show closed days", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-31T12:00:00Z") });
  const day = (date: string, open: boolean) => ({ date, openingHour: open ? { openFrom: "08:00", openUntil: "19:00" } : null });
  const store = { id: 5, name: "Dam", openingDays: [[day("2026-12-30", true), day("2026-12-31", true), day("2027-01-01", false)]] };
  const { call } = await connect(t, (req) => {
    if (req.operation === "FavouriteStore") return { data: { storesFavouriteStore: null } };
    return { data: { storesSearch: { result: [store] } } };
  });
  const { data } = await call("ah_search_stores", { postal_code: "1012AB" });
  assert.deepEqual(data.stores[0].opening_hours, [
    { date: "2026-12-31", day: "Thursday", hours: "08:00-19:00" },
    { date: "2027-01-01", day: "Friday", hours: "closed" },
  ]);
});
