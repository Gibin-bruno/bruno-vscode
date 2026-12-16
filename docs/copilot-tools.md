# Copilot and Bruno MCP integration: what is built and how it was checked

Implements `docs/copilot-and-mcp-plan.md` on top of `main` at 44f86f2 (2026-12-15).

## What the extension does now

- **Registers the Bruno MCP server** (`src/extension/mcp/server-definition-provider.ts`,
  `contributes.mcpServerDefinitionProviders`). One stdio definition, `npx -y @usebruno/mcp@0.1.0`
  by default, with `--collection <path>` for every collection the sidebar shows
  (workspace scan plus opened folders), `--no-auto-discovery` unless `bruno.mcp.autoDiscovery`
  is on, `--inherit-env` when `bruno.mcp.inheritEnv` is on, and the first workspace folder as
  cwd. The definition's `version` is a hash of the arguments, and the provider fires its change
  event (debounced 500 ms) when the opened collections, workspace folders or `bruno.mcp.*`
  settings change, so VS Code restarts the server with the new list. Settings:
  `bruno.mcp.enabled`, `bruno.mcp.command`, `bruno.mcp.args`, `bruno.mcp.inheritEnv`,
  `bruno.mcp.autoDiscovery`.
- **Five language model tools** (`src/extension/tools/`): `bruno_getContext` (open collections
  with absolute paths, environments, the environment selected in the editor, the active global
  environment, the request open in the editor), `bruno_sendRequest` (the editor's runtime with
  the selected or named environment, decrypted secrets, OAuth2 tokens, cookies, global and
  runtime variables; scripts, tests and assertions run; secret values scrubbed from the output;
  bodies cut at 20 KB; confirmation before sending; cancellation honoured),
  `bruno_openRequest` (Bruno editor plus sidebar reveal), `bruno_openCollection` (adds a
  folder to the sidebar, which also hands it to the MCP server; confirmation) and
  `bruno_openTransientRequest` (a new unsaved request in the Scratch collection, empty or filled
  from a curl command through the sidebar's own curl parser, exactly as New Request does).
  `shared.ts` loads a collection through the watcher's own loaders by capturing the events a
  webview would get, and watches the runtime's IPC events by wrapping the two senders once.
- **A skill** at `skills/bruno/SKILL.md` (`contributes.chatSkills`, VS Code 1.109+, ignored by
  older builds) describing collection layout, request files, scripts, tests, assertions and
  which tool to use when.
- **Two commands**: `Bruno: Set up Bruno MCP for other AI clients` (runs the package's
  `setup` in a terminal) and `Bruno: Show Bruno MCP server` (VS Code's `MCP: List Servers`).
- `engines.vscode` is `^1.101.0`, the release that finalised the MCP provider API.
  `.vscodeignore` ships `skills/`.

## Verification (VS Code 1.148, bundled Copilot Chat, 2026-12-15)

Headless, through a throwaway probe extension calling `vscode.lm.invokeTool` in an empty
workspace, with Playwright answering the modal confirmations:

- Tools registered: all four listed in `vscode.lm.tools`.
- `bruno_getContext` with nothing open says so and points at `bruno_openCollection`;
  `bruno_openCollection` adds the sample collection (second call reports it is already there,
  `/tmp` is refused); `bruno_getContext` then lists it with its environments.
- `bruno_sendRequest`: no environment selected gives the hint and `Invalid URL`; `Local` gives
  200 `pong` with 1 assertion and 1 test passed; a failing request reports
  `res.status: eq 500 (expected 200 to equal 500)` and `never: expected 200 to equal 404`;
  collection and environment names match case-insensitively and the `.bru` extension may be
  left out; a broken environment gives `ECONNREFUSED`; unknown environment, request,
  collection and a `../` path each come back as a text error naming the alternatives;
  cancelling the token after 1.5 s on an 8 s request rejects with `Canceled`.
- `bruno_openRequest` opens the file in the Bruno editor, and `bruno_getContext` then reports
  it as the request open in the editor.
- `MCP: List Servers` shows `Bruno`, starting it spawns `npx` and the output reads
  `Discovered 17 tools`. With nothing else activating the extension, the first open of the list
  activates it through VS Code's lazy collection (VS Code generates the
  `onMcpCollection:bruno.mcp` activation event from the contribution), and the server shows on
  the next open.

Copilot Chat agent mode (Copilot Fusion) in a dev host using a copy of the signed-in profile,
with the sample collection as the workspace folder:

| Prompt | What happened |
|---|---|
| Which Bruno collections are open, with environments? | Called `bruno_getContext` unprompted; listed every open collection, environments and active ones. 16 s. |
| `#bruno_sendRequest` Ping with Local | Confirmation "Send Bruno request" shown, allowed; answered "200 OK, body pong, 1 test 0 failures, assertion passed". 16 s. |
| List the requests with methods and URLs | Used the MCP server's `list_collections` and `list_requests` (the server was started by Copilot automatically); table of the five requests. 5 to 14 s. |
| Create "Raw Body Probe" in `echo` (POST text to `{{host}}/raw-body`), open it | MCP `write_request` wrote `echo/Raw Body Probe.bru` (confirmed), the watcher put it in the sidebar, `bruno_openRequest` opened it in the Bruno editor. 8 s. |
| Create, open, then send with Local and report the body | `write_request`, `bruno_openRequest`, `bruno_sendRequest` (two confirmations); answered 200 with `{"ok": true}`. 11 s. |
| Open a new request from a multi-line curl command without saving it | `bruno_openTransientRequest` opened "Untitled 1" in the Scratch panel as POST to the URL with the text body. 17 s. |
| Open a new empty GraphQL request | `bruno_openTransientRequest` with `type: graphql` opened "Untitled 2" with the GraphQL pane. 5 s. |

A defect found and fixed during the last prompt: a Bruno editor showing the request switched to
its loading state when the tool sent it and never left it, because the webview takes the
response from its own send call and only reacts to the queued and sent events. The tool now
keeps the per-request runtime events (`main:run-request-event`, `main:assertion-results`,
`main:test-results` for its item) away from the webviews. Showing the agent's response in the
editor would need the webview to accept a `response-received` event; it is left as the open
decision in the plan.

`npm run typecheck` and `npm run build` pass. No unit or e2e tests were added.

## Limits and notes

- The MCP server needs `npx` (Node 20.12+) on the PATH VS Code sees; when it is missing VS
  Code shows the spawn error in the server's output. Bundling the server in the VSIX is the
  phase-2 option in the plan.
- A user who already added `bruno` through `npx @usebruno/mcp setup` or the deep link gets
  two servers; `bruno.mcp.enabled: false` turns ours off.
- Every change to the sidebar's collection list restarts the MCP server (VS Code's behaviour
  for a changed definition); the 500 ms debounce folds bursts.
- `bruno_sendRequest` returns response headers and bodies unmasked apart from values of
  variables marked secret (4 characters or longer) in the chosen environment and the active
  global environment. Request headers are not returned.
- "Active environment" is whatever was last picked in a Bruno editor for that collection; a
  collection never opened in one has none, and the tool says so and asks for `environment`.
- Only `file:` collections reach the tools and the MCP server. gRPC and WebSocket requests
  cannot be sent by the tool.
- Not exercised: YAML (`opencollection.yml`) collections, OAuth2 and cookie flows, Remote-SSH,
  Windows, VS Code builds older than 1.148.

## How to try it

1. `npm install && npm run build`, then launch the extension (F5) with a collection folder
   open, or open one from the Bruno sidebar.
2. Run `MCP: List Servers`: `Bruno` is listed; start it, or just send a chat message in agent
   mode and Copilot starts it.
3. In Copilot Chat agent mode ask "Which Bruno collections are open?", then
   "Send Ping with the Local environment using #bruno_sendRequest".
