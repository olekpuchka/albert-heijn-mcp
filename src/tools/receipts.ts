import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type AhClient, convertPosIds, getReceipt, getReceipts, POS_IDS_BATCH, type Product, productsByIds, productUrl } from "../ahapi/index.ts";
import { log } from "../log.ts";
import { addAuthedTool, formatDate, nonFatal, orDefault, structured, type ToolContext } from "./common.ts";

export function registerReceiptTools(server: McpServer, ctx: ToolContext): void {
  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_get_receipts",
      title: "Albert Heijn: Receipts",
      kind: "readOnly",
      output: { receipts: z.array(z.object({ id: z.string(), date: z.string(), total_amount: z.number() })) },
      description:
        "List recent Albert Heijn in-store receipts (kassabonnen). " +
        "Returns receipt id, date, and total amount. " +
        "Use ah_get_receipt_details with the id to see individual items.",
      input: { limit: z.number().int().optional().describe("Maximum number of results to return (default 10)") },
    },
    async (c, { limit }) => {
      const receipts = await getReceipts(c, Math.min(orDefault(limit, 10), 50));
      return structured({
        receipts: receipts.map((r) => ({ id: r.id, date: formatDate(r.dateTime, true), total_amount: r.total })),
      });
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_get_receipt_details",
      title: "Albert Heijn: Receipt Details",
      kind: "readOnly",
      output: {
        id: z.string(),
        items: z.array(
          z.object({
            name: z.string(),
            title: z.string().optional(),
            product_id: z.number().optional(),
            url: z.string().optional(),
            quantity: z.number().optional(),
            unit_price: z.number().optional(),
            total: z.number(),
            deposit: z.number().optional(),
          }),
        ),
        discounts: z.array(z.object({ name: z.string(), amount: z.number() })).optional(),
        koopzegels: z.object({ quantity: z.number(), amount: z.number() }).optional(),
        payments: z.array(z.object({ method: z.string(), amount: z.number() })).optional(),
        total_amount: z.number().optional(),
        warnings: z.array(z.string()).optional(),
      },
      description:
        "Get full details of a single Albert Heijn in-store receipt (kassabon) by its id. " +
        "Returns all purchased items with name (as printed, often abbreviated), title and product_id of the product where AH still sells it, quantity, unit price, line total and deposit (statiegeld), " +
        "plus any discounts, koopzegels (savings stamps) bought, payment method and total_amount. " +
        "Get the id from ah_get_receipts first.",
      input: { id: z.string().describe("Receipt transaction ID from ah_get_receipts") },
    },
    async (c, { id }) => {
      if (!id) throw new Error("id is required");
      const r = await getReceipt(c, id);
      const warnings: string[] = [];
      const products = await receiptProducts(c, r.items.flatMap((it) => it.posId ?? []), warnings);
      return structured({
        id: r.id,
        items: r.items.map((it) => {
          const p = it.posId ? products.get(it.posId) : undefined;
          return {
            name: it.name,
            title: p?.title,
            product_id: p?.webshopId,
            url: p && productUrl(p.webshopId, p.title),
            quantity: it.quantity || undefined,
            unit_price: it.unitPrice || undefined,
            total: it.total,
            deposit: it.deposit,
          };
        }),
        discounts: r.discounts.length ? r.discounts : undefined,
        koopzegels: r.stamps,
        payments: r.payments.length ? r.payments : undefined,
        total_amount: r.total,
        warnings: warnings.length ? warnings : undefined,
      });
    },
  );
}

/** Till id → webshop product, for the ones AH can map; empty if the lookup fails, as the receipt stands without it. Adds to warnings. */
function receiptProducts(c: AhClient, posIds: number[], warnings: string[]): Promise<Map<number, Product>> {
  return nonFatal(
    async () => {
      const distinct = [...new Set(posIds)];
      const ids = new Map<number, number>();
      for (let i = 0; i < distinct.length; i += POS_IDS_BATCH) {
        for (const [posId, id] of await convertPosIds(c, distinct.slice(i, i + POS_IDS_BATCH))) ids.set(posId, id);
      }
      const byId = new Map((await productsByIds(c, [...new Set(ids.values())])).map((p) => [p.webshopId, p]));
      return new Map([...ids].flatMap(([posId, id]) => (byId.has(id) ? [[posId, byId.get(id)!] as const] : [])));
    },
    (err) => {
      log.warn("could not look up the receipt's products", { err });
      warnings.push("could not look up the products, so titles and links are missing; AH may still sell them");
      return new Map<number, Product>();
    },
  );
}
