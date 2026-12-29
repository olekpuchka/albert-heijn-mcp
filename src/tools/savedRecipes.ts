import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  createRecipeCategory,
  deleteRecipeCategory,
  getRecipeCategories,
  getRecipePage,
  GraphQLError,
  type RecipeCategory,
  recipeUrl,
  type SavedRecipe,
  setRecipeCategories,
} from "../ahapi/index.ts";
import { addAuthedTool, confirmInput, itemText, link, structured, text, type ToolContext, wrapError } from "./common.ts";
import { recipeIdInput } from "./recipes.ts";
const categoryIds = z
  .array(z.number().int())
  .optional()
  .describe("Category ids from ah_get_saved_recipes; the default category (Mijn Favorieten) has id 0");

const categoryView = z.object({
  id: z.number(),
  name: z.string(),
  is_default: z.boolean(),
  recipes: z.array(
    z.object({
      type: z.enum(["recipe", "own_recipe"]),
      title: z.string(),
      recipe_id: z.number().optional(),
      own_recipe_id: z.number().optional(),
      url: z.string().optional(),
    }),
  ),
});

function viewCategory(cat: RecipeCategory): z.infer<typeof categoryView> {
  return {
    id: cat.id,
    name: cat.name,
    is_default: cat.isDefault,
    recipes: cat.recipes.map((r) =>
      r.type === "O"
        ? { type: "own_recipe", title: "(your own recipe; see the AH app)", own_recipe_id: r.id }
        : {
            type: "recipe",
            title: r.title ?? (r.unavailable ? "(no longer available on Allerhande)" : "(title unavailable; see ah_get_recipe)"),
            recipe_id: r.id,
            url: r.slug ? recipeUrl(r.id, r.slug) : undefined,
          },
    ),
  };
}

/** Identifies a saved recipe: Allerhande and own recipes have separate ids. */
const recipeKey = (r: Pick<SavedRecipe, "id" | "type">) => `${r.type}:${r.id}`;

/** Ids of the categories holding this Allerhande recipe. */
function categoriesOf(categories: RecipeCategory[], id: number): number[] {
  const key = recipeKey({ id, type: "A" });
  return categories.filter((cat) => cat.recipes.some((r) => recipeKey(r) === key)).map((cat) => cat.id);
}

/** "1 recipe", "2 recipes". */
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Names the categories, for messages. */
function names(categories: RecipeCategory[], ids: number[]): string {
  return ids.map((id) => `"${categories.find((cat) => cat.id === id)?.name ?? id}"`).join(", ");
}

/** The last saved-recipe change in flight; the server serves one AH account. */
let pending: Promise<unknown> = Promise.resolve();

/**
 * Runs fn after earlier changes to the saved recipes: each reads the categories and writes back a whole
 * assignment, so two at once (e.g. parallel tool calls) would undo each other.
 */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = pending.then(fn, fn);
  pending = run.catch(() => {});
  return run;
}

/** Throws unless every id is one of the member's categories. */
function checkCategoryIds(categories: RecipeCategory[], ids: number[]): void {
  const unknown = ids.filter((id) => !categories.some((cat) => cat.id === id));
  if (unknown.length) throw new Error(`unknown category id(s) ${unknown.join(", ")}; see ah_get_saved_recipes`);
}

