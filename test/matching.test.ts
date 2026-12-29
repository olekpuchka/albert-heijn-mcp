import assert from "node:assert/strict";
import { test } from "node:test";
import type { Product, ProductChoice } from "../src/ahapi/index.ts";
import { matchScore, pickProduct, preferredChoice } from "../src/tools/matching.ts";

const product = (title: string, price = 1, bonus?: number): Product => ({
  webshopId: title.length,
  title,
  priceBeforeBonus: price,
  currentPrice: bonus ?? price,
  isBonus: bonus !== undefined,
});
const choice = (title: string, price: number, quantity = 1, bonus?: number): ProductChoice => ({ product: product(title, price, bonus), quantity });
const pick = (ingredient: string, titles: string[]) => pickProduct(ingredient, titles.map((t) => product(t)), true)?.title;

test("picks the plain product over ones that only mention it", () => {
  assert.equal(pick("appel", ["Knijpyoghurt appel", "AH Appels"]), "AH Appels");
  assert.equal(pick("middelgrote ui", ["AH Bieslook ui dip chips", "AH Gele uien"]), "AH Gele uien");
  assert.equal(pick("rode paprika", ["AH Paprika groen", "AH Paprika rood"]), "AH Paprika rood");
});

test("picks nothing rather than a product that shares a word", () => {
  assert.equal(pick("zout", ["AH Vaatwaszout"]), undefined);
  assert.equal(pick("groot pitabroodje", ["AH Mandarijnen groot"]), undefined);
  assert.equal(pick("half-om-halfgehakt", ["AH Appelkruimelvlaai half"]), undefined);
  assert.equal(pick("bloem", ["AH Bloemkool"]), undefined);
});

test("counts plurals and compounds, and ignores accents and labels", () => {
  assert.equal(matchScore("ui", "AH Biologisch Uien"), 1);
  assert.equal(matchScore("crème fraîche", "AH Creme fraiche"), 1);
  assert.equal(matchScore("bloem", "AH Tarwebloem"), 0.75);
});

test("among equally good names, prefers a bonus only when asked", () => {
  const products = [product("AH Knoflook", 1), product("AH Biologisch Knoflook", 2, 1.5)];
  assert.equal(pickProduct("knoflook", products, true)?.title, "AH Biologisch Knoflook");
  assert.equal(pickProduct("knoflook", products, false)?.title, "AH Knoflook");
});

test("swaps AH's suggestion only for the same kind of product on bonus that costs no more", () => {
  const swap = (alternatives: ProductChoice[], preferBonus = true) =>
    preferredChoice("crème fraîche", { ingredientId: 1, pantry: false, choice: choice("AH Crème fraîche", 1), alternatives }, preferBonus)?.product.title;
  assert.equal(swap([choice("AH Biologisch Crème fraîche", 1.2, 1, 0.9)]), "AH Biologisch Crème fraîche");
  assert.equal(swap([choice("AH Biologisch Crème fraîche", 1.2, 1, 0.9)], false), "AH Crème fraîche");
  // Two packs needed, so dearer.
  assert.equal(swap([choice("AH Biologisch Crème fraîche", 1.2, 2, 0.9)]), "AH Crème fraîche");
  assert.equal(swap([choice("AH Terra Plantaardig alternatief crème fraîche", 0.9, 1, 0.8)]), "AH Crème fraîche");
  assert.equal(swap([choice("AH Spruitjes", 0.9, 1, 0.5)]), "AH Crème fraîche");
});
