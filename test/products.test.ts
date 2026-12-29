import assert from "node:assert/strict";
import { test } from "node:test";
import { ahPageUrl, decodeEntities, hasValidCheckDigit, normalizeBarcode, productPrices, productUrl } from "../src/ahapi/index.ts";

test("prices: a bonus price only when the product costs less", () => {
  const base = { webshopId: 1, title: "x" };
  assert.deepEqual(productPrices({ ...base, priceBeforeBonus: 2, currentPrice: 1.5, isBonus: true }), { regular: 2, bonus: 1.5 });
  // "2 voor 3.50": AH sends the regular price as both.
  assert.deepEqual(productPrices({ ...base, priceBeforeBonus: 2, currentPrice: 2, isBonus: true }), { regular: 2, bonus: 0 });
  assert.deepEqual(productPrices({ ...base, priceBeforeBonus: 2 }), { regular: 2, bonus: 0 });
  assert.deepEqual(productPrices(base), { regular: 0, bonus: 0 });
});

test("product links", () => {
  assert.equal(productUrl(1, "AH Crème fraîche 30% (groot)"), "https://www.ah.nl/producten/product/wi1/ah-creme-fraiche-30-groot");
  assert.equal(productUrl(1), "https://www.ah.nl/producten/product/wi1");
});

test("page links stay on ah.nl", () => {
  assert.equal(ahPageUrl("/allerhande/recept/R-R1/x", "fallback"), "https://www.ah.nl/allerhande/recept/R-R1/x");
  assert.equal(ahPageUrl("https://example.com/x", "fallback"), "fallback");
  assert.equal(ahPageUrl("//example.com/x", "fallback"), "fallback");
});

test("barcodes: accepted forms and check digits", () => {
  assert.equal(normalizeBarcode("8710400 280507"), "8710400280507");
  assert.equal(normalizeBarcode("036000291452"), "0036000291452");
  assert.equal(normalizeBarcode("08710400280507"), "8710400280507");
  assert.equal(normalizeBarcode("x8710400280507"), undefined);
  assert.equal(normalizeBarcode("12345"), undefined);
  assert.equal(hasValidCheckDigit("8710400280507"), true);
  assert.equal(hasValidCheckDigit("8710400280508"), false);
});

test("HTML entities in recipe text", () => {
  assert.equal(decodeEntities("1&#189; teen &amp; cr&#xe8;me &unknown;"), "1½ teen & crème &unknown;");
});
