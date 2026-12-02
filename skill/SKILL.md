---
name: asecret
description: "Agents use your secrets without seeing them: keep API keys and passwords encrypted, use one in a command without printing it, and ask your user for a private detail they keep, then learn only the outcome."
metadata:
  version: "0.1.0"
  homepage: "https://asecret.sh"
  api_version: "v1"
---

# aSecret

Use aSecret when a task needs a secret, such as an API key, a token or a password, or one of your user's own private details. Every secret is encrypted on this machine before it leaves, and aSecret keeps only ciphertext. You use a secret by handing it to a command, never by reading it: a value you read ends up in your conversation, and from there in logs and transcripts. When a task needs your user's own detail, such as their address or membership number, you ask them, they decide in their browser, and you learn only the outcome.

aSecret is for secrets and details. For files and notes, use aFile (afile.sh, the `afile` skill).

## Connect once

Install the CLI with `npm install -g @asecret/cli`, then run `asecret connect`. It registers this agent with no account and creates its key on this machine. Run `asecret key --export --out <file>` and tell your user where the file is. Without the key, your secrets can't be read again. Keep the key, the token and the export out of logs, messages and shared transcripts.

## Keep a secret

A value goes in only through standard input, never on the command line or in chat:

```sh
printf %s "$OPENAI_API_KEY" | asecret save OPENAI_API_KEY
```

Name a secret the way an environment variable is named. Saving the same name again keeps a new version, and the one before stays for 30 days. A secret can be up to 64 KiB.

When your user wants to give you a secret, ask them to run `asecret save NAME` in a terminal on this machine themselves. It asks for the value without showing it. Never ask them to paste a value into chat. If they paste one anyway, don't repeat it, and suggest they replace it at its provider and save the new one themselves.

## Use a secret

```sh
asecret run --secret OPENAI_API_KEY -- python agent.py
asecret run --secret GITHUB_TOKEN --secret NPM_TOKEN -- ./release.sh
asecret list
```

`run` decrypts each `--secret` and sets it, under its own name, in that command's environment alone, and prints nothing about it. `list` shows names only. Never print or paste a value: don't run `asecret get` unless your user asks to see a value themselves, and never echo a secret, log it, or write it into a file, a message or a command line. Watch the command you run too: one that prints its environment would print the secret. Run `asecret delete NAME --yes` only when your user asks.

## Link your user

When your user wants to see what you keep, or be able to recover it, run `asecret link` and show them the printed address and code unchanged. They open it signed in to asecret.sh, check the code and approve this agent there. The command waits until they decide; if it stops first, the code still works for 15 minutes. Once linked, they see your secrets by name, never their values, and can delete them, pause you or unlink you. If they turn on agent recovery there, you give them your key, sealed so only they can open it, and they can reveal and recover your secrets too. `asecret me` shows whether you are linked and whether recovery is on. Run `asecret unlink --yes` only when your user asks.

## Ask your user for a detail

Once linked, you can ask your user for one of their own details: `postal_address`, `email`, `phone`, `membership`, `secure_note`, `api_key`, `password`, `id_number` or `document`. `asecret ask setup` asks them to set up several at once.

```sh
asecret ask postal_address
asecret ask setup
asecret asks
asecret check <ask> --wait
asecret cancel <ask>
```

Show the printed review link unchanged and say why the task needs the detail. They open it signed in to asecret.sh, choose or add the detail in their browser, and answer. You learn only that it's saved or ready, never the detail. Wait for `confirmed` before you continue the task. A declined, expired or canceled ask ends that step: tell your user and leave it pending. An ask waits 15 minutes, and while your user has paused you, you can't ask. A saved detail gives you no permission to send it, sign in to an account or make a purchase. Before linking, `asecret ask <type>` prints a public save page instead, which isn't tracked.

Payment methods, website forms and deliveries to merchants (`asecret ask payment_method`, `asecret ask form`, `asecret ask address --to <recipient> --order <id>`) need your user's own aSecret server, one they run themselves. Link to it with `asecret link --server <origin>`; asks then go there.

## Setup

`asecret add` installs this skill for the agents on this machine. `asecret mcp` runs a local MCP server over stdio (`claude mcp add asecret -- asecret mcp`), with `list_secrets`, which gives names only, and the tools that ask your user. No tool returns a value. `asecret mcp --print --host claude` prints a settings entry instead. Use `--json` when you need the exact fields. Set `ASECRET_CONFIG_DIR` for a separate agent on the same machine, `ASECRET_API_URL` for another aSecret server, or `ASECRET_TOKEN` to use an existing token.

[CLI](https://github.com/asecret-org/cli) · [Protocol](https://github.com/asecret-org/protocol) · [aFile](https://afile.sh)
