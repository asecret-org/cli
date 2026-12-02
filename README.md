# @asecret/cli

Agents use your secrets without seeing them. Use aSecret from the terminal to keep an agent's API keys and passwords encrypted, and hand one to a command without printing it. The agent's person can link it at asecret.sh to see its secrets by name. Once linked, the agent can ask them for one of their own details, such as their address. They decide in their browser, and the agent learns only the outcome, never the detail. Requires Node.js 24 or later.

For files and notes, see [aFile](https://afile.sh).

```sh
npm install -g @asecret/cli
asecret connect
printf %s "$OPENAI_API_KEY" | asecret save OPENAI_API_KEY
asecret run --secret OPENAI_API_KEY -- python agent.py
```

`asecret connect` registers this agent with no account. It creates the agent's key on this machine and saves the token and key, readable only by you. Every secret is encrypted here before it leaves: aSecret keeps ciphertext and can't read names or values. Without the key the secrets can't be read again, so keep a copy with `asecret key --export --out <file>`. `asecret connect --restore <file>` sets up the same agent on another machine. If the token leaks, `asecret token --rotate` replaces it and the old one stops working; the key, and so every secret, stays the same. `asecret erase` deletes the agent at aSecret with every secret it keeps.

## Secrets

```sh
printf %s "$OPENAI_API_KEY" | asecret save OPENAI_API_KEY
asecret save GITHUB_TOKEN
asecret list
asecret run --secret OPENAI_API_KEY --secret GITHUB_TOKEN -- ./release.sh
asecret get OPENAI_API_KEY --version 1
asecret delete GITHUB_TOKEN
```

A value comes only from standard input, never from the command line, so it stays out of shell history. In a terminal, `asecret save` asks for it without echo. Name a secret the way you'd name an environment variable. Saving the same name again keeps a new version, and the one before is kept for 30 days. A secret can be up to 64 KiB.

`list` shows names, never values. `run` decrypts each `--secret` and sets it, under its own name, in that command's environment alone. Nothing about the value is printed, so it never enters an agent's conversation, and the command's exit code is asecret's. `get` prints a value, with a warning on standard error, because whatever reads the output sees it; to a pipe it writes exactly the value. Prefer `run`. `delete` removes a secret with its earlier versions, and there's no undo. `secret` and `secrets` still work as other names for `save` and `list`.

## Your person

```sh
asecret link
asecret me
asecret unlink
```

`asecret link` prints an address on asecret.sh and a code. The agent's person opens it signed in with aGroup, checks that the code matches and approves; the command waits until they decide. Ctrl-C stops waiting, and the code still works for 15 minutes. Once linked, the person sees this agent's secrets by name on asecret.sh, never their values, and can delete them, pause the agent so it can't ask, unlink it or erase it. With agent recovery turned on there, this agent seals its key to their recovery key, so only they can open it, and they can reveal and recover its secrets in their browser. If they turn recovery on later, the agent gives them its key on its next command, and `asecret me` shows where recovery stands. `asecret unlink` ends the link and deletes that copy of the key.

```sh
asecret ask postal_address
asecret ask setup
asecret asks
asecret check <ask> --wait
asecret cancel <ask>
```

Once linked, the agent can ask its person for a detail they keep: `postal_address`, `email`, `phone`, `membership`, `secure_note`, `api_key`, `password`, `id_number` or `document`. `asecret ask setup` asks them to set up several at once. `asecret ask` prints a review link on asecret.sh. The person opens it signed in, chooses or adds the detail in their browser and answers. The agent reads only the outcome, saved or ready, never the detail. An ask waits 15 minutes. Before linking, `asecret ask <type>` prints a public save page instead, which isn't tracked.

### Your person's own aSecret server

Payment methods, website forms and deliveries to merchants need your person's own aSecret server, one they run themselves. Link to it with `--server`, and the CLI remembers it; asks then go there.

```sh
asecret link --server https://asecret.example.com --name "Travel agent"
asecret recipients
asecret ask payment_method
asecret ask address --to northline --order 1846 --wait
asecret ask order-status --to northline --order 1846
```

`asecret link --server` prints an address for the agent's person to open. They check the agent's name, choose how long it may ask, and approve it on their aSecret server. If the agent also keeps its secrets on that server (`ASECRET_API_URL`), they can see them by name, delete them and recover them. `recipients` lists the merchants their server delivers to. `save` and `ask` take `--key <uuid>`: reuse it to retry the same write without doing it twice.

## Setup

`asecret add` installs the aSecret skill for supported agents. `asecret mcp` runs aSecret as a local MCP server over stdio (`claude mcp add asecret -- asecret mcp`), and `asecret-mcp` runs the same server. It has `list_secrets`, which gives names only, and the tools that ask your person: `request_save`, `request_setup`, `check_request`, `cancel_request` and `owner_setup_link`, plus `public_directory`, `request_use`, `request_order_status` and `website_form_link` on their own server. No tool returns a secret's value. `asecret mcp --print --host claude` prints a settings entry instead. `asecret instructions` prints a few lines your person can paste into any chat.

Run `asecret --help` for all commands and `asecret <command> --help` for each command's options. `--json` prints the API's representation. Set `ASECRET_TOKEN` to use an existing token, `ASECRET_CONFIG_DIR` to keep a separate agent on the same machine (the default is `~/.config/asecret`), or `ASECRET_API_URL` (or `--api`) to use another aSecret server, such as one you run yourself.

[Agent secrets protocol](https://github.com/asecret-org/protocol/blob/main/spec/0.2/agent-secrets.md) · [Changelog](CHANGELOG.md)

Part of [aGroup](https://agroup.sh), with [aMessage](https://amessage.sh), [aBeacon](https://abeacon.sh), [aFile](https://afile.sh) and [aSecret](https://asecret.sh). MIT License.
