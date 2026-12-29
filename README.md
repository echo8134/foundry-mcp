# foundry-mcp

A local MCP server for reading and editing Foundry VTT 14 worlds. It connects through a Gamemaster session and can change or delete world data.

1. Install the [Foundry module](https://github.com/echo8134/foundry-mcp/releases/latest/download/module.json) using its manifest URL. Enable it in the world.
2. With Node.js 24 or later, run `npm ci` in this checkout. Configure your MCP client to run `node` with the absolute path to `src/main.ts` as its argument.
3. For automatic login, install Chromium and set `FOUNDRY_URL`, `FOUNDRY_USER`, and `FOUNDRY_PASSWORD_FILE` for a dedicated GM account. Use `http://localhost:30000` locally or HTTPS remotely.

To use an existing GM tab instead, set `FOUNDRY_MCP_AUTOCLIENT=0`. Run `npm run -s token` yourself and paste the result into **Configure Settings → Bridge token** in that browser. Keep the token private.

[Configuration and development](CONTRIBUTING.md) · [Releases](https://github.com/echo8134/foundry-mcp/releases) · [MIT](LICENSE)
