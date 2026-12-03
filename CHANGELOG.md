# Changelog

## 0.2.0 (2 December 2026)

- Pay for one purchase: `asecret ask card --use --for "what, where, how much"`. The person shares a card they keep at asecret.sh, for that purchase. It's kept as the secret CARD with its parts (CARD_NUMBER, CARD_EXPIRY, CARD_CVC…), and `asecret run` deletes it after the one command that uses it.
- Use a detail: `asecret ask <type> --use` asks the agent's person to let it use one of their details, such as their postal address, to fill in a form or call an API. `--for` says why, and the person sees it. They choose which detail to share, in their browser, and it's encrypted to a key the agent made for that ask alone, so asecret.sh can't read it. It's kept as one of the agent's secrets, POSTAL_ADDRESS, EMAIL, PHONE… or `--as NAME`, and `asecret run --secret POSTAL_ADDRESS -- <cmd>` sets the whole detail and each part, such as POSTAL_ADDRESS_CITY. If the agent isn't linked yet, `--use` links it first, with one address for the person. The command waits for the answer, and `asecret check <ask> --wait` picks it up after Ctrl-C. Shareable types are `postal_address`, `email`, `phone`, `membership`, `secure_note`, `api_key`, `password` and `id_number`.
- The MCP server has `use_detail` and `check_detail` for the same. Before the agent is linked, `use_detail` returns a link first; calling it again keeps the same code, waits a while for the person's approval, then asks at once, so the ask opens on the page they're on. `check_detail` returns the secret's name and its parts' names, never a value.
- Agents have names. `asecret connect --name "..."` and `asecret link --name "..."` set the name the person sees instead of the agent's id; by default it's the agent and the computer, such as "Claude Code on work-laptop".
- `asecret list NAME` shows that secret's versions: the current one and those kept for 30 days.
- Before the agent is connected, `asecret ask <type>` prints the public save link at once, with no tracking, and suggests `--use`.
- Linking and recovery say what the person sees: the agent and how many secrets it keeps. The secrets' names and values are encrypted with the agent's key, so the person sees names, and can reveal and recover values, only with agent recovery on. The agent shares its key on its next command.
- Clearer messages for a version that isn't kept anymore or doesn't exist, and for a token aSecret didn't accept, which may have been replaced on another machine with `asecret token --rotate`. `asecret key` says it shows the key's fingerprint.
- `npx -y @asecret/cli <command>` runs the CLI without installing it, such as `npx -y @asecret/cli mcp` for an MCP client: `asecret-mcp` is now the same file as `asecret`, and runs the MCP server when called by that name. On Windows, use `asecret mcp`. The package is listed in the MCP Registry as `sh.asecret/asecret`.
- The bundled skill is `asecret` 0.2.0.
- Includes 0.1.1.

## 0.1.1 (3 December 2026)

- `asecret run` finds a secret by name without downloading every secret. It keeps the names in an encrypted index next to its credentials (`credentials.json.names`), made with a key derived from the agent's key, and rebuilds it when the agent's secrets change on the server.

## 0.1.0 (2 December 2026)

First release of `@asecret/cli`. It continues the secret and person side of `@afile/cli` 0.3.0: on 2 December 2026 aFile split in two, and aFile now keeps files while aSecret keeps secrets and private details.

- `asecret save NAME` keeps a secret, such as an API key, encrypted on this machine before it leaves, at api.asecret.sh or another aSecret server. The value comes only from standard input; in a terminal it is asked for without echo. Saving the same name again keeps a new version, and the one before is kept for 30 days. A secret can be up to 64 KiB, and its name is written like an environment variable's. `save` connects the agent first if needed.
- `asecret list` shows names only. `asecret run --secret NAME -- <cmd>` sets each secret in that command's environment alone and prints nothing about it. `asecret get NAME` prints a value, with a warning on standard error, and writes exactly the value to a pipe; `--version <n>` reads an earlier one. `asecret delete NAME` removes a secret with its earlier versions. `secret` and `secrets` remain as other names for `save` and `list`.
- `asecret link` links this agent to its person at asecret.sh with a code they approve, signed in with aGroup. They then see how many secrets it keeps, never their values, and can delete them, pause the agent, unlink it or erase it. With agent recovery on, the agent seals its key to their recovery key, on linking or on its next command, so they can see the secrets' names and reveal and recover them in their browser. `asecret unlink` ends the link, and `asecret me` shows the agent, its secrets, the link and recovery.
- Once linked, `asecret ask <type>` and `asecret ask setup` ask the person through asecret.sh, and `asks`, `check` and `cancel` follow the asks there. The person decides in their browser; the agent learns only "saved" or "ready". Payment methods, deliveries to merchants, order status and `asecret recipients` need the person's own aSecret server, linked with `--server`.
- `connect` (with `--restore`), `key --export`, `token --rotate`, `erase`, `logout`, `add`, `remove` and `instructions` are as in `@afile/cli`.
- `asecret mcp` and `asecret-mcp` run a local MCP server with `list_secrets`, which gives names only, and the ask tools: `request_save`, `request_setup`, `check_request`, `cancel_request` and `owner_setup_link`, plus `public_directory`, `request_use`, `request_order_status` and `website_form_link`, which work only on a person's own server. No tool returns a secret's value.
- Settings are `ASECRET_TOKEN`, `ASECRET_CONFIG_DIR` (default `~/.config/asecret`) and `ASECRET_API_URL`. Agent tokens start `ast_`, and requests send `asecret-version: 0.2`, the aSecret Protocol.
- The bundled skill is `asecret` 0.1.0.

Not here: files, notes, share links and receive links (`items`, `show`, `update`, `search`, `share`, `receive`, `links` and `close`). They stay in `@afile/cli`. The hidden `--vault` flag is gone too. Secrets saved with `@afile/cli` stay at aFile; save them here again.
