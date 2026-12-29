import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  type AhClient,
  addProductsToShoppingList,
  addTextToShoppingList,
  checkShoppingListItems,
  getShoppingList,
  isOrderMode,
  type ListItem,
  productUrl,
  removeFromShoppingList,
} from "../ahapi/index.ts";
import {
  addAuthedTool,
  changeQueue,
  confirmInput,
  itemText,
  link,
  MAX_ITEMS,
  MAX_QUANTITY,
  productItems,
  productLinks,
  structured,
  text,
  type ToolContext,
  wrapError,
} from "./common.ts";

/** Replaces AH's "Server in order mode" error. */
const ORDER_MODE_MESSAGE =
  "the shopping list is not available while a delivery order is active: " +
  "AH moved its products into the order when the delivery slot was chosen. " +
  "Use ah_get_cart, ah_update_cart_item and ah_remove_from_cart to view or change the order";

/** Runs a shopping-list call; errors are prefixed with action, or replaced with ORDER_MODE_MESSAGE. */
export async function listCall<T>(action: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw isOrderMode(err) ? new Error(ORDER_MODE_MESSAGE) : wrapError(action, err);
  }
}

/**
 * For every change to the list: most read it and write back quantities, and they should land in the
 * order they were asked for. The server serves one AH account, so there is one list.
 */
export const listChanges = changeQueue();

/** Which list items a call is about. */
const itemsInput = {
  product_ids: z
    .array(z.number().int())
    .max(MAX_ITEMS)
    .optional()
    .describe("Product IDs of the items, e.g. [123456, 789012]. Use for product items."),
  names: z
    .array(z.string())
    .max(MAX_ITEMS)
    .optional()
    .describe('Names of free-text items, e.g. ["verse bloemen"]. Use for items without a product ID.'),
};

/** The list items with these product ids or free-text names, and a note on the ones that are not on the list; throws if none are. */
async function findItems(c: AhClient, args: { product_ids?: number[]; names?: string[] }): Promise<{ items: ListItem[]; missing: string }> {
  const ids = new Set((args.product_ids ?? []).filter((id) => id > 0));
  const names = new Set((args.names ?? []).filter(Boolean).map((n) => n.toLowerCase()));
  if (ids.size === 0 && names.size === 0) throw new Error("provide at least one product_id or name");
  const list = await listCall("failed to read shopping list", () => getShoppingList(c));
  const items = list.filter((it) => ids.has(it.productId) || (it.productId === 0 && names.has(it.name.toLowerCase())));
  if (items.length === 0) throw new Error("no matching items found on the shopping list");
  for (const it of items) {
    if (it.productId) ids.delete(it.productId);
    else names.delete(it.name.toLowerCase());
  }
  const missing = [...[...ids].map((id) => `product ${id}`), ...[...names].map((n) => `"${n}"`)];
  return {
    items,
    missing: missing.length
      ? `\nNot found, so not changed: ${missing.join(", ")}. See ah_get_shopping_list; products are found by product_id, not by name.`
      : "",
  };
}

/** The items' names, products linked. */
const itemNames = (items: ListItem[]) =>
  items.map((it) => (it.productId ? link(it.name, productUrl(it.productId, it.name)) : it.name)).join(", ");

