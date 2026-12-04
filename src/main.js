// Reading the command line, building what every command needs, and saying
// what went wrong when something does.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { constants, homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ApiError, createClient, DEFAULT_API, DEFAULT_WEB, NotConnected } from "./api.js";
import { commands, UsageError } from "./commands.js";
import { configDir, credentialsFile, forgetCredentials, loadCredentials, saveCredentials, setting } from "./config.js";
import { ServerError } from "./core.js";
import { NotLinked } from "./errors.js";
import { clean, palette } from "./output.js";
import { promptSecret } from "./secret-popup.js";
import { keyFingerprint, newKeys, shareKeys } from "./storage.js";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const ALIASES = /** @type {Record<string, string>} */ ({
  login: "connect",
  whoami: "me",
  install: "add",
  uninstall: "remove",
  secret: "save",
  secrets: "list",
  ls: "list",
  rm: "delete",
});

const GLOBAL = {
  json: { type: /** @type {const} */ ("boolean"), help: "Print the API's JSON, for scripts and agents" },
  yes: { type: /** @type {const} */ ("boolean"), short: "y", help: "Answer yes to every prompt" },
  api: { type: /** @type {const} */ ("string"), hint: "url", help: `Use another aSecret API (default ${DEFAULT_API})` },
  help: { type: /** @type {const} */ ("boolean"), short: "h", help: "Show help" },
};

/** Stopped at a prompt. */
class Cancelled extends Error {}

/** How each agent appears to a person when it links, unless --name says otherwise. */
const AGENT_NAMES = /** @type {Record<string, string>} */ ({
  "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", "gemini-cli": "Gemini CLI", antigravity: "Antigravity",
  augment: "Augment", opencode: "OpenCode", replit: "Replit Agent", "github-copilot": "GitHub Copilot",
});

/** "Claude Code on dvir-mac": how a new agent appears to its person, at most 60 characters. @param {string} agent */
export function defaultName(agent) {
  const host = hostname().replace(/\.(local|lan|home)$/i, "").slice(0, 40);
  return (host ? `${agent} on ${host}` : agent).slice(0, 60);
}

/**
 * The agent running this CLI, if one is, from the variables agents set.
 * It leads the User-Agent so aSecret can see which agents turn up.
 * @param {NodeJS.ProcessEnv} env
 */
export function detectAgent(env) {
  const named = env.AI_AGENT?.trim();
  if (named) return named.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40) || null;
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return "cursor";
  if (env.GEMINI_CLI) return "gemini-cli";
  if (env.CODEX_SANDBOX || env.CODEX_CI || env.CODEX_THREAD_ID) return "codex";
  if (env.ANTIGRAVITY_AGENT) return "antigravity";
  if (env.AUGMENT_AGENT) return "augment";
  if (env.OPENCODE_CLIENT) return "opencode";
  if (env.CLAUDECODE || env.CLAUDE_CODE) return "claude-code";
  if (env.REPL_ID) return "replit";
  if (env.COPILOT_MODEL || env.COPILOT_ALLOW_ALL) return "github-copilot";
  return null;
}

/** @param {NodeJS.ProcessEnv} env */
export function userAgent(env) {
  if (setting(env, "USER_AGENT")) return setting(env, "USER_AGENT");
  const own = `asecret-cli/${VERSION} (+https://github.com/asecret-org/cli)`;
  const agent = detectAgent(env);
  return agent ? `${agent} ${own}` : own;
}

/**
 * @typedef {{
 *   env?: NodeJS.ProcessEnv,
 *   cwd?: string,
 *   home?: string,
 *   fetch?: typeof fetch,
 *   platform?: NodeJS.Platform,
 *   promptSecret?: typeof promptSecret,
 *   stdin?: NodeJS.ReadableStream & { isTTY?: boolean, setRawMode?: (on: boolean) => void },
 *   stdout?: NodeJS.WritableStream & { isTTY?: boolean, columns?: number },
 *   stderr?: NodeJS.WritableStream & { isTTY?: boolean },
 *   spawn?: (command: string, args: string[], env: Record<string, string>) => Promise<number>,
 * }} IO
 */

