# Plan: make the Bruno extension available to Copilot and to Bruno MCP

Status: workstreams A to D are implemented on this branch (see `docs/copilot-tools.md`
for what was built and how it was verified); E was checked by hand, F's tests are not
written. A prototype of four language model tools was built and verified in Copilot Chat
agent mode in November 2026; its worktree was recycled before anything was committed, so
only its findings survive, folded into section 1.

Decided: `engines.vscode` stays at `^1.101.0`, with a runtime guard around every
newer API, so older VS Code keeps the extension and loses only the AI features.

## 1. Where things stand

### Bruno MCP (`@usebruno/mcp` 0.1.0, published 2026-11-23, repo `usebruno/bruno-mcp`)

- Stdio server started with `npx -y @usebruno/mcp`, needs Node 20.12+. Runs requests
  through `@usebruno/cli` 4.0.0 (`bru run`), so it has the CLI's runtime, auth and
  masking, not the extension's.
- 17 tools: `list_collections`, `list_requests`, `get_request`, `execute_request`,
  `run_collection`, `list_environments`, `get_environment`, `list_folders`,
  `get_collection_stats`, `set_environment_variable`, `remove_environment_variable`,
  `create_collection`, `write_request`, `delete_request`, `move_request`,
  `add_test_script`, `remove_script`. Collections are addressed by absolute path,
  requests by path relative to the collection.
- Collection discovery, first non-empty source wins: `--collection` / `--workspace`
  flags, a walk-up from the server's working directory, then the Bruno desktop app's
  `preferences.json` (`lastOpenedCollections`, `lastOpenedWorkspaces`). It never sees
  what the VS Code extension has open.
- VS Code install today: a `vscode:mcp/install` deep link in the README, or
  `npx @usebruno/mcp setup --client vscode`, which writes `~/.copilot/mcp-config.json`.
  Both are manual steps the user has to find.
- Masking: known credential request headers are masked, secret variables scrubbed,
  response headers and bodies returned in full, bodies never truncated.

### The extension

State the MCP cannot reach, all kept in the extension's `globalState`:

| State | Store | Why it matters to an agent |
|---|---|---|
| Collections open in the sidebar (outside the workspace) | `store/opened-collections.ts` | These are the paths the MCP needs as `collectionPath` |
| Active environment per collection | `store/ui-state-snapshot.ts` | The MCP has to be told an environment name every call |
| Secret environment values (encrypted) | `store/env-secrets.ts` | `bru run` cannot resolve them, so `execute_request` sends requests with empty secrets |
| OAuth2 tokens | `store/oauth2.ts` | Same, a token obtained in the editor is invisible to the CLI |
| Cookie jar | `store/cookies.ts` | Same |
| Global environments | `store/global-environments.ts` | Same |
| Runtime variables set by scripts | `store/runtime-variables.ts` | Same |
| What is open in the editor | VS Code API | "Send this request" needs the editor's current file |

What the November prototype proved (four tools: list collections, send request, run
collection, create request from curl, registered with `vscode.lm.registerTool` and
declared under `contributes.languageModelTools`):

- Copilot discovers the tools without help, calls them unprompted, honours
  `#toolName` references, shows `confirmationMessages` with "Allow in this Session",
  and tools without confirmation run silently.
- The editor runtime can be driven without a webview: build the Redux-shaped
  collection by capturing the collection watcher's loader events, then call the IPC
  handlers `send-http-request` and `renderer:run-collection-folder` directly, and
  read progress by wrapping the two IPC senders. Cancellation tokens map onto
  `cancel-http-request` and the runner's cancel token.
- `onLanguageModelTool:` activation events are needed so a tool call activates the
  extension when no collection is in the workspace.
- A listing of a 225-request collection as JSON came out at 64 KB; Copilot wrote it
  to a file and paged through it for 47 s. One line per request with a collection
  filter and a 400-request cap brought the same prompt to 18 s. Listings must stay
  compact.
- "Active environment" is whatever was last picked in a Bruno editor; a collection
  never opened in one has none, and the tool has to say so in its output.
- Verification worked headlessly: a throwaway probe extension calling
  `vscode.lm.invokeTool`, and Copilot agent mode driven over CDP in a copied
  signed-in profile (recipe in memory).

### VS Code's own guidance (extension-guides/ai, as of Nov 2026)

- MCP tool: when the tool does not need VS Code APIs and must work across clients.
- Language model tool: when a capability depends on editor APIs or live editor state.
- Chat participants are deprecated. Agent plugins are the recommended cross-client
  packaging, out of scope here.
- Contribution points and the release that added them:
  `languageModelTools` 1.95, `mcpServerDefinitionProviders` and
  `lm.registerMcpServerDefinitionProvider` 1.101 (`when` clause 1.105),
  `chatInstructions` and `chatPromptFiles` 1.105, `chatSkills` 1.109.

## 2. Principles

1. The MCP is the agent-facing surface for collection content. The extension does not
   reimplement its tools, and sends users of other clients to it.
