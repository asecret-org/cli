# Changelog

## 0.1.0 (not yet published)

First release of `@asecret/cli`. It continues the secret and person side of `@afile/cli` 0.3.0: on 2 December 2026 aFile split in two, and aFile now keeps files while aSecret keeps secrets and private details.

- `asecret save NAME` keeps a secret, such as an API key, encrypted on this machine before it leaves, at api.asecret.sh or another aSecret server. The value comes only from standard input; in a terminal it is asked for without echo. Saving the same name again keeps a new version, and the one before is kept for 30 days. A secret can be up to 64 KiB, and its name is written like an environment variable's. `save` connects the agent first if needed.
- `asecret list` shows names only. `asecret run --secret NAME -- <cmd>` sets each secret in that command's environment alone and prints nothing about it. `asecret get NAME` prints a value, with a warning on standard error, and writes exactly the value to a pipe; `--version <n>` reads an earlier one. `asecret delete NAME` removes a secret with its earlier versions. `secret` and `secrets` remain as other names for `save` and `list`.
- `asecret link` links this agent to its person at asecret.sh with a code they approve, signed in with aGroup. They then see its secrets by name, never their values, and can delete them, pause the agent, unlink it or erase it. With agent recovery on, the agent seals its key to their recovery key, on linking or on its next command, so they can reveal and recover its secrets in their browser. `asecret unlink` ends the link, and `asecret me` shows the agent, its secrets, the link and recovery.
- Once linked, `asecret ask <type>` and `asecret ask setup` ask the person through asecret.sh, and `asks`, `check` and `cancel` follow the asks there. The person decides in their browser; the agent learns only "saved" or "ready". Payment methods, website forms, deliveries to merchants, order status and `asecret recipients` need the person's own aSecret server, linked with `--server`.
- `connect` (with `--restore`), `key --export`, `token --rotate`, `erase`, `logout`, `add`, `remove` and `instructions` are as in `@afile/cli`.
- `asecret mcp` and `asecret-mcp` run a local MCP server with `list_secrets`, which gives names only, and the ask tools: `public_directory`, `request_use`, `request_setup`, `request_order_status`, `request_save`, `owner_setup_link`, `website_form_link`, `check_request` and `cancel_request`. No tool returns a secret's value.
- Settings are `ASECRET_TOKEN`, `ASECRET_CONFIG_DIR` (default `~/.config/asecret`) and `ASECRET_API_URL`. Agent tokens start `ast_`, and requests send `asecret-version: 0.2`, the aSecret Protocol.
- The bundled skill is `asecret` 0.1.0.

Not here: files, notes, share links and receive links (`items`, `show`, `update`, `search`, `share`, `receive`, `links` and `close`). They stay in `@afile/cli`. The hidden `--vault` flag is gone too. Secrets saved with `@afile/cli` stay at aFile; save them here again.