/**
 * @param {string[]} argv
 * @param {IO} [io]
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stdin = io.stdin ?? process.stdin;
  const color = !env.NO_COLOR && (!!env.FORCE_COLOR || !!stdout.isTTY);
  const c = palette(color);
  const write = (/** @type {NodeJS.WritableStream} */ stream, /** @type {string} */ text) => stream.write(`${text}\n`);

  const { name, rest } = splitCommand(argv);
  if (!name) {
    if (rest.includes("--version") || rest.includes("-v")) {
      write(stdout, VERSION);
      return 0;
    }
    write(rest.length && !rest.some((arg) => arg === "-h" || arg === "--help") ? stderr : stdout, mainHelp(c));
    return rest.length && !rest.some((arg) => arg === "-h" || arg === "--help") ? 2 : 0;
  }
  if (name === "help") {
    const topic = rest[0] && (commands[rest[0]] ? rest[0] : ALIASES[rest[0]]);
    write(stdout, topic ? commandHelp(topic, c) : mainHelp(c));
    return 0;
  }
  const commandName = commands[name] ? name : ALIASES[name];
  if (!commandName) {
    const near = nearest(name, [...Object.keys(commands), ...Object.keys(ALIASES)]);
    write(stderr, `${c.red(`Unknown command "${clean(name)}".`)}${near ? ` Did you mean ${c.bold(near)}?` : ""}`);
    write(stderr, c.dim("See every command with: asecret --help"));
    return 2;
  }
  const command = commands[commandName];

  /** @type {{ values: Record<string, any>, positionals: string[] }} */
  let parsed;
  try {
    const options = { ...GLOBAL, ...command.options };
    parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
  } catch (error) {
    write(stderr, c.red(/** @type {Error} */ (error).message.replace(/\. To specify a positional.*$/s, ".")));
    write(stderr, c.dim(`See: asecret ${commandName} --help`));
    return 2;
  }
  const { values: opts, positionals: args } = parsed;
  if (opts.help) {
    write(stdout, commandHelp(commandName, c));
    return 0;
  }

  const home = io.home ?? homedir();
  const api = (opts.api || setting(env, "API_URL") || DEFAULT_API).replace(/\/+$/, "");
  const dir = configDir(env, home);
  const file = credentialsFile(env, home);
  const send = io.fetch ?? globalThis.fetch;
  const agentName = userAgent(env);
  const interactive = !!stdin.isTTY && !!stdout.isTTY;
  /** @type {import("./api.js").Client | null} */
  let client = null;
  let token = /** @type {string | null} */ (null);
  let tokenSource = /** @type {string | null} */ (null);
  const tilde = (/** @type {string} */ path) => (path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);

  const credentials = async () => {
    const saved = await loadCredentials(file, api);
    const fromEnv = setting(env, "TOKEN");
    if (fromEnv) return { ...(saved?.token === fromEnv ? saved : {}), keys: saved?.keys, server: saved?.server, token: fromEnv, agent_id: saved?.token === fromEnv ? saved.agent_id : null, source: "ASECRET_TOKEN" };
    return saved ? { ...saved, source: tilde(file) } : null;
  };

  /** @param {any} stored */
  const remember = async (stored) => {
    await saveCredentials(file, api, stored);
    token = stored.token;
    tokenSource = tilde(file);
    client = null;
  };

  /** @type {Context} */
  const ctx = {
    env,
    cwd: io.cwd ?? process.cwd(),
    home,
    fetch: send,
    api,
    configDir: dir,
    asksFile: join(dir, "asks.json"),
    web: setting(env, "WEB_URL").replace(/\/+$/, "") || (api === DEFAULT_API ? DEFAULT_WEB : null),
    skillWeb: setting(env, "WEB_URL").replace(/\/+$/, "") || DEFAULT_WEB,
    json: !!opts.json,
    interactive,
    stdoutIsTTY: !!stdout.isTTY,
    pollMs: Number(setting(env, "POLL_MS")) || 3000,
    c,
    width: Math.min(Math.max(stdout.columns || 80, 40), 100),
    userAgent: agentName,
    agentName: AGENT_NAMES[detectAgent(env) ?? ""] ?? "My agent",
    get tokenSource() {
      return tokenSource;
    },
    tilde,
    out: (line = "") => write(stdout, line),
    say: (line) => write(ctx.json ? stderr : stdout, line),
    hint: (line) => write(ctx.json ? stderr : stdout, c.dim(line)),
    warn: (line) => write(stderr, c.yellow(line)),
    printJson: (value) => write(stdout, JSON.stringify(value, null, 2)),
    writeBytes: (bytes) => stdout.write(bytes),
    async readSecretValue(name, popup) {
      const mac = (io.platform ?? process.platform) === "darwin";
      if (popup && !mac) throw new UsageError("--popup requires macOS. Run asecret save in a terminal for a hidden prompt.");
      if (popup || (mac && stdin.isTTY && !env.SSH_CONNECTION && !env.SSH_TTY && !env.SSH_CLIENT)) {
        let value;
        try {
          value = await (io.promptSecret ?? promptSecret)(name, new URL(api).origin);
        } catch (error) {
          if (popup) throw error;
          ctx.warn("The aSecret window is unavailable. Enter the value in this terminal.");
        }
        if (value === null) throw new Cancelled("Canceled. Nothing was saved.");
        if (value !== undefined) return value;
      }
      if (!stdin.isTTY) {
        /** @type {Buffer[]} */
        const chunks = [];
        for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return new TextDecoder().decode(Buffer.concat(chunks)).replace(/\r?\n$/, "");
      }
      stderr.write(`Value for ${name}: `);
      stdin.setRawMode?.(true);
      let value = "";
      try {
        for await (const chunk of stdin) {
          for (const char of String(chunk)) {
            if (char === "\r" || char === "\n") return value;
            if (char === "\u0003") throw new Cancelled("Nothing changed.");
            if (char === "\u007f") value = value.slice(0, -1);
            else value += char;
          }
        }
        return value;
      } finally {
        stdin.setRawMode?.(false);
        stderr.write("\n");
      }
    },
    async confirm(question, preferYes) {
      if (opts.yes) return;
      if (!interactive) throw new UsageError("Add --yes to do this without a prompt.");
      const { createInterface } = await import("node:readline/promises");
      const prompt = createInterface({ input: stdin, output: stderr });
      // Input that ends before an answer is a no, never a hang.
      const closed = new Promise((resolve) => prompt.once("close", () => resolve("n")));
      const answer = String(await Promise.race([prompt.question(`${question} ${preferYes ? "[Y/n]" : "[y/N]"} `), closed])).trim().toLowerCase();
      prompt.close();
      const yes = answer ? answer === "y" || answer === "yes" : preferYes;
      if (!yes) throw new Cancelled("Nothing changed.");
    },
    spawn:
      io.spawn ??
      ((commandLine, args, extra) =>
        new Promise((resolve, reject) => {
          const child = spawn(commandLine, args, { stdio: "inherit", env: { ...process.env, ...extra } });
          child.on("error", (error) => reject(new Error(`Could not run ${commandLine}: ${error.message}`)));
          child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 1) : 1)));
        })),
    credentials,
    async connect({ primary = false, name = defaultName(ctx.agentName) } = {}) {
      const keys = newKeys();
      const result = await createClient({ base: api, userAgent: agentName, fetch: send }).register();
      await remember({ agent_id: result.agent_id, token: result.token, keys, connected_at: new Date().toISOString() });
      // The name its person sees instead of its id. A server without names (a self-hosted one) says
      // no, and the agent goes on without one.
      if (name) await createClient({ base: api, token: result.token, userAgent: agentName, fetch: send }).rename(name).catch(() => null);
      const say = primary && !ctx.json ? ctx.out : (/** @type {string} */ line) => write(stderr, line);
      say(c.green(`Connected this agent to aSecret. Agent ${clean(result.agent_id)}.`));
      say(c.dim(`The token and key are saved in ${tilde(file)}, readable only by you.`));
      say(c.dim("Without the key its secrets can't be read again. Keep a copy: asecret key --export --out <file>"));
      return result;
    },
    async restore(path) {
      let saved;
      try {
        saved = JSON.parse(await readFile(path, "utf8"));
      } catch {
        throw new UsageError(`${clean(path)} is not an exported aSecret key.`);
      }
      if (saved?.format !== "asecret-agent-key/1" || !saved.token || !saved.keys?.agent) throw new UsageError(`${clean(path)} is not an exported aSecret key.`);
      if (saved.api !== api) throw new UsageError(`This key belongs to ${clean(saved.api)}. Restore it with --api ${clean(saved.api)}.`);
      const me = await createClient({ base: api, token: saved.token, userAgent: agentName, fetch: send }).me();
      if (me.agent_id !== saved.agent_id) throw new Error("The token in that file belongs to another agent. Nothing changed.");
      await remember({ agent_id: saved.agent_id, token: saved.token, keys: saved.keys, server: saved.server, connected_at: new Date().toISOString() });
      if (!ctx.json) {
        ctx.out(c.green(`Restored agent ${clean(saved.agent_id)} on this machine.`));
        ctx.out(c.dim(`Key ${await keyFingerprint(saved.keys.agent)}, saved in ${tilde(file)}.`));
      }
      return saved;
    },
    async saveServer(origin) {
      const saved = await loadCredentials(file, api);
      if (!saved) return;
      await saveCredentials(file, api, { ...saved, server: origin });
    },
    async forget() {
      return forgetCredentials(file, api);
    },
    async rotateToken() {
      if (setting(env, "TOKEN")) throw new UsageError("This agent's token comes from ASECRET_TOKEN. Unset it to rotate the saved token.");
      const saved = await loadCredentials(file, api);
      if (!saved) throw new NotConnected();
      const { token: next } = await createClient({ base: api, token: saved.token, userAgent: agentName, fetch: send }).rotateToken();
      // On disk first: if the next call fails, the new token is kept and the old one still works.
      await saveCredentials(file, api, { ...saved, token: next });
      // Its first use retires the old token.
      await createClient({ base: api, token: next, userAgent: agentName, fetch: send }).me();
      token = next;
      client = null;
      return { agent_id: saved.agent_id, source: tilde(file) };
    },
    async client({ connect = false, required = false } = {}) {
      if (client) return client;
      if (!token) {
        const found = await credentials();
        if (found) {
          token = found.token;
          tokenSource = found.source;
        }
      }
      if (!token && connect) await ctx.connect();
      if (!token && required) throw new NotConnected();
      client = createClient({ base: api, token, userAgent: agentName, fetch: send, indexRoot: file + ".names" });
      return client;
    },
  };

  // The person turned on agent recovery after this agent linked, and the API said so on one of
  // this run's answers: send them this agent's keys now, once. It never fails the command; a
  // problem is only mentioned, on stderr so piped output stays clean, and the next run tries again.
  async function shareKeysQuietly() {
    if (!client?.escrowWanted) return;
    try {
      const saved = await credentials();
      if (saved?.keys?.agent) await shareKeys(client, saved, await client.me());
    } catch (/** @type {any} */ error) {
      write(stderr, c.dim(`Couldn't give your person this agent's key for recovery yet (${clean(error.message).replace(/\.$/, "")}). It tries again on the next command.`));
    }
  }

  try {
    const code = await command.run(ctx, args, opts);
    await shareKeysQuietly();
    return typeof code === "number" ? code : 0;
  } catch (error) {
    return report(ctx, stderr, error, commandName);
  }
}