2. The extension contributes only what the MCP cannot know: which collections are
   open and with which environment, the editor's secrets, OAuth tokens and cookies at
   send time, and UI actions (open, reveal, show).
3. Zero configuration: installing the extension is enough for Copilot to have the
   Bruno MCP server and to know how to use it with the editor.
4. The two surfaces must describe each other, so the model picks the right one and
   passes the same collection paths between them.

## 3. Workstreams

### A. Register the Bruno MCP server from the extension

This is the single biggest step: every Copilot user gets all 17 MCP tools with no
setup, and the server sees exactly the collections the sidebar shows.

- `package.json`: `contributes.mcpServerDefinitionProviders: [{ "id": "bruno.mcp", "label": "Bruno" }]`.
- `src/extension/mcp/server-definition-provider.ts`: `vscode.lm.registerMcpServerDefinitionProvider('bruno.mcp', provider)` from `extension.ts`.
  `provideMcpServerDefinitions` returns one `McpStdioServerDefinition`:
  - `command` / `args`: `npx -y @usebruno/mcp@<pinned version>`. Pin the version the
    extension was tested with, bump it with extension releases.
  - `--collection <path>` for every collection the sidebar knows: workspace folders
    that hold `bruno.json` / `opencollection.yml` (the scan
    `NativeSidebarViewProvider.listCollections` already does) plus
    `OpenedCollections`. Once any `--collection` is passed the server limits itself
    to that list, so the list must be complete. `--workspace` for a Bruno
    `workspace.yml` if the user opened one.
  - `cwd`: first workspace folder, so the walk-up still works when nothing is open yet.
  - `version`: hash of the args, so VS Code drops its cached tool list when the set
    of collections changes.
  - `onDidChangeMcpServerDefinitions` wired to `OpenedCollections.onDidChange` and
    `workspace.onDidChangeWorkspaceFolders`, debounced. Changing the definition
    makes VS Code restart the server, so the debounce matters.
  - Only `file:` collections. On Remote-SSH the extension host and the server both
    run on the remote, which is right. On web hosts there is no process, so do not
    register (`when` clause or a runtime check).