export function registerShoppingListTools(server: McpServer, ctx: ToolContext): void {
  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_get_shopping_list",
      title: "Albert Heijn: View Shopping List",
      kind: "readOnly",
      output: {
        items: z.array(
          z.object({
            position: z.number(),
            name: z.string(),
            product_id: z.number().optional(),
            url: z.string().optional(),
            quantity: z.number(),
            checked: z.boolean().optional(),
          }),
        ),
      },
      description:
        "Get the contents of the Albert Heijn shopping list (boodschappenlijst). " +
        "In the AH app this is the basket the user fills while shopping; choosing a delivery slot moves its products " +
        "into an order, after which the list is unavailable until the order is done (use ah_get_cart then). " +
        "Returns item names, quantities, product IDs, and checked: true for items that are ticked off.",
    },
    async (c) => {
      const items = await listCall("failed to get shopping list", () => getShoppingList(c));
      return structured(
        {
          items: items.map((it) => ({
            position: it.position,
            name: it.name,
            product_id: it.productId || undefined,
            url: it.productId ? productUrl(it.productId, it.name) : undefined,
            quantity: it.quantity,
            checked: it.checked || undefined,
          })),
        },
        items.length ? undefined : "Your shopping list is empty.",
      );
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_add_to_shopping_list",
      title: "Albert Heijn: Add to Shopping List",
      kind: "additive",
      queue: listChanges,
      description:
        "Add one or more products to your Albert Heijn shopping list. " +
        "Pass an array of items, each with product_id (int) and quantity (int). " +
        "Products already on the list get the quantity added; ones that were ticked off start again from this quantity. " +
        "Returns confirmation listing the names of successfully added products.",
      input: {
        items: productItems.describe('Items to add, e.g. [{"product_id": 123456, "quantity": 2}]'),
      },
    },
    async (c, { items }) => {
      const quantities = new Map<number, number>();
      for (const it of items) {
        if (it.product_id > 0 && it.quantity > 0) {
          quantities.set(it.product_id, (quantities.get(it.product_id) ?? 0) + it.quantity);
        }
      }
      if (quantities.size === 0) {
        throw new Error("no valid items provided (each item needs product_id > 0 and quantity > 0)");
      }
      for (const [id, qty] of quantities) {
        if (qty > MAX_QUANTITY) throw new Error(`product ${id} adds up to ${qty}; at most ${MAX_QUANTITY} per call`);
      }
      await listCall("failed to add items", () => addProductsToShoppingList(c, quantities));

      const links = await productLinks(c, [...quantities.keys()]);
      const lines = [...quantities].map(([id, qty]) => `${links.get(id)} (x${qty})`);
      return text(`Added to shopping list:\n- ${lines.join("\n- ")}`);
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_add_free_text_to_shopping_list",
      title: "Albert Heijn: Add Free-Text to Shopping List",
      kind: "additive",
      queue: listChanges,
      description:
        "Add a free-text item to the Albert Heijn shopping list (no product ID needed). " +
        "Use for reminders like 'verse bloemen', 'any good wine', or items not found in search. " +
        "Free-text items have no quantity: put amounts in the text, e.g. '2 bossen bloemen'.",
      input: {
        name: itemText.describe("Free-text item description, e.g. 'verse bloemen', 'goede rode wijn'"),
      },
    },
    async (c, args) => {
      if (!args.name) throw new Error("name is required");
      await listCall("failed to add free-text item", () => addTextToShoppingList(c, args.name));
      return text(`Added '${args.name}' to shopping list.`);
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_check_shopping_list_items",
      title: "Albert Heijn: Tick Off Shopping List Items",
      kind: "additive",
      queue: listChanges,
      description:
        "Tick items on the Albert Heijn shopping list off, e.g. when the user has them in the cart or at home; " +
        "checked=false unticks them. Ticked items stay on the list; to take them off, use ah_remove_from_shopping_list. " +
        "For product items pass product_ids; for free-text items pass names. Get both from ah_get_shopping_list.",
      input: {
        ...itemsInput,
        checked: z.boolean().optional().describe("true ticks the items off (default), false unticks them"),
      },
    },
    async (c, args) => {
      const checked = args.checked !== false;
      const { items, missing } = await findItems(c, args);
      await listCall("failed to update shopping list", () => checkShoppingListItems(c, items, checked));
      return text(`${checked ? "Ticked off" : "Unticked"} on the shopping list: ${itemNames(items)}${missing}`);
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_remove_from_shopping_list",
      title: "Albert Heijn: Remove from Shopping List",
      kind: "destructive",
      queue: listChanges,
      description:
        "Remove one or more items from the Albert Heijn Boodschappenlijst. " +
        "For product items pass product_ids; for free-text items pass names. " +
        "Get product_ids from ah_get_shopping_list.",
      input: itemsInput,
    },
    async (c, args) => {
      const { items, missing } = await findItems(c, args);
      await listCall("failed to update shopping list", () => removeFromShoppingList(c, items));
      return text(`Removed from shopping list: ${itemNames(items)}${missing}`);
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_clear_shopping_list",
      title: "Albert Heijn: Clear Shopping List",
      kind: "destructive",
      queue: listChanges,
      description: 'Remove ALL items from the Albert Heijn shopping list. Irreversible — requires confirm="yes".',
      input: confirmInput,
    },
    async (c, { confirm }) => {
      if (confirm !== "yes") throw new Error('confirm must be "yes" to clear the shopping list');
      const items = await listCall("failed to read shopping list", () => getShoppingList(c));
      if (items.length === 0) return text("Shopping list is already empty.");
      await listCall("failed to clear shopping list", () => removeFromShoppingList(c, items));
      return text("Shopping list cleared.");
    },
  );
}
