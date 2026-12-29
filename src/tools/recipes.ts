import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  addProductsToShoppingList,
  ahPageUrl,
  getMealPlan,
  getRecipe,
  getRecipeProducts,
  type ProductChoice,
  productUrl,
  type RecipeFilter,
  type RecipeSort,
  recipeUrl,
  searchRecipes,
} from "../ahapi/index.ts";
import { log } from "../log.ts";
import { addAuthedTool, MAX_ITEMS, MAX_QUANTITY, nonFatal, orDefault, parallel, structured, type ToolContext, wrapError } from "./common.ts";
import { pickProduct, plainWords, preferredChoice, sameWord, TAP_WATER, words } from "./matching.ts";
import { search } from "./products.ts";
import { listCall, listChanges } from "./shoppingList.ts";
import { productSummary, summarizeProduct } from "./views.ts";

/** Title of a planner entry AH sent without one. */
const UNTITLED = "(untitled; see the AH app)";

export const recipeIdInput = z.number().int().describe("Allerhande recipe id, e.g. from ah_search_recipes");

const num = z.number().optional();
const str = z.string().optional();
const strs = z.array(z.string()).optional();

/** Recipe search filters → AH filter group and value. */
const RECIPE_FILTERS = {
  // Labels
  easy: ["veel-gebruikt", "makkelijk"],
  quick: ["veel-gebruikt", "snel"],
  budget: ["veel-gebruikt", "budget"],
  healthy: ["veel-gebruikt", "gezond"],
  light: ["veel-gebruikt", "slank"],
  // Course
  main_course: ["menugang", "hoofdgerecht"],
  starter: ["menugang", "voorgerecht"],
  side_dish: ["menugang", "bijgerecht"],
  dessert: ["menugang", "nagerecht"],
  breakfast: ["menugang", "ontbijt"],
  brunch: ["menugang", "brunch"],
  lunch: ["menugang", "lunch"],
  snack: ["menugang", "tussendoortje"],
  appetizer: ["menugang", "borrelhapje"],
  baking: ["menugang", "gebak"],
  kids: ["menugang", "kindergerecht"],
  // Dish
  pasta: ["soort-gerecht", "pasta"],
  rice: ["soort-gerecht", "rijst"],
  salad: ["soort-gerecht", "salade"],
  soup: ["soort-gerecht", "soep"],
  stamppot: ["soort-gerecht", "stamppot"],
  quiche: ["soort-gerecht", "quiche"],
  wrap: ["soort-gerecht", "wrap"],
  sandwich: ["soort-gerecht", "brood-sandwiches"],
  // Main ingredient
  meat: ["recepten-met", "vlees"],
  poultry: ["recepten-met", "gevogelte"],
  fish: ["recepten-met", "vis"],
  shellfish: ["recepten-met", "schaal-schelpdieren"],
  meat_substitute: ["recepten-met", "vleesvervanger"],
  // Diet
  vegetarian: ["speciale-wensen", "vegetarisch"],
  vegan: ["speciale-wensen", "veganistisch"],
  no_meat: ["speciale-wensen", "zonder-vlees"],
  no_meat_or_fish: ["speciale-wensen", "zonder-vlees-vis"],
  gluten_free: ["speciale-wensen", "glutenvrij"],
  lactose_free: ["speciale-wensen", "lactosevrij"],
  high_protein: ["speciale-wensen", "eiwitrijk"],
  keto: ["speciale-wensen", "keto"],
  // Occasion
  christmas: ["momenten", "kerst"],
  easter: ["momenten", "pasen"],
  new_year: ["momenten", "oud-en-nieuw"],
  birthday: ["momenten", "verjaardag"],
  barbecue: ["momenten", "barbecue"],
  picnic: ["momenten", "picknick"],
  party: ["momenten", "borrel"],
  // Season
  spring: ["seizoen", "lente"],
  summer: ["seizoen", "zomer"],
  autumn: ["seizoen", "herfst"],
  winter: ["seizoen", "winter"],
  // Cooking method
  oven: ["kooktechniek", "oven"],
  airfryer: ["kooktechniek", "airfryer"],
  grill: ["kooktechniek", "grillen"],
  stir_fry: ["kooktechniek", "roerbakken-wokken"],
  stew: ["kooktechniek", "stoven"],
  steam: ["kooktechniek", "stomen"],
  // Cuisine
  italian: ["keuken", "italiaans"],
  dutch: ["keuken", "nederlands"],
  french: ["keuken", "frans"],
  spanish: ["keuken", "spaans"],
  greek: ["keuken", "grieks"],
  mediterranean: ["keuken", "mediterraan"],
  middle_eastern: ["keuken", "midden-oosters"],
  moroccan: ["keuken", "marokkaans"],
  turkish: ["keuken", "turks"],
  asian: ["keuken", "aziatisch"],
  chinese: ["keuken", "chinees"],
  japanese: ["keuken", "japans"],
  thai: ["keuken", "thais"],
  vietnamese: ["keuken", "vietnamees"],
  indian: ["keuken", "indiaas"],
  indonesian: ["keuken", "indonesisch"],
  surinamese: ["keuken", "surinaams"],
  mexican: ["keuken", "mexicaans"],
  american: ["keuken", "amerikaans"],
} as const satisfies Record<string, readonly [string, string]>;
type RecipeFilterName = keyof typeof RECIPE_FILTERS;

