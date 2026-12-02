# Changelog

## 0.3.0 (not yet published)

- `asecret link` links this agent to its person at asecret.sh, with no server of their own. It prints an address and a code; the person opens it signed in with aGroup, checks the code and approves, and the command waits until they decide (Ctrl-C stops waiting; the code still works for 15 minutes). They then see and manage this agent's storage on asecret.sh. `--server <origin>` links to your person's own aSecret server, as before.
- If the person turned on agent recovery, this agent seals its key to their recovery key and sends it, so they can read and recover its items in their browser. If they turn it on later, any command this agent runs sends the key once, quietly; if that fails the command still succeeds, with a note on stderr.
- `asecret unlink` ends the link at asecret.sh, and deletes the copy of the key the person held.
- `asecret me` says "linked on asecret.sh" and shows whether agent recovery is on.
- Linked on asecret.sh, `asecret ask <type>` and `asecret ask setup` ask the person through api.asecret.sh with the agent's own token, and `asks`, `check` and `cancel` follow them there. The person answers at asecret.sh, signed in; the agent learns only "saved" or "ready". Unlinked, `ask` prints asecret.sh's save page. Payment methods, website forms and deliveries to merchants still need the person's own server (`--server`). The MCP server's ask tools work the same way.
- The bundled skill is 0.3.0: it tells the agent how to link its user and ask them.

## 0.2.1 (1 December 2026)

- `asecret token --rotate` replaces this agent's token, for example if it leaked. The new token is saved first and the old one stops working on the new one's first use, so a lost reply never locks the agent out. The key doesn't change.
- `asecret erase` deletes this agent at aSecret with every item, earlier version and link, then forgets it on this machine. It asks first; `--yes` skips the question.
- `--key <uuid>` is listed only on the commands that take it: `save`, `secret`, `share`, `receive` and `ask`.
- Removed code for releases that never shipped: the old command names, the `ASECRET_ACCESS_TOKEN` fallback, the newer-skill notice and the negative-number guard.

## 0.2.0 (1 December 2026)

Breaking: protocol draft 0.2, where a person's own aSecret server is called a server, not a vault.

- `--vault <origin>` is now `--server <origin>`. `--vault` still works, hidden from help, for this release only.
- `asecret mcp` runs the local MCP server over stdio (`claude mcp add asecret -- asecret mcp`), like `asecret-mcp`, which stays. The settings entry it used to print is now `asecret mcp --print --host <mcp|claude|gemini|opencode>`.
- Asks send `details.save` and `details.request_setup`, and requests send `ASecret-Version: 0.2`.
- The CLI keeps the linked server's origin as `server` in `credentials.json`, and links in a `servers` folder. Credentials and links saved by 0.1 under `vault` keep working.
- Help and the README say plainly that `asecret link` and the `ask` commands need your person's own aSecret server; api.asecret.sh has no sign-in, so it doesn't link people or take asks.
- The bundled skill is 0.2.0.
- MIT License, held by "aSecret, part of aGroup" (it was Apache 2.0). The package author is "aSecret, part of aGroup".
- `npm run lint` (Biome) and `npm run gate` (lint, type check, tests).
- This changelog.

## 0.1.1 (30 November 2026)

- Help marks the commands that need your own aSecret server.
- An agent's default name is "agent", not "assistant".

## 0.1.0 (28 November 2026)

- First release: encrypted storage, secrets, share and receive links, links to a person's aSecret server and asks, the skill and the MCP server.