export function registerSavedRecipeTools(server: McpServer, ctx: ToolContext): void {
  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_get_saved_recipes",
      title: "Albert Heijn: Saved Recipes",
      kind: "readOnly",
      description:
        "List the recipes the user saved in Allerhande, per category: 'Mijn Favorieten' (the default, id 0) and any " +
        "categories they made. A recipe can be in several categories. Use a recipe_id with ah_get_recipe or " +
        "ah_add_recipe_to_shopping_list; the user's own recipes (own_recipe_id) can't be opened with those tools.",
      output: { categories: z.array(categoryView) },
    },
    async (c) => {
      const categories = await getRecipeCategories(c);
      // Empty categories of their own still matter: their ids are needed to save recipes in them.
      const empty = categories.every((cat) => cat.isDefault && cat.recipes.length === 0);
      return structured({ categories: categories.map(viewCategory) }, empty ? "You have no saved recipes." : undefined);
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_save_recipe",
      title: "Albert Heijn: Save Recipe",
      kind: "additive",
      description:
        "Save an Allerhande recipe to the user's saved recipes, in 'Mijn Favorieten' or in the categories given; " +
        "it stays in any categories it is already in.",
      input: { recipe_id: recipeIdInput, category_ids: categoryIds },
    },
    (c, args) => serialized(async () => {
      if (args.recipe_id <= 0) throw new Error("recipe_id must be a positive recipe id");
      const [page, categories] = await Promise.all([
        // AH saves any id, so check that the recipe exists first. Its error is redacted, usually an unknown id.
        getRecipePage(c, args.recipe_id).catch((err: unknown) => {
          // Other failures (network, timeouts, HTTP errors) say nothing about the id.
          const unknownId = err instanceof GraphQLError || (err instanceof Error && err.message.endsWith("not found"));
          throw wrapError(`could not get recipe ${args.recipe_id}${unknownId ? "; check the id" : ""}`, err);
        }),
        getRecipeCategories(c, { titles: false }),
      ]);
      const defaultId = categories.find((cat) => cat.isDefault)?.id;
      const wanted = args.category_ids?.length ? [...new Set(args.category_ids)] : defaultId !== undefined ? [defaultId] : [];
      if (wanted.length === 0) throw new Error("no default category found; pass category_ids");
      checkCategoryIds(categories, wanted);
      const current = categoriesOf(categories, args.recipe_id);
      const added = wanted.filter((id) => !current.includes(id));
      const what = link(page.title ?? `recipe ${args.recipe_id}`, page.url);
      if (added.length === 0) return text(`${what} is already saved in ${names(categories, wanted)}.`);
      await setRecipeCategories(c, args.recipe_id, "A", [...current, ...added]);
      return text(`Saved ${what} in ${names(categories, added)}.`);
    }),
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_unsave_recipe",
      title: "Albert Heijn: Remove Saved Recipe",
      kind: "destructive",
      description:
        "Remove an Allerhande recipe from the user's saved recipes: from every category, or only from the categories given.",
      input: { recipe_id: recipeIdInput, category_ids: categoryIds.describe("Only remove it from these categories (default: all); category ids from ah_get_saved_recipes, Mijn Favorieten has id 0") },
    },
    (c, args) => serialized(async () => {
      if (args.recipe_id <= 0) throw new Error("recipe_id must be a positive recipe id");
      const only = args.category_ids;
      if (only?.length === 0) throw new Error("category_ids is empty; leave it out to remove the recipe from every category");
      const [categories, page] = await Promise.all([
        getRecipeCategories(c, { titles: false }),
        // Only for the message: an unpublished recipe can still be unsaved.
        getRecipePage(c, args.recipe_id).catch(() => undefined),
      ]);
      if (only) checkCategoryIds(categories, only);
      const current = categoriesOf(categories, args.recipe_id);
      if (current.length === 0) throw new Error(`recipe ${args.recipe_id} is not in your saved recipes`);
      const from = only ? current.filter((id) => only.includes(id)) : current;
      if (from.length === 0) throw new Error(`recipe ${args.recipe_id} is not in those categories; it is in ${names(categories, current)}`);
      const remaining = current.filter((id) => !from.includes(id));
      await setRecipeCategories(c, args.recipe_id, "A", remaining);
      const what = page ? link(page.title ?? `recipe ${args.recipe_id}`, page.url) : `recipe ${args.recipe_id}`;
      return text(
        remaining.length
          ? `Removed ${what} from ${names(categories, from)}; it is still saved in ${names(categories, remaining)}.`
          : `Removed ${what} from your saved recipes.`,
      );
    }),
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_create_recipe_category",
      title: "Albert Heijn: Create Recipe Category",
      kind: "additive",
      // Without recipes: a new category has none, and their url field would add the link hint to this tool.
      output: categoryView.omit({ recipes: true }).shape,
      description: "Create a new, empty category for saved recipes. Returns its id; save recipes in it with ah_save_recipe.",
      input: { name: itemText.describe("Name of the category, e.g. 'Kerst' or 'Doordeweeks'") },
    },
    async (c, args) => {
      const name = args.name.trim();
      if (!name) throw new Error("name is required");
      const { recipes: _, ...cat } = viewCategory(await createRecipeCategory(c, name));
      return structured(cat);
    },
  );

  addAuthedTool(
    server,
    ctx,
    {
      name: "ah_delete_recipe_category",
      title: "Albert Heijn: Delete Recipe Category",
      kind: "destructive",
      description:
        "Delete a category of saved recipes. Recipes that are in no other category are no longer saved. " +
        'Irreversible — requires confirm="yes". Mijn Favorieten can\'t be deleted. Get category_id from ah_get_saved_recipes.',
      input: { category_id: z.number().int().describe("Category id from ah_get_saved_recipes"), ...confirmInput },
    },
    (c, args) => serialized(async () => {
      if (args.confirm !== "yes") throw new Error('confirm must be "yes" to delete the category');
      const categories = await getRecipeCategories(c, { titles: false });
      // AH reports success for an unknown id, so look it up first.
      const cat = categories.find((x) => x.id === args.category_id);
      if (!cat) throw new Error(`recipe category ${args.category_id} not found`);
      if (cat.isDefault) throw new Error(`"${cat.name}" is the default category and can't be deleted`);
      const elsewhere = new Set(categories.filter((other) => other !== cat).flatMap((other) => other.recipes.map(recipeKey)));
      const lost = cat.recipes.filter((r) => !elsewhere.has(recipeKey(r))).length;
      await deleteRecipeCategory(c, cat.id);
      const unsaved = lost ? ` Recipes in no other category, so no longer saved: ${lost}.` : "";
      return text(`Deleted recipe category "${cat.name}" with ${count(cat.recipes.length, "recipe")}.${unsaved}`);
    }),
  );
}
