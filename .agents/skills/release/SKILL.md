---
name: release
description: Release a new version of albert-heijn-mcp, from code review and checks to the tag, release notes and npm. Use when the maintainer asks to release, publish or ship a version.
---

# Release

Releases the changes since the last tag, committed or not. Nothing leaves this computer before the maintainer says yes in step 5.

## 1. See what changed

- `git status`, `git fetch --tags` and the full diff since the last tag (`git describe --tags --abbrev=0`), including untracked files. Stop and ask if something in there doesn't look meant for this release.
- Pick the version: new tools or options are a minor version, only fixes a patch. Something that breaks existing setups is a major version: ask first.

## 2. Review the code

- Review that diff for bugs, with your code review command if you have one (e.g. `/code-review`). Look closely at what is written to the account and at login and tokens.
- A finding can be wrong: confirm it in the code first. Fix real bugs without asking, each with a test where that is possible, then read your fixes again: they are new code too. Leave refactoring and style for another time: a release is not the moment to change working code.

## 3. Update the packages, set the version and review the docs

- Update everything as "Conventions" in `AGENTS.md` says, workflows included. Leave out a new major version that needs code changes, and mention it in step 5.
- `npm version X.Y.Z --no-git-tag-version`, and the same version in `manifest.json` and in both places in `server.json`.
- Read the docs next to the diff, and fix what is missing, wrong or outdated. A test only checks that the README lists every tool, not that the text is right.
  - `README.md`: the tools table with new options, the example questions, limitations that no longer apply, settings and flags, the development section.
  - `listing/app.json`, and the same texts in `manifest.json`: what the app can do.
  - `AGENTS.md` and `docs/ah-api.md`: commands, file locations, and what we learned about AH's API.
- Check that commands, file paths and links in the docs still work. Keep the docs short: update a sentence rather than add one.

## 4. Run the checks

Run these after the last change to the code, side by side where possible. All must pass; if one can't run, say so in step 5.

- `npm run lint`, `npm test`, `npm run build`, `npm audit`
- `npm run check:live -- --write`

## 5. Ask

Write the release notes to a temporary file. Follow the previous release (`gh release view --json body --jq .body`): a `##` section per change users notice, with tool names in backticks; "Security fixes" if a dependency update fixes a vulnerability; then the fixed "Update" section and the changelog link.

Show the maintainer:

- the version and the commit subject: one conventional-commit line that describes the change, not "release"
- which packages you updated, and which you left and why
- what the code and docs reviews found and what you fixed
- the results of the checks
- the release notes

Then ask for a yes to commit, push, tag and publish the notes. That yes covers step 6, for this release only.

## 6. Publish

1. Commit everything as one commit on `main`, without a body or AI attribution, and push. If the maintainer agreed to more than one commit, the tag goes on the last.
2. Wait for CI on that commit: `gh run list --commit <sha>` gives the run id, `gh run watch <id> --exit-status` waits for it. If it fails, stop and report.
3. `git tag vX.Y.Z && git push origin vX.Y.Z`
4. The release workflow creates the GitHub release without notes. As soon as it exists, add them: `gh release edit vX.Y.Z --notes-file <file>`. A release is not finished without its notes.
5. Tell the maintainer to approve the package on npmjs.com. The workflow waits about half an hour for that and then updates the MCP Registry; if it gave up, re-run the failed job: `gh run rerun <id> --failed`.

## 7. Confirm

Once approved, check that `npm view albert-heijn-mcp version` gives the new version, the workflow succeeded, and the GitHub release has its notes, the `.tgz` and the `.mcpb`. Report anything that is missing.
