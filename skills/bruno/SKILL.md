---
name: bruno
description: Work with Bruno API collections in VS Code: the collection layout, .bru and YAML request files, environments, scripts, tests and assertions, and which tool to use (Bruno MCP tools for reading and writing collection files, the Bruno extension tools for the editor's open collections, active environment, secrets and UI). Use when the user mentions Bruno, a folder with bruno.json or opencollection.yml, .bru files, or wants to send, test or create an API request.
---

# Bruno collections

A Bruno collection is a folder with `bruno.json` (`.bru` format) or `opencollection.yml` (YAML format). Requests are one file each, folders are folders, and everything is plain text meant for Git.

```
my-api/
  bruno.json            # or opencollection.yml: name, type, ignore, scripts settings
  collection.bru        # collection-level headers, auth, vars, scripts, docs
  environments/
    Local.bru           # vars (name: value) and vars:secret (names only; values stay out of Git)
  .env                  # process.env values, read at run time, never committed
  users/
    folder.bru          # folder-level headers, auth, vars, scripts
    Get User.bru        # one request; the file name is the request name
```

Request files hold `meta` (name, type, seq), the method block (`get`, `post`, ...) with `url`, `body` and `auth`, then optional `headers`, `params:query`, `params:path`, `body:json` and friends, `auth:bearer` and friends, `vars:pre-request`, `vars:post-response`, `assert`, `script:pre-request`, `script:post-response`, `tests`, `docs`, `settings`. Variables are written `{{name}}` and resolve from, lowest to highest: collection, folder, environment, runtime (set by scripts), `{{process.env.X}}` from `.env` and the shell.

## Scripts, tests, assertions

Scripts and tests are JavaScript. `req` is the request (`req.setHeader`, `req.getBody`, `req.setBody`), `res` the response (`res.status`, `res.getBody()`, `res.getHeader`), `bru` the helpers (`bru.getEnvVar`, `bru.setVar`, `bru.getVar`, `bru.setEnvVar`, `bru.runRequest`, `bru.sleep`). Tests use `test("name", () => { expect(res.status).to.equal(200) })` with chai. The `assert` block is declarative: one line per check such as `res.status: eq 200` or `res.body.id: isDefined`.

## Which tool

- `bruno_getContext` (extension): the collections open in the Bruno sidebar with their absolute paths, their environments and the environment selected in the editor, the active global environment, and the request open in the editor. Call it first; it gives the `collectionPath` the MCP tools take.
- Bruno MCP tools (`list_collections`, `list_requests`, `get_request`, `list_folders`, `list_environments`, `get_environment`, `write_request`, `move_request`, `delete_request`, `add_test_script`, `set_environment_variable`, `create_collection`, `run_collection`, `execute_request`, ...): read and write collection files and run requests through the Bruno CLI. A collection is addressed by its absolute path, a request by its path relative to the collection, e.g. `users/Get User.bru`.
- `bruno_sendRequest` (extension): sends a request the way the Bruno editor does, with the selected environment, decrypted secret values, OAuth2 tokens, cookies and the active global environment that only the editor holds. Use it when the request needs any of those or the user asks to send it from Bruno; `execute_request` is fine otherwise. Secret values are redacted in its output.
- `bruno_openRequest` (extension): shows a request in the Bruno editor and sidebar. Use it after creating or changing one so the user can see it.
- `bruno_openCollection` (extension): adds a collection folder to the sidebar, which also hands it to the MCP server.
- `bruno_openTransientRequest` (extension): opens a new unsaved request in a Bruno request panel, empty or filled from a curl command, for the user to try, edit and save. Nothing is written to a collection; use `write_request` for that.

Keep requests and folders where the user keeps them, never edit `environments/` secrets by value, and tell the user when a request ran without an environment because none was selected.