/**
 * @typedef {{
 *   env: NodeJS.ProcessEnv, cwd: string, home: string, fetch: typeof fetch,
 *   api: string, configDir: string, asksFile: string, web: string | null, skillWeb: string,
 *   json: boolean, interactive: boolean, stdoutIsTTY: boolean, pollMs: number,
 *   c: import("./output.js").Palette, width: number, userAgent: string, agentName: string,
 *   readonly tokenSource: string | null,
 *   tilde: (path: string) => string,
 *   out: (line?: string) => void, say: (line: string) => void, hint: (line: string) => void, warn: (line: string) => void,
 *   printJson: (value: unknown) => void, writeBytes: (bytes: Uint8Array) => void,
 *   readSecretValue: (name: string, popup: boolean) => Promise<string>,
 *   confirm: (question: string, preferYes: boolean) => Promise<void>,
 *   spawn: (command: string, args: string[], env: Record<string, string>) => Promise<number>,
 *   credentials: () => Promise<any>,
 *   connect: (options?: { primary?: boolean, name?: string | null }) => Promise<any>,
 *   restore: (path: string) => Promise<any>,
 *   saveServer: (origin: string | undefined) => Promise<void>,
 *   forget: () => Promise<boolean>,
 *   rotateToken: () => Promise<{ agent_id: string, source: string }>,
 *   client: (options?: { connect?: boolean, required?: boolean }) => Promise<import("./api.js").Client>,
 * }} Context
 */

