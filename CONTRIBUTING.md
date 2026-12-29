# foundry-mcp development

Use Node.js 24 and run `npm ci`. Run `npm run check` for Biome, TypeScript, and the tests. Run `python3 -m unittest discover -s .github/scripts` to test packaging and release recovery.

## Connection settings

The default headless account is `Claude`. Its password file defaults to `~/.config/foundry-mcp/claude-password`. The `FOUNDRY_PASSWORD` environment variable overrides the file. Set `CHROME_PATH` if Chromium is outside `/usr/bin/chromium`.

If you set `FOUNDRY_MCP_ORIGINS`, include the origin of `FOUNDRY_URL`. Use a separate account for the automatic client so its login leaves your own session open.

## Foundry integration

The suite writes to a disposable copy of the `mcp-test` world. On an isolated Linux runner, set `FOUNDRY_MAIN` to the Foundry 14 `main.mjs` path and `FOUNDRY_SEED` to an offline test data directory. It needs `Config/license.json`, `Data/systems/dnd5e`, and `Data/worlds/mcp-test`. Use a test GM named `Gamemaster` and enable the module in the seed world. Keep the seed offline while copying it.

Run `bash .github/scripts/integration.sh` with Chromium, curl, jq, Python 3, and unzip installed. The script starts Foundry on port 31099 with the packaged module and discards the copy on exit. Set `FOUNDRY_PASSWORD` if the test GM requires one.

For GitHub Actions, use an isolated ephemeral runner labeled `foundry-test` with those paths set. Restrict the runner group to the trusted integration workflow on `main`. Set the optional `FOUNDRY_TEST_PASSWORD` secret. Choose **Actions → Foundry integration → Run workflow** on `main`.

## Releases

Squash merges use the PR title for the changelog. Use `fix:` for patches and `feat:` for features. Review and merge the release PR when ready. For multiple entries, use a [commit override](https://github.com/googleapis/release-please#how-can-i-fix-release-notes) in the PR body.

The workflow checks the tagged source, builds and attests the ZIP and manifest, then publishes the draft. To resume an interrupted upload, run **Actions → release → Run workflow** on `main` with its existing tag, including the `v`. Recovery refuses published tags and conflicting assets.

Verify a download with `gh attestation verify module.zip -R echo8134/foundry-mcp`.
