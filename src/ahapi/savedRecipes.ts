// Saved recipes ("Mijn favorieten" in Allerhande): recipes the member collected, in named categories.

import { log } from "../log.ts";
import { type AhClient, checkMutation, type MutationResult } from "./client.ts";
import { decodeEntities } from "./recipes.ts";

/** A = Allerhande recipe, O = the member's own recipe. */
export type SavedRecipeType = "A" | "O";

export interface SavedRecipe {
  id: number;
  type: SavedRecipeType;
  /** Absent for own recipes, for Allerhande recipes AH no longer serves, and when titles weren't fetched or AH failed to send them. */
  title?: string;
  slug?: string;
  /** An Allerhande recipe AH no longer serves; false when its title is merely unknown or not fetched. */
  unavailable: boolean;
}

export interface RecipeCategory {
  id: number;
  name: string;
  /** "Mijn Favorieten": can't be renamed or deleted. */
  isDefault: boolean;
  recipes: SavedRecipe[];
}

/** Recipes fetched per category for their titles; AH accepts this size. */
const TITLES_PER_CATEGORY = 1000;

/**
 * The member's recipe categories and the recipes saved in each; a recipe can be in several.
 * Without titles, AH needn't look up every saved recipe: enough to change the collection.
 */
export async function getRecipeCategories(c: AhClient, { titles = true } = {}): Promise<RecipeCategory[]> {
  // list holds every saved recipe; recipes resolves only the Allerhande ones still published, with titles.
  const query = `query RecipeCategories($size: Int, $titles: Boolean!) {
  recipeCollectionCategories {
    id name isDefault
    list { id type }
    recipes(size: $size) @include(if: $titles) { id title slug }
  }
}`;
  // A recipe AH fails to resolve comes back null with an error; the saved list and other titles still count.
  const { data, errors } = await c.graphqlPartial<{
    recipeCollectionCategories:
      | {
          id: number;
          name: string;
          isDefault?: boolean | null;
          list?: ({ id: number; type: SavedRecipeType } | null)[] | null;
          recipes?: ({ id: number; title?: string | null; slug?: string | null } | null)[] | null;
        }[]
      | null;
  }>(query, { size: TITLES_PER_CATEGORY, titles });
  const cats = data?.recipeCollectionCategories;
  // A category without its list, or with a saved recipe AH failed to send, would hide recipes from it.
  const incomplete = (cat: NonNullable<typeof cats>[number] | null | undefined) => !cat?.list || cat.list.some((r) => r == null);
  // Without titles nothing is expected to fail, so any error makes the saved lists suspect: writes rely on them.
  if (errors && (!titles || !cats || cats.some(incomplete))) {
    // A title AH fails to resolve can take its whole category with it; the saved list alone may still come back.
    if (titles) {
      log.warn("saved recipe titles could not be fetched", { err: errors });
      return getRecipeCategories(c, { titles: false });
    }
    throw errors;
  }
  // No categories at all is a failed fetch: every member has Mijn Favorieten. An empty category comes
  // with an empty list, so a missing one is too; writes would drop the recipe from that category.
  if (!cats?.length || cats.some(incomplete)) throw new Error("AH returned incomplete recipe categories");
  if (errors) log.warn("some saved recipe titles could not be fetched", { err: errors });
  return cats.map((cat) => {
    const resolved = (cat.recipes ?? []).filter((r) => r != null);
    const byId = new Map(resolved.map((r) => [r.id, r]));
    // Only a complete title list shows a recipe is gone; a failed or capped one says nothing about the rest.
    const complete = cat.recipes != null && resolved.length === cat.recipes.length && resolved.length < TITLES_PER_CATEGORY;
    return {
      id: cat.id,
      name: cat.name,
      isDefault: Boolean(cat.isDefault),
      recipes: (cat.list ?? [])
        .filter((r) => r != null)
        .map((r) => {
          const t = r.type === "A" ? byId.get(r.id) : undefined;
          return {
            id: r.id,
            type: r.type,
            title: t?.title ? decodeEntities(t.title) : undefined,
            slug: t?.slug ?? undefined,
            unavailable: r.type === "A" && !t && complete,
          };
        }),
    };
  });
}

/**
 * Puts a recipe in exactly these categories, taking it out of any others; none unsaves it.
 * AH doesn't check the recipe id, and refuses an unknown category.
 */
export async function setRecipeCategories(c: AhClient, recipeId: number, type: SavedRecipeType, categoryIds: number[]): Promise<void> {
  // AH refuses an empty list.
  if (categoryIds.length === 0) return unsaveRecipe(c, recipeId, type);
  const mutation = `mutation AssignRecipe($recipeId: Int!, $type: CollectionCategoryRecipeType!, $categoryIds: [Int!]!) {
  recipeCollectionAssignRecipeToCategories(recipeId: $recipeId, collectedRecipeType: $type, categoryIds: $categoryIds) { status errorMessage }
}`;
  const data = await c.graphql<{ recipeCollectionAssignRecipeToCategories: MutationResult }>(mutation, { recipeId, type, categoryIds });
  checkMutation(data.recipeCollectionAssignRecipeToCategories);
}

/** Takes a recipe out of every category. */
export async function unsaveRecipe(c: AhClient, recipeId: number, type: SavedRecipeType): Promise<void> {
  const mutation = `mutation UnsaveRecipe($recipeId: Int!, $type: CollectionCategoryRecipeType!) {
  recipeCollectionRemoveRecipeFromCategoriesV3(recipeId: $recipeId, collectedRecipeType: $type) { status errorMessage }
}`;
  const data = await c.graphql<{ recipeCollectionRemoveRecipeFromCategoriesV3: MutationResult }>(mutation, { recipeId, type });
  checkMutation(data.recipeCollectionRemoveRecipeFromCategoriesV3);
}

/** Creates an empty category; AH allows duplicate names. */
export async function createRecipeCategory(c: AhClient, name: string): Promise<RecipeCategory> {
  const mutation = `mutation CreateRecipeCategory($name: String!) {
  recipeCollectionCreateCategoryV2(name: $name) { status errorMessage result { id name isDefault } }
}`;
  const data = await c.graphql<{
    recipeCollectionCreateCategoryV2: MutationResult & { result?: { id: number; name: string; isDefault?: boolean | null } | null };
  }>(mutation, { name });
  checkMutation(data.recipeCollectionCreateCategoryV2);
  const r = data.recipeCollectionCreateCategoryV2.result;
  if (!r) throw new Error("AH created the category but returned no category");
  return { id: r.id, name: r.name, isDefault: Boolean(r.isDefault), recipes: [] };
}

/** Deletes a category; recipes saved only in it are no longer saved. AH reports success for an unknown id too. */
export async function deleteRecipeCategory(c: AhClient, id: number): Promise<void> {
  const mutation = `mutation DeleteRecipeCategory($id: Int!) {
  recipeCollectionDeleteCategoryV2(id: $id) { status errorMessage }
}`;
  const data = await c.graphql<{ recipeCollectionDeleteCategoryV2: MutationResult }>(mutation, { id });
  checkMutation(data.recipeCollectionDeleteCategoryV2);
}