/** The command name and everything else, letting global flags come first. @param {string[]} argv */
function splitCommand(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--api") {
      i++;
      continue;
    }
    if (arg === "--") return { name: argv[i + 1] ?? null, rest: [...argv.slice(0, i), ...argv.slice(i + 2)] };
    if (!arg.startsWith("-")) return { name: arg, rest: [...argv.slice(0, i), ...argv.slice(i + 1)] };
  }
  return { name: null, rest: argv };
}

/** @param {Context} ctx @param {NodeJS.WritableStream} stderr @param {unknown} error @param {string} command */
function report(ctx, stderr, error, command) {
  const { c } = ctx;
  const say = (/** @type {string} */ line) => stderr.write(`${line}\n`);
  if (error instanceof Cancelled) {
    say(error.message);
    return 1;
  }
  if (error instanceof UsageError) {
    say(c.red(error.message));
    say(c.dim(`See: asecret ${command} --help`));
    return 2;
  }
  if (error instanceof NotConnected) {
    say(c.red(error.message));
    say("Run asecret connect, or save a secret with asecret save, which connects on the way.");
    return 1;
  }
  if (error instanceof NotLinked) {
    say(c.red(error.message));
    say("Link your person with: asecret link");
    return 1;
  }
  if (error instanceof ServerError) {
    if (ctx.json) ctx.printJson({ error: { status: error.status, code: error.code } });
    say(`${c.red(serverMessage(error))} ${c.dim(`(${error.status} ${error.code})`)}`);
    if (error.status === 401) say("Link again with: asecret link");
    return 1;
  }
  if (error instanceof ApiError) {
    if (ctx.json) ctx.printJson({ error: { status: error.status, ...(error.problem ?? {}) } });
    const label = [error.status, error.code].filter(Boolean).join(" ");
    say(`${c.red(clean(error.message))} ${c.dim(`(${label})`)}`);
    // What the API says to do next, except for a token it refused: the CLI says that its own way.
    if (error.next && error.status !== 401) say(clean(error.next));
    if (error.status === 401) {
      say(`aSecret did not accept the token from ${ctx.tokenSource ?? "this machine"}. If it was replaced on another machine (asecret token --rotate), restore this one from a key exported after that: asecret connect --restore <file>. If it was revoked, the person this agent is linked to can check in aSecret.`);
      say(c.dim("Connecting again would make a separate agent with empty storage, so it is not a fix."));
    }
    if (error.retryAfter) {
      const seconds = Number(error.retryAfter);
      say(c.dim(Number.isFinite(seconds) ? `Try again in ${seconds} seconds.` : `Try again after ${clean(error.retryAfter)}.`));
    }
    return 1;
  }
  const failure = /** @type {Error & { cause?: { code?: string, hostname?: string } }} */ (error);
  if (failure?.name === "TypeError" && /fetch failed/i.test(failure.message)) {
    const where = failure.cause?.hostname ? `https://${failure.cause.hostname}` : ctx.api;
    say(c.red(`Could not reach ${where}${failure.cause?.code ? ` (${failure.cause.code})` : ""}. Check the connection, then try again.`));
    return 1;
  }
  say(c.red(failure?.message ?? String(error)));
  if (setting(ctx.env, "DEBUG") && failure?.stack) say(c.dim(failure.stack));
  return 1;
}

