# Albert Heijn's API

Notes on the API of the AH app, which this server uses. It is undocumented and changes without notice. Code comments explain the details where they matter; this page has what you need to know before you start, and what turned out not to work.

## Basics

- The host is `https://api.ah.nl`: REST under `/mobile-services`, and GraphQL at `/graphql`. `src/ahapi/client.ts` sends the headers of the iOS app. If AH starts refusing requests, first update the app version there to the one in the App Store.
- GraphQL introspection is off and errors don't suggest names, so fields have to be guessed or found in the requests of ah.nl. `npm run ah-api` sends a single request.
- GraphQL can answer with data and errors together: `graphqlPartial` gives both, `graphql` throws.
- Fields are often missing or `null` where you wouldn't expect it.
- Web pages on ah.nl block automated requests with a 403. That says nothing about whether a link works.

## Products

- Search filters are "properties" such as `np_biologisch`. AH renames or empties them now and then: a filter then returns nothing, without an error.
- `productSearch` with `previouslyBought: true` is "Eerder gekocht". Several properties must all match. It can't sort, and gives the Nutri-Score only as an icon (`NUTRISCORE_B`). Without a query the most bought products come first.
- A product can be on bonus while its price doesn't show it, e.g. "2 voor 3.50".

## Shopping list and orders

- The shopping list (`/mobile-services/shoppinglist/v2/items`) has no item ids. A `PATCH` matches products by `productId` and notes by `description`; quantity 0 removes, `strikeThrough` ticks off.
- Choosing a delivery slot moves the list into an order. From then on the list answers "Server in order mode", and only the order tools work.
- There is no known way to book a delivery slot.

## Recipes

- `recipeProductSuggestionsV2` gives AH's product and number of packs per ingredient. Basics such as salt and oil are `optional` without a product.
- Its alternatives ("Meest voordelig") can be something else entirely, such as sprouts for garlic. `preferredChoice` in `src/tools/matching.ts` guards against that.
- The meal planner can be read, but not filled: `recipeUpdateWeekPlannerItems` accepts notes and answers `FAILED` for recipes and products (last tried December 2026). So there is no tool for it.

## Looking for changes

Now and then, or when something breaks:

1. Compare the version in `src/ahapi/client.ts` with the AH app in the App Store.
2. Run `npm run check:live -- --write`. It tries every filter and reports the ones that return nothing.
3. See what is new in the app's release notes and on ah.nl, and try it with `npm run ah-api`.
4. Retry what is listed here as impossible, on a test day or with a temporary item, and update this page.