- Settings (`contributes.configuration`, new to this extension):
  `bruno.mcp.enabled` (default true), `bruno.mcp.command` and `bruno.mcp.args`
  (override, for example a local `node /abs/dist/index.js` build),
  `bruno.mcp.inheritEnv` (maps to `--inherit-env`, default false),
  `bruno.mcp.autoDiscovery` (maps to `--no-auto-discovery`, default off so the
  server does not also pull in the desktop app's collections).
- Node and npx: the extension host has Node but not `npx`, and `npx` needs Node 20.12
  on PATH. Resolve `npx` on PATH at activation; when it is missing, skip the
  registration and show one notification linking to the docs. Phase 2 option: bundle
  `@usebruno/mcp` in the VSIX and run it with `process.execPath` and
  `ELECTRON_RUN_AS_NODE=1`. That removes the Node dependency and works offline at
  the cost of VSIX size (it pulls `@usebruno/cli` 4.0.0) and version coupling.
  Decide after measuring the VSIX growth.
- Duplicate servers: a user who already ran `npx @usebruno/mcp setup --client vscode`
  or the deep link will see two `bruno` servers. The extension cannot read the user's
  `mcp.json`, so document it and point at `bruno.mcp.enabled`. Users of forks without
  the provider API (Cursor does not implement it) keep using the README deep link.
- Guards: `typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function'`
  before registering; same pattern for `registerTool`. Unknown contribution points
  (`chatSkills` on 1.101) are ignored by VS Code; confirm there is no activation
  warning on the oldest supported build.

### B. Keep extension tools to editor-only capabilities

Keep the tool count small, with each one explaining in `modelDescription` when to
use it instead of the MCP tool it resembles.

| Prototype tool | Decision | Reason |
|---|---|---|
| list collections | Build `bruno_getContext` instead | `list_collections` / `list_requests` cover listing once A passes the open collections. The gap is editor state: open collections with absolute paths (exactly what the MCP wants as `collectionPath`), active environment per collection, the active global environment, and the request file open in the editor. Small, deterministic, no confirmation. |
| send request | Build, as "send as the editor would" | Uses the editor runtime with the active environment, decrypted secrets, OAuth2 tokens, cookie jar, global and runtime variables. `execute_request` cannot do any of that. The description must say so, and say that `execute_request` is the choice when the editor's secrets are not needed. |
| run collection | Do not build | `run_collection` covers it with iterations, data files, parallel and bail. Revisit only if "run in the Bruno runner tab so the user sees results" is wanted. |
| create request from curl | Do not build, propose `import_curl` upstream in bruno-mcp | `write_request` creates requests; the only gap is curl parsing, which belongs in the MCP so every client gets it. The sidebar's curl import in `sidebar-commands.ts` can be exported for an extension tool only if upstream declines. |

New, all editor-side:

- `bruno_openRequest(collection, path)`: open in the Bruno editor and reveal in the
  sidebar. Lets the agent finish "I created it, here it is".
- `bruno_openCollection(path)`: add a folder to the sidebar, which also makes it
  visible to the MCP through A. Confirmation required, it changes persisted state.
- `bruno_selectEnvironment(collection, environment)`: optional, sets the active
  environment so later `bruno_sendRequest` calls and the UI agree.

Parity and safety for `bruno_sendRequest`:

- Mask the same credential request headers the CLI masks, and scrub values the
  extension knows are secrets (the decrypted secret variables are at hand), so the
  two surfaces leak the same amount or less.
- Cut bodies at about 20 KB, since Copilot also caps tool results.
- `confirmationMessages` on send; `bruno_getContext` and `bruno_openRequest` run
  without confirmation.
- `onLanguageModelTool:` activation events for every tool.

### C. Teach Copilot about Bruno files

- `contributes.chatSkills` (1.109+): ship `skills/bruno/SKILL.md` in the VSIX. Content:
  collection layout (`bruno.json` / `opencollection.yml`, `folder.bru`,
  `environments/`, `.env`, `workspace.yml`), the `.bru` and YAML request formats with a
  pointer to the spec, the scripting API (`bru.*`, `req.*`, `res.*`, `test()`,
  `expect`), assertion syntax, and the tool map: `bruno_getContext` for paths and the
  active environment, MCP tools for reading and writing, `bruno_sendRequest` when the
  editor's secrets are needed, `execute_request` otherwise. Loaded on demand, so it
  costs nothing when the user is not working on an API.
- `contributes.chatInstructions` (1.105+): one short file with
  `applyTo: "**/*.bru, **/environments/*.yml"` saying the file is a Bruno request and
  naming the skill. Optional, skip if the skill alone proves enough.
- On 1.101 to 1.108 these contribution points are ignored, which is the expected
  degradation.

### D. Onboarding and discoverability

- README section "Use with GitHub Copilot and AI agents": the MCP server is
  registered automatically, the extension tools and when to reference them, the
  settings, and the `npx @usebruno/mcp setup` path for Claude Code, Cursor, Codex and
  Claude Desktop.
- Command `Bruno: Set up Bruno MCP for other AI clients`, runs
  `npx @usebruno/mcp setup` in a terminal. One command, no custom UI.
- Command `Bruno: Show MCP server` that runs VS Code's `MCP: List Servers`, so the
  user can find the server's output when something fails.
- A `contributes.walkthroughs` step only if the extension gains a walkthrough for
  other reasons.

### E. Interactions to verify

- MCP writes land on disk, the collection watcher picks them up, the sidebar refreshes.
  YAML requests are re-serialised by the MCP (comments lost, defaults filled), same as
  saving in the app, so no extra handling.
- The MCP spawns `bru run` per call, the extension runtime is in-process, so both can
  run at the same time without sharing state. Document that a secret set through the
  editor is not seen by `execute_request`.
- An MCP `set_environment_variable` with `secret: true` writes the name only. The
  extension's secret store stays the place for the value, which is what
  `bruno_sendRequest` reads.

### F. Testing, targeted only

- Vitest: the definition builder (args from opened collections, workspace folders and
  settings), the header and secret masking, the `bruno_getContext` output shape.
- One Playwright spec that launches with `chat.disableAIFeatures` off and checks that
  `MCP: List Servers` shows "Bruno" with the expected command. The e2e fixture sets
  `github.copilot.enable: false` and `chat.disableAIFeatures: true`, so this spec
  overrides `vscodeSettings`. Whether the MCP server list needs a Copilot sign-in is
  unknown, check by hand first.
- Manual: the CDP-driven dev host with a copied signed-in profile for one Copilot
  agent-mode pass: list through the MCP, send through the extension, create through
  the MCP, open through the extension.

## 4. Order of work

1. A, with the settings, guards and README section.
2. B: `bruno_getContext`, `bruno_sendRequest` with masking, `bruno_openRequest`, each
   declared in `package.json` with `toolReferenceName`, `modelDescription`,
   `userDescription`, `inputSchema`, `canBeReferencedInPrompt`.
3. C: the skill file.
4. D: the two commands.
5. Upstream to bruno-mcp: `import_curl`; a way to add collections to a running server
   without a restart (a file the extension writes and the server watches, or a
   tool); confirm the masking list so both surfaces match.

## 5. Decisions still open

- `npx` with a pinned version (built) versus bundling the MCP in the VSIX.
- Whether `bruno_sendRequest` should also show the response in the Bruno editor. Today the
  tool keeps its runtime events away from the editor, because the webview only takes a
  response from its own send call and would otherwise stay in the loading state. Showing it
  needs the webview to accept a `response-received` event.
- The curl tool is built as `bruno_openTransientRequest`: it opens an unsaved request from a
  curl command rather than writing a file, so it does not overlap with a future `import_curl`.
- The tests in F: a Vitest spec for the definition builder and masking, one Playwright spec
  for the server listing.