/** What a refusal from the person's aSecret server means. @param {ServerError} error */
function serverMessage(error) {
  return (
    /** @type {Record<string, string>} */ ({
      invalid_token: "Your person's aSecret server no longer accepts this agent's link.",
      access_paused: "Your person has paused this agent's asks.",
      insufficient_scope: "This link can't make that ask.",
      not_found: "Your person's aSecret server has no ask with that id for this agent.",
      unsupported_recipient: "Your person's aSecret server does not deliver to that recipient. See them with: asecret recipients",
      unsupported_operation: "Your person's aSecret server does not offer that.",
      idempotency_conflict: "That --key was already used for a different ask.",
      rate_limited: "Too many asks for now. Try again in a minute.",
    })[error.code] ?? "Your person's aSecret server refused that."
  );
}

/** @param {string} word @param {string[]} candidates */
function nearest(word, candidates) {
  /** @param {string} a @param {string} b */
  const distance = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let previous = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const kept = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
        previous = kept;
      }
    }
    return row[b.length];
  };
  const best = candidates.map((name) => ({ name, d: distance(word, name) })).sort((x, y) => x.d - y.d)[0];
  return best && best.d <= 2 ? best.name : null;
}

/** @param {Record<string, { short?: string, hint?: string, help: string, hidden?: boolean }>} options */
function optionLines(options) {
  const rows = Object.entries(options).filter(([, o]) => !o.hidden).map(([name, o]) => [
    `${o.short ? `-${o.short}, ` : ""}--${name}${o.hint ? ` <${o.hint}>` : ""}`,
    o.help,
  ]);
  const width = Math.max(...rows.map(([left]) => left.length)) + 2;
  return rows.map(([left, right]) => `  ${left.padEnd(width)}${right}`);
}

