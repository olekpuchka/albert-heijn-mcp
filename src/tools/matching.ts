// Matching a recipe's ingredients to products by name.

import { type IngredientProducts, type Product, type ProductChoice, productPrices } from "../ahapi/index.ts";

/** Words that mark an ingredient nobody buys: "kokend water", "500 ml water", not "waterkers" or "kokoswater". */
export const TAP_WATER = new Set(["water", "kraanwater", "ijswater"]);

/** Words that say nothing about what the product is: labels, sizes, packaging and filler. */
const NEUTRAL = new Set(
  ["ah", "biologisch", "biologische", "bio", "excellent", "basic", "terra", "vers", "verse", "stuk", "stuks", "per"].concat(
    ["klein", "kleine", "middelgroot", "middelgrote", "groot", "grote"],
    ["uit", "in", "met", "van", "en", "of", "de", "het", "een"],
    ["blik", "pot", "potje", "pak", "zak", "fles", "schaal", "net", "doos", "doosje", "bak", "bakje", "tros"],
  ),
);

/** Product types that make a title a flavoured product ("knijpyoghurt appel", "crackers zout") unless the ingredient names them. */
const PRODUCT_TYPES = ["yoghurt", "kwark", "vla", "toetje", "sap", "drank", "limonade", "smoothie", "thee"].concat(
  ["crackers", "chips", "pretzels", "popcorn", "koek", "koekjes", "wafels", "reep", "snoep", "zoutjes", "ijs"],
  // Salt for the dishwasher, not the kitchen.
  ["vaatwaszout"],
);

/** Dutch adjective forms: "rode paprika" is AH's "Paprika rood". */
const BASE: Record<string, string> = { rode: "rood", gele: "geel", groene: "groen", witte: "wit", zwarte: "zwart", zoete: "zoet" };

/** Lowercase words without accents or neutral ones, e.g. for a search query. */
export const plainWords = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length > 1 && !NEUTRAL.has(w));

/** plainWords with adjectives in their base form, for comparing. */
export const words = (s: string) => plainWords(s).map((w) => BASE[w] ?? w);

/** Regular plural and diminutive endings: "uien", "appeltjes". Irregular ones like "eieren" are not covered. */
const ENDINGS = ["s", "en", "n", "tje", "tjes"];

export const sameWord = (a: string, b: string) => a === b || ENDINGS.some((e) => b === a + e || a === b + e);

/**
 * How well a product title names an ingredient: matched ingredient words, minus 0.1 per other title
 * word, which ready meals and mixes have many of, and 0.3 more per product type (yoghurt, crackers) the
 * ingredient doesn't name. A word or its plural counts 1. Dutch compounds end in
 * their noun, so a shared end counts 0.75 ("tarwebloem" is flour) and a shared start only 0.25
 * ("bloemkool" is not); both need 4+ letters in common.
 */
export function matchScore(ingredient: string, title: string): number {
  const want = words(ingredient);
  const have = words(title);
  if (want.length === 0) return 0;
  const used = new Set<string>();
  let matched = 0;
  for (const w of want) {
    let best = 0;
    let bestWord = "";
    for (const t of have) {
      const long = Math.min(t.length, w.length) >= 4;
      const score = sameWord(w, t)
        ? 1
        : long && (t.endsWith(w) || w.endsWith(t))
          ? 0.75
          : long && (t.startsWith(w) || w.startsWith(t))
            ? 0.25
            : 0;
      if (score > best) [best, bestWord] = [score, t];
    }
    matched += best;
    if (bestWord) used.add(bestWord);
  }
  if (matched === 0) return 0;
  const extra = have.filter((t) => !used.has(t)).length;
  // Matched words count too: "zoutjes" (a snack) is not "zout".
  const flavoured = have.filter((t) => !want.includes(t) && PRODUCT_TYPES.some((type) => t.endsWith(type))).length;
  return matched / want.length - 0.1 * extra - 0.3 * flavoured;
}

/** Lowest matchScore that counts as a match: below it, a product shares a word but is something else. */
const MIN_SCORE = 0.5;

/** The best-named product for an ingredient; among equally good ones, one on bonus if preferBonus. */
export function pickProduct(ingredient: string, products: Product[], preferBonus: boolean): Product | undefined {
  const scored = products.map((p) => ({ p, score: matchScore(ingredient, p.title) })).filter((x) => x.score >= MIN_SCORE);
  if (scored.length === 0) return undefined;
  const best = Math.max(...scored.map((x) => x.score));
  const top = scored.filter((x) => x.score === best).map((x) => x.p);
  return (preferBonus && top.find((p) => p.isBonus)) || top[0];
}

/**
 * AH's product for an ingredient or, if preferBonus, an alternative on bonus that is the same kind of product
 * and costs no more for the amount needed: AH's alternatives include other products and pricier ones.
 */
export function preferredChoice(ingredient: string, s: IngredientProducts, preferBonus: boolean): ProductChoice | undefined {
  const { choice } = s;
  if (!choice || !preferBonus || choice.product.isBonus) return choice;
  const cost = ({ product, quantity }: ProductChoice) => {
    const { regular, bonus } = productPrices(product);
    return (bonus || regular) * quantity;
  };
  const score = Math.max(matchScore(ingredient, choice.product.title), MIN_SCORE);
  // A word that neither the ingredient nor AH's product has makes it something else, e.g. "plantaardig".
  const known = [...words(ingredient), ...words(choice.product.title)];
  const sameKind = (title: string) => matchScore(ingredient, title) >= score && words(title).every((w) => known.some((k) => sameWord(k, w)));
  const better = s.alternatives
    .filter((a) => a.product.isBonus && cost(a) > 0 && cost(a) <= cost(choice) && sameKind(a.product.title))
    .sort((a, b) => cost(a) - cost(b));
  return better[0] ?? choice;
}