const RECIPE_SORTS = { relevance: "MOST_RELEVANT", newest: "NEWEST", popular: "POPULAR" } as const satisfies Record<
  string,
  RecipeSort
>;
type RecipeSortName = keyof typeof RECIPE_SORTS;

/** Filter names → AH filters, one per group. */
function recipeFilters(names: readonly RecipeFilterName[]): RecipeFilter[] {
  const groups = new Map<string, Set<string>>();
  for (const name of names) {
    const [group, value] = RECIPE_FILTERS[name];
    groups.set(group, (groups.get(group) ?? new Set()).add(value));
  }
  return [...groups].map(([group, values]) => ({ group, values: [...values] }));
}

/** Search results scored per ingredient: AH ranks flavoured products (apple yoghurt) above plain ones (apples). */
const CANDIDATES = 20;

export function registerRecipeTools(server: McpServer, ctx: ToolContext): void {
  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_search_recipes",
      title: "Albert Heijn: Search Recipes",
      kind: "readOnly",
      description:
        "Search Allerhande, Albert Heijn's recipe collection. Dutch search terms work best, " +
        "e.g. 'pasta', 'stamppot', 'kip curry'; a recipe matches when it has all the words. " +
        "filters narrows results to recipes matching all of them, e.g. ['vegetarian', 'quick', 'italian']: " +
        "a label (easy, quick, budget, healthy, light), course (main_course, lunch, dessert, ...), " +
        "dish (pasta, soup, salad, ...), main ingredient (meat, fish, ...), diet (vegan, gluten_free, ...), " +
        "occasion, season, cooking method (oven, airfryer, ...) or cuisine (italian, asian, ...). " +
        "query may be left out to browse by filters alone. " +
        "sort orders results: relevance (default), newest, popular. " +
        "Returns id, title, url, cook_minutes, servings, courses, nutri_score, rating, and corrected_query " +
        "when AH fixed a typo. Use the id with ah_get_recipe for ingredients and steps.",
      input: {
        query: z.string().optional().describe("Search text, e.g. 'pasta zalm'"),
        filters: z
          .array(z.enum(Object.keys(RECIPE_FILTERS) as [RecipeFilterName, ...RecipeFilterName[]]))
          .optional()
          .describe('Only recipes matching all of these, e.g. ["vegetarian", "quick"]'),
        sort: z
          .enum(Object.keys(RECIPE_SORTS) as [RecipeSortName, ...RecipeSortName[]])
          .optional()
          .describe("Result order (default relevance)"),
        limit: z.number().int().optional().describe("Maximum number of results (default 10, max 30)"),
      },
      output: {
        total: z.number(),
        corrected_query: str,
        recipes: z.array(
          z.object({
            id: z.number(),
            title: z.string(),
            url: z.string(),
            cook_minutes: num,
            oven_minutes: num,
            wait_minutes: num,
            servings: str,
            courses: strs,
            nutri_score: str,
            rating: str,
          }),
        ),
      },
    },
    async (c, args) => {
      const text = args.query?.trim() ?? "";
      const filters = recipeFilters(args.filters ?? []);
      if (!text && filters.length === 0) throw new Error("provide a query, filters, or both");
      const { total, recipes, correctedText } = await searchRecipes(c, text, Math.min(orDefault(args.limit, 10), 30), {
        filters,
        sort: RECIPE_SORTS[args.sort ?? "relevance"],
      });
      // A message replaces the JSON text, so only an empty result gets one; corrected_query carries a correction.
      const searchedText = correctedText ? `"${correctedText}" (corrected from "${text}")` : text && `"${text}"`;
      const searched = [searchedText, args.filters?.length && `filters ${args.filters.join(", ")}`]
        .filter(Boolean)
        .join(" with ");
      const message = recipes.length ? undefined : `No recipes found for ${searched}.`;
      return structured(
        {
          total,
          corrected_query: correctedText,
          recipes: recipes.map((r) => ({
            id: r.id,
            title: r.title,
            url: recipeUrl(r.id, r.slug),
            cook_minutes: r.time?.cook || undefined,
            oven_minutes: r.time?.oven || undefined,
            wait_minutes: r.time?.wait || undefined,
            servings: r.serving ? `${r.serving.number} ${r.serving.type}` : undefined,
            courses: r.courses?.length ? r.courses : undefined,
            nutri_score: r.nutriScore || undefined,
            rating: rating(r.rating),
          })),
        },
        message,
      );
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_get_recipe",
      title: "Albert Heijn: Recipe",
      kind: "readOnly",
      description:
        "Get an Allerhande recipe by id: ingredients, preparation steps, and nutrition per serving. " +
        "Set servings to scale the ingredient quantities. " +
        "To shop for it, use ah_add_recipe_to_shopping_list.",
      input: {
        recipe_id: recipeIdInput,
        servings: z.number().int().optional().describe("Number of servings to scale the ingredients to"),
      },
      output: {
        id: z.number(),
        title: z.string(),
        url: z.string(),
        description: str,
        cook_minutes: num,
        servings: z.string(),
        courses: strs,
        cuisines: strs,
        nutri_score: str,
        rating: str,
        ingredients: z.array(z.string()),
        steps: z.array(z.string()),
        nutrition_per_serving: z.record(z.string(), z.string()).optional(),
      },
    },
    async (c, args) => {
      if (args.recipe_id <= 0) throw new Error("recipe_id is required");
      const servings = args.servings && args.servings > 0 ? args.servings : undefined;
      const r = await getRecipe(c, args.recipe_id, servings).catch((err: unknown) => {
        // AH redacts the reason, which is usually an unknown id. The cause keeps a 401 visible.
        throw wrapError(`could not get recipe ${args.recipe_id}; check the id`, err);
      });
      const n = r.nutritions;
      return structured({
        id: r.id,
        title: r.title,
        url: ahPageUrl(r.href, recipeUrl(r.id, "")),
        description: r.description || undefined,
        cook_minutes: r.cookTime || undefined,
        servings: `${servings ?? r.servings.number} ${r.servings.type}`,
        courses: r.courses?.length ? r.courses : undefined,
        cuisines: r.cuisines?.length ? r.cuisines : undefined,
        nutri_score: r.nutriScore || undefined,
        rating: rating(r.rating),
        ingredients: r.ingredients.map((i) => i.text),
        steps: r.preparation?.steps ?? [],
        nutrition_per_serving: n
          ? Object.fromEntries(
              Object.values(n)
                .filter((x) => x != null)
                .map((x) => [x.name, `${x.value} ${x.unit}`]),
            )
          : undefined,
      });
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_add_recipe_to_shopping_list",
      title: "Albert Heijn: Add Recipe to Shopping List",
      kind: "additive",
      description:
        "Put the ingredients of an Allerhande recipe on the shopping list in one step. " +
        "Adds the product Albert Heijn suggests for each ingredient, as many as the servings need; if an equally fitting one " +
        "on bonus costs no more, that one, unless prefer_bonus=false. " +
        "Water is always skipped, and basics people usually have at home (e.g. salt, oil) are not added but returned as pantry: " +
        "mention them, and add any the user doesn't have with ah_search_products and ah_add_to_shopping_list. " +
        "Pass skip for anything else the user already has. Set dry_run=true to show the matches without adding them. " +
        "Returns the added, pantry, skipped and unmatched ingredients, and any whose search failed (worth retrying). Pass on any warnings.",
      input: {
        recipe_id: recipeIdInput,
        servings: z.number().int().optional().describe("Number of servings, as in ah_get_recipe"),
        skip: z.array(z.string()).max(MAX_ITEMS).optional().describe('Ingredients to leave out, matched by name, e.g. ["knoflook", "rijst"]'),
        prefer_bonus: z.boolean().optional().describe("Prefer an equally fitting product on bonus that costs no more (default true)"),
        dry_run: z.boolean().optional().describe("Only show the matches; don't add anything"),
      },
      output: {
        recipe: z.string(),
        url: z.string(),
        added: z.array(z.object({ ingredient: z.string(), quantity: z.number(), product: productSummary })),
        pantry: z.array(z.string()),
        skipped: z.array(z.string()),
        not_found: z.array(z.string()),
        /** Searches that failed (e.g. AH unavailable); unlike not_found, these may exist. */
        failed: z.array(z.string()),
        warnings: z.array(z.string()).optional(),
        dry_run: z.boolean(),
      },
    },
    async (c, args, signal) => {
      if (args.recipe_id <= 0) throw new Error("recipe_id is required");
      const servings = args.servings && args.servings > 0 ? args.servings : undefined;
      const warnings: string[] = [];
      const [recipe, suggestions] = await Promise.all([
        getRecipe(c, args.recipe_id, servings).catch((err: unknown) => {
          throw wrapError(`could not get recipe ${args.recipe_id}; check the id`, err);
        }),
        // Without AH's suggestions every ingredient is searched for.
        nonFatal(
          () => getRecipeProducts(c, args.recipe_id, servings),
          (err) => {
            log.warn("could not fetch AH's products for the recipe; searching instead", { err });
            warnings.push(
              "Albert Heijn's product suggestions were not available, so products were matched by name, one pack each, " +
                "and basics such as salt and oil were not kept apart: check the products and quantities",
            );
            return [];
          },
        ),
      ]);
      const suggested = new Map(suggestions.map((s) => [s.ingredientId, s]));
      // A skip entry matches an ingredient containing all its words, so "zout" skips "zout en peper" but not "ongezouten boter".
      const skips = (args.skip ?? []).map(words).filter((w) => w.length > 0);
      const isSkipped = (name: string) => {
        const have = words(name);
        return have.some((w) => TAP_WATER.has(w)) || skips.some((s) => s.every((w) => have.some((t) => sameWord(w, t))));
      };
      const isPantry = (id: number) => suggested.get(id)?.pantry ?? false;
      const wanted = recipe.ingredients.filter((i) => !isSkipped(i.name) && !isPantry(i.id));
      const preferBonus = args.prefer_bonus !== false;

      const matches: (ProductChoice | undefined)[] = new Array(wanted.length);
      const errors: (unknown | undefined)[] = new Array(wanted.length);
      await parallel(wanted.length, 3, async (i) => {
        const { id, name } = wanted[i]!;
        const suggestion = suggested.get(id);
        matches[i] = suggestion && preferredChoice(name, suggestion, preferBonus);
        if (matches[i]) return;
        // Packaging and filler words ("uit blik") only confuse AH's search.
        const query = plainWords(name).join(" ") || name;
        const products = await nonFatal(
          () => search(ctx, c, query, CANDIDATES, { sort: "RELEVANCE" }),
          (err) => {
            errors[i] = err;
            return [];
          },
        );
        const product = pickProduct(name, products, preferBonus);
        matches[i] = product && { product, quantity: 1 };
      });
      if (wanted.length > 0 && errors.filter(Boolean).length === wanted.length) {
        throw wrapError("could not search for the ingredients", errors[0]);
      }

      const added = wanted.flatMap((ing, i) => {
        const m = matches[i];
        return m ? [{ ingredient: ing.text, quantity: Math.min(m.quantity, MAX_QUANTITY), product: summarizeProduct(m.product) }] : [];
      });
      // Ingredients can share a product (butter for the pan and the sauce). Amounts that need several packs add up;
      // small ones, each rounded up to a whole pack, share one.
      const quantities = new Map<number, number>();
      for (const [id, uses] of Map.groupBy(added, (a) => a.product.id)) {
        const packs = uses.reduce((sum, a) => sum + (a.quantity > 1 ? a.quantity : 0), 0);
        const quantity = Math.min(packs || 1, MAX_QUANTITY);
        quantities.set(id, quantity);
        if (uses.length > 1) warnings.push(`${uses.length} ingredients use ${uses[0]!.product.title}: ${quantity} in total, not per ingredient`);
      }
      if (!args.dry_run && quantities.size > 0) {
        // Only the change itself waits its turn, not the searches before it.
        await listChanges(signal, () => listCall("failed to add the ingredients", () => addProductsToShoppingList(c, quantities)));
      }
      return structured({
        recipe: recipe.title,
        url: ahPageUrl(recipe.href, recipeUrl(recipe.id, "")),
        added,
        pantry: recipe.ingredients.filter((i) => !isSkipped(i.name) && isPantry(i.id)).map((i) => i.text),
        skipped: recipe.ingredients.filter((i) => isSkipped(i.name)).map((i) => i.text),
        not_found: wanted.filter((_, i) => !matches[i] && !errors[i]).map((i) => i.text),
        failed: wanted.filter((_, i) => errors[i]).map((i) => i.text),
        warnings: warnings.length ? warnings : undefined,
        dry_run: Boolean(args.dry_run),
      });
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_get_meal_plan",
      title: "Albert Heijn: Meal Plan",
      kind: "readOnly",
      description:
        "Get the user's meal plan from the Albert Heijn app's weekplanner, per day from today (about two weeks): " +
        "planned Allerhande recipes, their own recipes, products and notes. " +
        "Use the recipe_id of a planned Allerhande recipe with ah_get_recipe or ah_add_recipe_to_shopping_list, " +
        "e.g. to shop for the week's dinners; the user's own recipes (own_recipe_id) can't be opened with those tools. " +
        "incomplete=true means AH failed on some days or entries, so some may be missing or shown as type other. Planning recipes is done in the AH app.",
      input: {
        include_empty_days: z.boolean().optional().describe("Also list days with nothing planned (default false)"),
      },
      output: {
        incomplete: z.boolean().optional(),
        days: z.array(
          z.object({
            date: z.string(),
            items: z.array(
              z.object({
                type: z.enum(["recipe", "own_recipe", "product", "note", "other"]),
                title: z.string(),
                recipe_id: z.number().optional(),
                own_recipe_id: z.number().optional(),
                product_id: z.number().optional(),
                url: z.string().optional(),
              }),
            ),
          }),
        ),
      },
    },
    async (c, args) => {
      const { days: plan, incomplete } = await getMealPlan(c);
      const days = plan
        .filter((d) => args.include_empty_days || d.items.length > 0)
        .map((d) => ({
          date: d.date,
          items: d.items.map((i) => {
            switch (i.kind) {
              case "recipe":
                return { type: i.kind, title: i.title ?? UNTITLED, recipe_id: i.recipeId, url: i.slug ? recipeUrl(i.recipeId, i.slug) : undefined };
              case "own_recipe":
                return { type: i.kind, title: i.title ?? UNTITLED, own_recipe_id: i.recipeId };
              case "product":
                // Without a title there's no slug; the id alone still finds the product.
                return { type: i.kind, title: i.title ?? UNTITLED, product_id: i.productId, url: productUrl(i.productId, i.title) };
              case "note":
                return { type: i.kind, title: i.text || "(empty note)" };
              case "other":
                return { type: i.kind, title: i.title ?? "an entry this server can't show; see the AH app" };
            }
          }),
        }));
      const range = plan.length ? ` from ${plan[0]!.date} to ${plan.at(-1)!.date}` : "";
      return structured(
        { days, incomplete: incomplete || undefined },
        plan.some((d) => d.items.length)
          ? undefined
          : incomplete
            ? "Some of the meal plan could not be loaded from AH, and the rest is empty; check the AH app."
            : `The meal plan is empty${range}. Recipes are planned in the AH app.`,
      );
    },
  );
}

function rating(r: { average?: number | null; count?: number | null } | null | undefined): string | undefined {
  return r?.average && r.count ? `${r.average.toFixed(1)}/5 (${r.count})` : undefined;
}