/** @param {import("./output.js").Palette} c */
function mainHelp(c) {
  const groups = /** @type {Record<string, string[][]>} */ ({});
  for (const command of Object.values(commands)) {
    groups[command.group] ??= [];
    groups[command.group].push([command.usage, command.summary]);
  }
  const width = Math.max(...Object.values(commands).map((command) => command.usage.length)) + 3;
  const lines = [
    `${c.bold("aSecret")} keeps your AI agent's secrets, encrypted, and lets it use them without seeing them.`,
    "Once linked, it can also ask your person for a detail they keep, and your person decides.",
    "",
    `${c.bold("Usage")}  asecret <command> [options]`,
  ];
  for (const [group, rows] of Object.entries(groups)) {
    lines.push("", c.bold(group));
    for (const [usage, summary] of rows) lines.push(`  ${usage.padEnd(width)}${summary}`);
  }
  lines.push(
    "",
    c.bold("Options"),
    ...optionLines({ ...GLOBAL, version: { short: "v", help: "Show the version" } }),
    "",
    c.bold("Examples"),
    "  asecret connect",
    '  printf %s "$OPENAI_API_KEY" | asecret save OPENAI_API_KEY',
    "  asecret list",
    "  asecret run --secret OPENAI_API_KEY -- python agent.py",
    "  asecret link",
    "  asecret ask postal_address",
    "  asecret add",
    "",
    c.dim("https://asecret.sh · https://github.com/asecret-org/cli"),
  );
  return lines.join("\n");
}

/** @param {string} name @param {import("./output.js").Palette} c */
function commandHelp(name, c) {
  const command = commands[name];
  const lines = [`${c.bold("Usage")}  asecret ${command.usage} [options]`, "", `${command.summary}.`];
  if (command.about?.length) lines.push("", ...command.about);
  lines.push("", c.bold("Options"), ...optionLines({ ...(command.options ?? {}), ...GLOBAL }));
  return lines.join("\n");
}
