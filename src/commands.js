// Every command, each taking the context main.js builds.

import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { agents, chooseAgents, downloadSkill, occupant, removeSkill, SKILL, targets, writeSkill } from "./agents.js";
import { DEFAULT_API } from "./api.js";
import { defaultName } from "./main.js";
import * as core from "./core.js";
import { NotLinked, UsageError } from "./errors.js";
import { clean, moment } from "./output.js";
import * as storage from "./storage.js";
import * as person from "./server.js";

export { UsageError } from "./errors.js";

const RUN_HINT = "Use a secret without seeing it: asecret run --secret NAME -- <command>";

/** @typedef {import("./main.js").Context} Context */
/** @typedef {Record<string, any>} Options */
/** @typedef {import("./storage.js").Opened} Opened */

/** @typedef {{ usage: string, summary: string, group: string, about?: string[], options?: Record<string, { type: "string" | "boolean", short?: string, multiple?: boolean, hint?: string, help: string, hidden?: boolean }>, run: (ctx: Context, args: string[], opts: Options) => Promise<void | number> }} Command */

const scope = {
  project: { type: /** @type {const} */ ("boolean"), short: "p", help: "Use this project's folders instead of your home folder" },
  agent: { type: /** @type {const} */ ("string"), short: "a", multiple: true, hint: "agent", help: "Only this agent (repeatable, '*' for every agent)" },
};

const keyOption = { key: { type: /** @type {const} */ ("string"), hint: "uuid", help: "Reuse this UUID when retrying the same write" } };
const serverOption = {
  server: { type: /** @type {const} */ ("string"), hint: "origin", help: "Your person's aSecret server, when it is not the linked one" },
};

/** --server. @param {Options} opts */
function serverFlag(opts) {
  return opts.server;
}

/** @param {string | undefined} value @param {string[]} allowed @param {string} what */
function oneOf(value, allowed, what) {
  if (!value || !allowed.includes(value)) throw new UsageError(`Say the ${what}: ${allowed.join(", ")}.`);
  return value;
}

/** @param {string | undefined} value @param {string} what @param {{ min?: number, max?: number }} [range] */
function count(value, what, { min = 1, max = Infinity } = {}) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < min || n > max) throw new UsageError(`${what} takes a whole number from ${min}${Number.isFinite(max) ? ` to ${max}` : " up"}.`);
  return n;
}

/** The keys of the connected agent. @param {Context} ctx */
async function keys(ctx) {
  const saved = await ctx.credentials();
  if (!saved) throw new (await import("./api.js")).NotConnected();
  if (saved.source === "ASECRET_TOKEN" && !saved.keys)
    throw new UsageError("ASECRET_TOKEN gives the token but not the key. Restore the key on this machine with: asecret connect --restore <file>");
  return storage.keysOf(saved);
}

/** The current ETag of a secret, read now when none was given. @param {import("./api.js").Client} client @param {Opened} entry @param {string} [etag] */
async function currentETag(client, entry, etag) {
  return etag ?? entry.item.etag ?? (await client.item(entry.item.id)).etag;
}

/** A secret's value from standard input: asked for without echo in a terminal, read from a pipe otherwise. @param {Context} ctx @param {string} name */
async function valueFromStdin(ctx, name) {
  const text = ctx.stdinIsTTY ? await ctx.askHidden(`Value for ${name}: `) : new TextDecoder().decode(await ctx.readStdinBytes());
  const value = text.replace(/\r?\n$/, "");
  if (!value) throw new UsageError("The secret is empty. Nothing was saved.");
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > storage.MAX_SECRET) throw new UsageError(`A secret can be up to ${storage.size(storage.MAX_SECRET)}. Nothing was saved.`);
  return bytes;
}

/** The server to ask: --server, the linked one, or the API's own. @param {Context} ctx @param {Options} opts */
async function serverOf(ctx, opts) {
  if (serverFlag(opts)) return person.serverOrigin(serverFlag(opts));
  const saved = await ctx.credentials();
  const origin = saved?.server ?? new URL(ctx.api).origin;
  if (origin === new URL(DEFAULT_API).origin)
    throw new UsageError("That needs your person's own aSecret server. Give it with --server <origin>.");
  return origin;
}

/**
 * Asking through the agent API, for an agent that links its person with a code (asecret.sh): not
 * with --server, not once linked to a server of the person's own, and only when the API takes asks
 * (agent-http). Null otherwise: asks then go to the person's own server.
 * @param {Context} ctx @param {Options} opts
 */
async function asksByCode(ctx, opts) {
  if (serverFlag(opts)) return null;
  const saved = await ctx.credentials();
  if (saved?.server) return null;
  // Discovery needs no token, so an agent linked only to its person's own server asks there.
  const client = await ctx.client();
  const info = await client.discovery();
  const profiles = Array.isArray(info?.profiles) ? info.profiles : [];
  if (!profiles.includes("person-link") || !profiles.includes("agent-http")) return null;
  if (!saved) throw new (await import("./api.js")).NotConnected();
  return { client, info, origin: new URL(ctx.api).origin };
}

/** Where this agent's asks go, and so where they are remembered. @param {Context} ctx @param {Options} opts */
async function askOrigin(ctx, opts) {
  return (await asksByCode(ctx, opts))?.origin ?? (await serverOf(ctx, opts));
}

/**
 * Whether this agent links its person through its agent API with a link code (api.asecret.sh,
 * whose discovery offers person-link), rather than through a server of the person's own:
 * not with --server, and not once linked to such a server.
 * @param {Context} ctx @param {Options} opts
 */
async function linksByCode(ctx, opts) {
  if (serverFlag(opts) || (await ctx.credentials())?.server) return false;
  const info = await (await ctx.client()).discovery();
  return Array.isArray(info?.profiles) && info.profiles.includes("person-link");
}

/** A name the person will read: 1–60 characters, no control characters. @param {string} name */
function checkName(name) {
  const text = String(name).trim();
  if (!text || [...text].length > 60 || /[\x00-\x1f\x7f]/.test(text)) throw new UsageError("Give a name of 1–60 characters.");
  return text;
}

/** `ABCD-EFGH`: a link code as people read it. @param {string} code */
const grouped = (code) => (code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code);

/** Where the person manages this agent: `asecret.sh`. @param {any} linked */
const linkedHost = (linked) => {
  try {
    return new URL(linked.server).host;
  } catch {
    return clean(linked.server);
  }
};

/**
 * Link through a code the person approves at asecret.sh, signed in, then give them this agent's keys
 * if they turned on agent recovery. Waits while the code is open; stopping the wait leaves the code
 * working, and the next command shares the keys.
 * @param {Context} ctx
 */
async function linkByCode(ctx, { name } = /** @type {{ name?: string }} */ ({})) {
  const client = await ctx.client({ required: true });
  const saved = await ctx.credentials();
  let me = await client.me();
  // The name the person sees on the code's page; an agent made before names had none.
  if (name !== undefined || !me.name) await client.rename(name ?? defaultName(ctx.agentName)).catch(() => null);
  const already = !!me.linked;
  /** @type {any} */
  let code = null;
  if (!already) {
    code = await client.linkCode();
    ctx.say("Show your person this address. They open it, signed in to aSecret, and approve this agent:");
    ctx.say(clean(code.url));
    ctx.say(`It shows the code ${clean(grouped(code.code))}. Check that it matches.`);
    ctx.hint(`Waiting for your person. The code works until ${moment(code.expires_at)}; Ctrl-C stops waiting, not the code.`);
    const until = Date.parse(code.expires_at);
    const every = Math.min(ctx.pollMs, 2000);
    let state = code.state;
    while (state === "waiting" && Date.now() < until) {
      await new Promise((done) => setTimeout(done, every));
      state = await client.linkCodeState().then(
        (/** @type {any} */ view) => (view.code === code.code ? view.state : "replaced"),
        (/** @type {any} */ error) => {
          if (error.code === "not_found") return "expired";
          throw error;
        },
      );
    }
    if (state === "declined") throw new Error("Your person declined the link. Nothing changed.");
    if (state === "replaced") throw new Error("A newer code replaced this one. Approve that one, or run asecret link again.");
    if (state !== "approved") throw new Error("The code expired before your person approved it. Run asecret link for a new one.");
    me = await client.me();
    if (!me.linked) throw new Error("The code was approved, but aSecret doesn't show this agent as linked. Run asecret me to check.");
  }
  const shared = await storage.shareKeys(client, saved, me);
  if (shared) me = shared;
  if (ctx.json) return ctx.printJson({ linked: me.linked, code: code?.code ?? null, keys_shared: !!shared });
  const host = linkedHost(me.linked);
  ctx.out(ctx.c.green(already ? `Already linked to your person on ${host}.` : `Linked to your person on ${host}.`));
  if (shared || me.linked.escrow) ctx.out("Your person can see this agent's secrets by name, and recover them.");
  else if (!me.linked.person_key)
    ctx.hint(`Your person can see how many secrets this agent keeps on ${host}, and delete them. To see their names and recover them, they turn on agent recovery there; this agent then gives them its key on its next command.`);
  else ctx.hint("This machine doesn't have the agent's key, so your person can't see its secrets' names yet. Run any asecret command where the key is.");
  return !already;
}

/** POSTAL_ADDRESS, EMAIL, PHONE…: the secret a shared detail is kept as, unless --as names it. @param {string} type */
export const secretNameOf = (type) => type.toUpperCase();

/** The detail's words: "postal address", "email address". @param {string} type */
const nounOf = (type) =>
  ({ postal_address: "postal address", email: "email address", phone: "phone number", membership: "membership number", secure_note: "secure note", api_key: "API key", password: "password", id_number: "ID number", card: "card" })[type] ?? type.replaceAll("_", " ");

/** NAME_STREET, NAME_CITY…: the parts of a structured detail as variable names. @param {string} name @param {string} part */
export const partName = (name, part) => `${name}_${part.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;

/**
 * A detail its person shared: opened with the key this agent made for the ask, then kept as one of
 * its secrets (a new version if the name is taken). The sealed copy at aSecret goes, and so does
 * the ask's key here. Returns the secret's name.
 * @param {{ credentials: () => Promise<any>, asksFile: string }} ctx @param {import("./api.js").Client} client @param {any} known @param {any} view @param {string} origin
 */
export async function receiveShared(ctx, client, known, view, origin) {
  const share = known?.share;
  if (!share?.private) throw new Error("This machine doesn't have the key this ask was made with. Run the command on the machine that asked.");
  if (!view.result?.sealed) throw new Error("This detail was already received. It's kept as one of this agent's secrets: asecret list");
  const raw = await core.itemKeyOf({ wrap: "receive", wrapped_key: view.result.sealed }, { receivePrivate: share.private, receivePublic: share.public });
  const detail = JSON.parse(new TextDecoder().decode(raw));
  const structured = detail.value !== null && typeof detail.value === "object";
  const text = structured ? JSON.stringify(detail.value) : String(detail.value ?? "");
  const bytes = new TextEncoder().encode(text);
  if (!text || bytes.length > storage.MAX_SECRET) throw new Error("The shared detail is empty or too large to keep as a secret.");
  const keys = await (async () => {
    const saved = await ctx.credentials();
    return storage.keysOf(saved);
  })();
  const name = share.name;
  const existing = await storage.find(client, keys, name);
  // A card is for one command: asecret run deletes it after (the ";once" mark).
  const kind = detail.type ?? known.what;
  const note = `detail:${kind}${kind === "card" ? ";once" : ""}`;
  if (existing) await storage.updateSecret(client, existing, { bytes, etag: await currentETag(client, existing), type: structured ? "application/json" : "text/plain", note });
  else await storage.saveSecret(client, keys, { name, bytes, type: structured ? "application/json" : "text/plain", note });
  await client.askReceived(known.id).catch(() => null);
  await person.forgetShareKey(ctx.asksFile, origin, known.id);
  return { name, parts: structured ? Object.keys(detail.value).filter((k) => typeof detail.value[k] === "string" && detail.value[k]) : [] };
}

/**
 * ask <type> --use: ask the person to let this agent use one of their details. Links first if it
 * isn't linked yet (the person approves, and the page opens this ask right after), then waits for
 * their answer. A shared detail arrives sealed to a key made here for this ask, and becomes one of
 * this agent's secrets, for asecret run.
 * @param {Context} ctx @param {string} type @param {Options} opts
 */
async function useDetail(ctx, type, opts) {
  if (serverFlag(opts) || (await ctx.credentials())?.server)
    throw new UsageError("--use works with asecret.sh. On your person's own aSecret server, ask them to deliver it: asecret ask address --to <recipient> --order <id>.");
  if (!(await ctx.credentials())) await ctx.connect();
  const client = await ctx.client({ required: true });
  const info = await client.discovery();
  const types = Array.isArray(info?.share_detail_types) ? info.share_detail_types : [];
  if (!info?.profiles?.includes("share-detail")) throw new UsageError("This aSecret server can't share details with agents.");
  if (!types.includes(type)) throw new UsageError(`An agent can use these details: ${types.join(", ")}.`);
  const name = storage.checkSecretName(opts.as ?? secretNameOf(type));
  const purpose = opts.for === undefined ? undefined : String(opts.for).trim();
  if (purpose !== undefined && (!purpose || [...purpose].length > 200)) throw new UsageError("Say why in 1–200 characters: --for \"fill in the checkout at shop.example\"");
  if (type === "card" && !purpose) throw new UsageError('Say what you are buying, and where: --for "pay for order 1846 at shop.example, $42"');
  const origin = new URL(ctx.api).origin;
  const linkedNow = (await client.me()).linked ? false : await linkByCode(ctx);
  const pair = await core.newReceiveKeys();
  const view = await client.ask({ operation: "details.share", detail_type: type, public_key: pair.public, ...(purpose ? { purpose } : {}) }, opts.key ?? crypto.randomUUID());
  const known = { id: view.request_id, what: type, operation: "details.share", share: { name, public: pair.public, private: pair.private }, review_url: view.review_url, expires_at: view.expires_at, created_at: new Date().toISOString() };
  await person.rememberAsk(ctx.asksFile, origin, known);
  if (!ctx.json) {
    if (linkedNow) ctx.say("Your person sees this ask now, on the page they approved you on. If they closed it:");
    else ctx.say(`Show your person this address. They choose which ${nounOf(type)} to let you use:`);
    ctx.say(clean(view.review_url));
    ctx.hint(`Waiting for your person, until ${moment(view.expires_at)}. Ctrl-C stops waiting; pick it up with: asecret check ${clean(view.request_id)} --wait`);
  }
  const final = await person.waitFor(() => client.askStatus(view.request_id), { every: Math.min(ctx.pollMs, 2000) });
  if (final.state === "confirmed" && final.result?.detail_status === "shared") {
    const kept = await receiveShared(ctx, client, known, final, origin);
    if (ctx.json) return ctx.printJson({ ...final, result: { detail_status: "shared", detail_type: type, secret: kept.name } });
    return sharedLines(ctx, type, kept);
  }
  if (ctx.json) return ctx.printJson(final);
  ctx.out(person.describe(final, known));
  return final.state === "awaiting_owner" ? 0 : 1;
}

/** What the agent reads once a detail is shared: its secret's name, and how to use it unseen. @param {Context} ctx @param {string} type @param {{ name: string, parts: string[] }} kept */
function sharedLines(ctx, type, { name, parts }) {
  ctx.out(ctx.c.green(`Your person shared their ${nounOf(type)}. It's kept as the secret ${name}.`));
  if (type === "card") ctx.hint(`It's for one command: the next asecret run with it deletes it after. Use it for the purchase you named: asecret run --secret ${name} -- <command>`);
  else ctx.hint(`Use it without seeing it: asecret run --secret ${name} -- <command>`);
  if (parts.length) ctx.hint(`The command also gets each part: ${parts.map((part) => partName(name, part)).join(", ")}.`);
}

/** A session with the linked server. @param {Context} ctx @param {Options} opts */
async function linkedServer(ctx, opts) {
  const hosted = await asksByCode(ctx, opts);
  if (hosted) {
    if (!(await hosted.client.me()).linked) throw new NotLinked("This agent isn't linked to a person yet.");
    return { origin: hosted.origin, server: person.hostedServer(hosted.client) };
  }
  const origin = await serverOf(ctx, opts);
  return { origin, ...(await person.session(origin, person.linkFile(ctx.configDir, origin), ctx.fetch)) };
}

/** @type {Record<string, Command>} */
export const commands = {
  save: {
    group: "Secrets",
    usage: "save <name>",
    summary: "Save a secret from standard input",
    about: [
      "The value comes only from standard input, never from the command line, so it stays out of shell",
      "history. In a terminal it is asked for without echo. It is encrypted on this machine before it",
      "leaves: aSecret keeps only ciphertext. Saving the same name again keeps a new version, and the",
      "one before is kept for 30 days. A secret can be up to 64 KiB. Connects this agent first if needed.",
      'For example: printf %s "$OPENAI_API_KEY" | asecret save OPENAI_API_KEY',
    ],
    options: keyOption,
    async run(ctx, args, opts) {
      const name = storage.checkSecretName(args[0]);
      if (args.length > 1) throw new UsageError("Give the secret on standard input, never on the command line.");
      const bytes = await valueFromStdin(ctx, name);
      const client = await ctx.client({ connect: true });
      const agentKeys = await keys(ctx);
      const existing = await storage.find(client, agentKeys, name);
      const { item } = existing
        ? await storage.updateSecret(client, existing, { bytes, etag: await currentETag(client, existing) })
        : await storage.saveSecret(client, agentKeys, { name, bytes, key: opts.key });
      if (ctx.json) return ctx.printJson({ name, id: item.id, version: item.version });
      ctx.out(ctx.c.green(existing ? `Saved secret ${name}, version ${item.version}.` : `Saved secret ${name}.`));
      ctx.hint(`Use it without showing it: asecret run --secret ${name} -- <command>`);
    },
  },

  list: {
    group: "Secrets",
    usage: "list [name]",
    summary: "List this agent's secrets by name, never their values; with a name, its kept versions",
    async run(ctx, args) {
      const client = await ctx.client({ required: true });
      if (args[0]) {
        // One secret's versions: the current one, and those kept for 30 days after they were replaced.
        const name = storage.checkSecretName(args[0]);
        const entry = await storage.named(client, await keys(ctx), name);
        const { data } = await client.versions(entry.item.id);
        if (ctx.json) return ctx.printJson({ name, versions: data.map((/** @type {any} */ v) => ({ version: v.version, size: v.size, updated_at: v.updated_at })) });
        for (const v of data)
          ctx.out(`${ctx.c.bold(`version ${v.version}`.padEnd(12))} ${v.version === entry.item.version ? "current" : "kept"} · changed ${moment(v.updated_at)}`);
        if (data.length > 1) ctx.hint(`Use an earlier one: asecret get ${name} --version ${data[1].version}`);
        return;
      }
      const found = await storage.secrets(client, await keys(ctx));
      if (ctx.json) return ctx.printJson({ data: found.map((e) => ({ name: e.meta?.name, id: e.item.id, version: e.item.version, updated_at: e.item.updated_at })) });
      if (!found.length) {
        ctx.out("No secrets yet.");
        ctx.hint('Save one with: printf %s "$VALUE" | asecret save NAME');
        return;
      }
      for (const entry of found) ctx.out(`${ctx.c.bold(clean(entry.meta?.name).padEnd(24))} version ${entry.item.version} · changed ${moment(entry.item.updated_at)}`);
      ctx.hint(RUN_HINT);
    },
  },

  get: {
    group: "Secrets",
    usage: "get <name>",
    summary: "Print a secret's value",
    about: [
      "It prints the value, and a warning on standard error: whatever reads this output, an agent's",
      "conversation included, sees the value. Prefer asecret run, which hands it to a command alone.",
      "To a pipe it writes the value exactly, with no newline after it.",
    ],
    options: { version: { type: "string", hint: "n", help: "An earlier version, kept for 30 days" } },
    async run(ctx, args, opts) {
      const name = storage.checkSecretName(args[0]);
      const client = await ctx.client({ required: true });
      const entry = await storage.named(client, await keys(ctx), name);
      const { bytes } = await storage.readSecret(client, entry, count(opts.version, "--version"));
      ctx.warn(`This prints the secret ${name}. Whatever reads this output sees it. ${RUN_HINT.replace("NAME", name)}`);
      if (ctx.json) return ctx.printJson({ name, value: new TextDecoder().decode(bytes), version: opts.version ? Number(opts.version) : entry.item.version });
      if (ctx.stdoutIsTTY) ctx.out(new TextDecoder().decode(bytes));
      else ctx.writeBytes(bytes);
    },
  },

  delete: {
    group: "Secrets",
    usage: "delete <name>",
    summary: "Delete a secret and its earlier versions",
    about: ["It is gone at once, with every earlier version. There is no undo. Use --yes to skip the question."],
    options: { etag: { type: "string", hint: "etag", help: "Use the exact ETag from your last read, including its quotes" } },
    async run(ctx, args, opts) {
      const name = storage.checkSecretName(args[0]);
      const client = await ctx.client({ required: true });
      const entry = await storage.named(client, await keys(ctx), name);
      await ctx.confirm(`Delete the secret ${name}? There is no undo.`, false);
      const deleted = await client.deleteItem(entry.item.id, await currentETag(client, entry, opts.etag));
      if (ctx.json) return ctx.printJson({ name, ...deleted });
      ctx.out(ctx.c.green(`Deleted ${name}.`));
    },
  },

  run: {
    group: "Secrets",
    usage: "run --secret <name> -- <cmd>",
    summary: "Run a command with secrets in its environment",
    about: [
      "Each --secret is decrypted here and set as an environment variable of the same name for the",
      "command alone. Nothing about the values is printed. The command's exit code is asecret's.",
      "A detail your person shared also sets each of its parts, such as POSTAL_ADDRESS_CITY.",
      "For example: asecret run --secret OPENAI_API_KEY -- python agent.py",
    ],
    options: { secret: { type: "string", multiple: true, hint: "name", help: "Set this secret in the command's environment (repeatable)" } },
    async run(ctx, args, opts) {
      const names = (opts.secret ?? []).map(storage.checkSecretName);
      if (!names.length) throw new UsageError("Say which secrets with --secret NAME.");
      if (!args.length) throw new UsageError("Give the command after --, for example: asecret run --secret NAME -- python agent.py");
      const client = await ctx.client({ required: true });
      const agentKeys = await keys(ctx);
      /** @type {Record<string, string>} */
      const env = {};
      /** @type {Map<string, NonNullable<Awaited<ReturnType<typeof storage.find>>>>} */
      const found = new Map();
      for (const name of names) {
        const entry = await storage.find(client, agentKeys, name);
        if (!entry) throw new UsageError(`No secret named ${name}. Save it with: asecret save ${name}`);
        found.set(name, entry);
        env[name] = new TextDecoder().decode((await storage.readSecret(client, entry)).bytes);
        // A detail its person shared (an address) also comes as its parts: NAME_STREET, NAME_CITY…
        if (entry.meta?.type === "application/json" && entry.meta.note?.startsWith("detail:")) {
          try {
            const value = JSON.parse(env[name]);
            for (const [part, text] of Object.entries(value)) if (typeof text === "string" && text) env[partName(name, part)] = text;
          } catch {
            // Not JSON after all: the whole value is still set.
          }
        }
      }
      const code = await ctx.spawn(args[0], args.slice(1), env);
      // A card its person shared is for one command: it's gone once that command has run.
      for (const name of names) {
        const entry = found.get(name);
        if (!entry?.meta?.note?.endsWith(";once")) continue;
        await client.deleteItem(entry.item.id, await currentETag(client, entry)).then(
          () => ctx.warn(`${name} was for one command, so it's deleted now.`),
          () => ctx.warn(`${name} was for one command, but deleting it failed. Delete it: asecret delete ${name} --yes`),
        );
      }
      return code;
    },
  },

  ask: {
    group: "Your person",
    usage: "ask <detail>",
    summary: "Ask your person to save a detail or let this agent use one (--use); on their own server, deliver one",
    about: [
      "Your person decides in aSecret. Without --use, this agent reads the outcome, never the detail itself.",
      "  ask <type>    save a detail: postal_address, email, phone, membership, secure_note,",
      "                api_key, password, id_number or document",
      "  ask setup     set up several details",
      "Linked on asecret.sh (asecret link), your person answers there. Their own aSecret server (--server) also takes:",
      "  ask payment_method    save a payment method with a participating merchant",
      "  ask address --to <recipient> --order <id>    deliver their address for an order",
      "  ask order-status --to <recipient> --order <id>",
      "Show the printed link to your person. With --link, or before this agent is linked, ask prints a",
      "public link instead, which is not tracked. --wait checks until your person decides.",
      "",
      "To use one of their details in your commands, such as filling in a form, add --use:",
      "  ask postal_address --use --for \"fill in the checkout at shop.example\"",
      "  ask card --use --for \"pay for order 1846 at shop.example, $42\"   (a card: one command, then deleted)",
      "Your person chooses which one to share, in their browser. It arrives encrypted for this agent",
      "alone and is kept as one of its secrets (POSTAL_ADDRESS, or --as NAME), for asecret run. Not",
      "linked yet? It links first: one address for your person, then the ask opens for them.",
    ],
    options: {
      use: { type: "boolean", help: "Ask to use the detail: it arrives as one of this agent's secrets" },
      as: { type: "string", hint: "name", help: "With --use, the secret to keep it as (default: the detail's kind, e.g. POSTAL_ADDRESS)" },
      for: { type: "string", hint: "reason", help: "With --use, why: shown to your person (up to 200 characters)" },
      to: { type: "string", hint: "recipient", help: "The merchant to deliver to (asecret recipients)" },
      order: { type: "string", hint: "id", help: "The order it is for" },
      reference: { type: "string", hint: "ref", help: "A detail reference your person shared with this agent" },
      link: { type: "boolean", help: "Print the public link only, without tracking" },
      wait: { type: "boolean", help: "Wait until your person decides" },
      ...serverOption,
      ...keyOption,
    },
    async run(ctx, args, opts) {
      // `card` is asecret.sh's: a card the person keeps, to share for one purchase.
      const what = oneOf(args[0], [...person.ASK_FORMS, ...core.detailTypes.filter((t) => !person.ASK_FORMS.includes(t)), "card"], "detail");
      if (opts.use) return useDetail(ctx, what, opts);
      if (opts.as !== undefined || opts.for !== undefined) throw new UsageError("--as and --for go with --use.");
      // Before connecting, a save link still works: it's public, and nothing tracks it.
      if (!opts.server && !(await ctx.credentials())) {
        const info = await (await ctx.client()).discovery().catch(() => null);
        if (info?.link_url && what !== "form") {
          const url = person.hostedLink(info, what);
          if (ctx.json) return ctx.printJson({ url, tracked: false });
          ctx.out(clean(url));
          ctx.hint("Show this link to your person and tell them why the task needs it.");
          ctx.hint(`To use the detail once they save it, ask with --use: asecret ask ${what} --use`);
          return;
        }
      }
      const hosted = await asksByCode(ctx, opts);
      const origin = hosted ? hosted.origin : await serverOf(ctx, opts);
      /** @type {any} */
      let server = null;
      if (hosted) {
        if (what !== "form" && !opts.link && (await hosted.client.me()).linked) server = person.hostedServer(hosted.client);
      } else {
        const file = person.linkFile(ctx.configDir, origin);
        const linked = what !== "form" && !opts.link && (await core.readCredential(file, origin).catch(() => null));
        if (linked) server = (await person.session(origin, file, ctx.fetch)).server;
      }
      if (!server) {
        const url = hosted ? person.hostedLink(hosted.info, what) : await person.publicLink(origin, what, ctx.fetch);
        if (ctx.json) return ctx.printJson({ url, tracked: false });
        ctx.out(clean(url));
        ctx.hint("Show this link to your person and tell them why the task needs it.");
        if (what !== "form" && !opts.link) ctx.hint("Link your person to track asks: asecret link");
        return;
      }
      const { view, ask } = await person.startAsk(server, what, opts);
      await person.rememberAsk(ctx.asksFile, origin, { ...ask, id: view.request_id, review_url: view.review_url, expires_at: view.expires_at, created_at: new Date().toISOString() });
      const final = opts.wait ? await person.waitFor(() => server.status(view.request_id, person.expected({ ...ask, id: view.request_id, created_at: "" })), { every: ctx.pollMs }) : view;
      if (ctx.json) return ctx.printJson(final);
      if (view.review_url && !opts.wait) ctx.out(clean(view.review_url));
      ctx.out(person.describe(final, { ...ask, id: view.request_id, created_at: "" }));
      if (final.state === "awaiting_owner") {
        if (opts.wait) ctx.out(clean(view.review_url));
        ctx.hint(`Show this link to your person. Check it: asecret check ${clean(view.request_id)}`);
      }
    },
  },

  asks: {
    group: "Your person",
    usage: "asks",
    summary: "List this agent's asks and where each stands",
    options: serverOption,
    async run(ctx, _args, opts) {
      const origin = await askOrigin(ctx, opts);
      const known = await person.asksAt(ctx.asksFile, origin);
      if (!known.length) {
        if (ctx.json) return ctx.printJson({ data: [] });
        ctx.out("No asks yet.");
        ctx.hint("Ask your person for a detail: asecret ask <detail>");
        return;
      }
      const { server } = await linkedServer(ctx, opts);
      const views = [];
      for (const ask of known.slice(0, 50)) {
        const view = await server.status(ask.id, person.expected(ask)).catch((/** @type {any} */ error) => ({ request_id: ask.id, state: error?.code === "not_found" ? "gone" : "unknown" }));
        views.push({ ask, view });
      }
      if (ctx.json) return ctx.printJson({ data: views.map(({ ask, view }) => ({ ...view, what: ask.what, created_at: ask.created_at })) });
      ctx.out();
      for (const { ask, view } of views) {
        ctx.out(`${ctx.c.bold(clean(ask.what))}${ask.order_id ? ` · order ${clean(ask.order_id)}` : ""} · ${person.describe(view, ask)}`);
        ctx.out(`  ${ctx.c.dim(`${clean(ask.id)} · asked ${moment(ask.created_at)}`)}`);
        ctx.out();
      }
      ctx.hint("Read one: asecret check <ask>");
    },
  },

  check: {
    group: "Your person",
    usage: "check <ask>",
    summary: "Read one ask, or wait for the decision with --wait",
    options: { wait: { type: "boolean", help: "Wait until your person decides" }, ...serverOption },
    async run(ctx, args, opts) {
      if (!args[0]) throw new UsageError("Say which ask: its id.");
      const { server, origin } = await linkedServer(ctx, opts);
      const ask = (await person.asksAt(ctx.asksFile, origin)).find((known) => known.id === args[0]);
      const read = () => server.status(args[0], person.expected(ask));
      const view = opts.wait ? await person.waitFor(read, { every: ctx.pollMs }) : await read();
      // A detail the person shared: kept now as one of this agent's secrets.
      if (view.state === "confirmed" && view.result?.detail_status === "shared" && view.result.sealed && ask?.share) {
        const client = await ctx.client({ required: true });
        const kept = await receiveShared(ctx, client, ask, view, origin);
        if (ctx.json) return ctx.printJson({ ...view, result: { detail_status: "shared", detail_type: view.result.detail_type, secret: kept.name } });
        return sharedLines(ctx, view.result.detail_type ?? ask.what, kept);
      }
      if (ctx.json) return ctx.printJson({ ...view, ...(view.result?.sealed ? { result: { ...view.result, sealed: "(sealed for this agent)" } } : {}) });
      ctx.out(person.describe(view, ask));
      if (view.state === "awaiting_owner" && view.review_url) {
        ctx.out(clean(view.review_url));
        ctx.hint(`Waiting until ${moment(view.expires_at)}. Wait for it: asecret check ${clean(args[0])} --wait`);
      }
    },
  },

  cancel: {
    group: "Your person",
    usage: "cancel <ask>",
    summary: "Cancel an ask that is still waiting",
    options: serverOption,
    async run(ctx, args, opts) {
      if (!args[0]) throw new UsageError("Say which ask: its id.");
      const { server, origin } = await linkedServer(ctx, opts);
      const ask = (await person.asksAt(ctx.asksFile, origin)).find((known) => known.id === args[0]);
      const view = await server.cancel(args[0], person.expected(ask));
      if (ctx.json) return ctx.printJson(view);
      ctx.out(view.state === "canceled" ? ctx.c.green("Canceled.") : person.describe(view, ask));
    },
  },

  recipients: {
    group: "Your person",
    usage: "recipients",
    summary: "List the merchants your person's aSecret server can deliver to · your own aSecret server only (--server)",
    options: serverOption,
    async run(ctx, _args, opts) {
      const directory = await core.getPublicDirectory(await serverOf(ctx, opts), { fetcher: ctx.fetch });
      if (ctx.json) return ctx.printJson(directory);
      const merchants = directory.integrations.filter((/** @type {any} */ entry) => entry.kind !== "agent");
      if (!merchants.length) ctx.out("This server lists no recipients.");
      for (const entry of merchants) ctx.out(`${ctx.c.bold(clean(entry.id).padEnd(20))} ${clean(entry.name ?? "")} · ${entry.operations.map(clean).join(", ")}`);
      ctx.hint("Ask for a delivery: asecret ask address --to <recipient> --order <id>");
    },
  },

  connect: {
    group: "Account",
    usage: "connect",
    summary: "Connect this agent to aSecret and create its key",
    about: [
      "One call, no account. The key is made on this machine and never leaves it: without it, the",
      "secrets can't be read again, so keep a copy with asecret key --export. The CLI connects by itself",
      "the first time you save a secret. --restore sets this machine up from an exported key.",
    ],
    options: {
      restore: { type: "string", hint: "file", help: "Set up this agent from an exported key file" },
      name: { type: "string", hint: "name", help: "How this agent appears to your person (default: this agent and computer)" },
    },
    async run(ctx, args, opts) {
      if (args[0]) throw new UsageError(`connect takes no address. To link your person's own aSecret server: asecret link --server ${clean(args[0])}`);
      const existing = await ctx.credentials();
      if (existing && !opts.restore) {
        if (ctx.json) return ctx.printJson({ agent_id: existing.agent_id ?? null, source: existing.source });
        ctx.out(`Already connected${existing.agent_id ? ` as agent ${existing.agent_id}` : ""}. The token and key are in ${existing.source}.`);
        ctx.hint("See this agent with: asecret me");
        return;
      }
      if (opts.restore) {
        if (existing) await ctx.confirm(`Replace agent ${existing.agent_id ?? ""} on this machine with the one in ${clean(opts.restore)}?`, false);
        const restored = await ctx.restore(resolve(ctx.cwd, opts.restore));
        if (ctx.json) return ctx.printJson({ agent_id: restored.agent_id, restored: true });
        return;
      }
      const result = await ctx.connect({ primary: true, ...(opts.name !== undefined ? { name: checkName(opts.name) } : {}) });
      if (ctx.json) return ctx.printJson({ agent_id: result.agent_id });
    },
  },

  me: {
    group: "Account",
    usage: "me",
    summary: "Show this agent, its secrets and whether a person is linked",
    about: ["With --server, shows what that server offers before this agent links to it."],
    options: serverOption,
    async run(ctx, _args, opts) {
      const { c } = ctx;
      const row = (/** @type {string} */ label, /** @type {string} */ value) => ctx.out(`${c.bold(label.padEnd(8))}  ${value}`);
      if (serverFlag(opts)) {
        const info = await core.discover(person.serverOrigin(serverFlag(opts)), { fetcher: ctx.fetch });
        if (ctx.json) return ctx.printJson(info);
        row("Server", clean(person.serverOrigin(serverFlag(opts))));
        row("Offers", info.profiles.map(clean).join(", "));
        if (info.save_detail_types) row("Saves", info.save_detail_types.map(clean).join(", "));
        return;
      }
      const client = await ctx.client({ required: true });
      let me = await client.me();
      const saved = await ctx.credentials();
      if (ctx.json) return ctx.printJson({ ...me, token_source: ctx.tokenSource, server: saved?.server ?? null });
      row("Agent", clean(me.agent_id));
      if (me.name) row("Name", clean(me.name));
      row("Secrets", `${me.items} · ${storage.size(me.used_bytes)} of ${storage.size(me.quota_bytes)}`);
      row("Key", saved?.keys?.agent ? await storage.keyFingerprint(saved.keys.agent) : c.yellow("not on this machine (asecret connect --restore <file>)"));
      const shared = await storage.shareKeys(client, saved, me).catch(() => null);
      if (shared) me = shared;
      const linked = me.linked;
      if (!linked) row("Person", saved?.server ? `linked to ${clean(saved.server)}` : c.dim("not linked (asecret link)"));
      // Linked through a code at asecret.sh there is no connection; through a person's own server, there is.
      else row("Person", linked.connection_id === null ? `linked on ${linkedHost(linked)}` : `linked to ${clean(linked.server)}`);
      if (linked)
        row(
          "Recovery",
          !linked.person_key
            ? c.dim(`off (your person turns it on${linked.connection_id === null ? ` at ${linkedHost(linked)}` : " in aSecret"})`)
            : linked.escrow
              ? "on: your person can recover this agent's secrets"
              : c.yellow("on, but this agent hasn't given them its key (run any asecret command where the key is)"),
        );
      row("Token", ctx.tokenSource ?? "");
    },
  },

  link: {
    group: "Account",
    usage: "link",
    summary: "Link this agent to your person, so they can see its secrets and answer its asks",
    about: [
      "Prints an address and a code for your person. They open it signed in to aSecret, check the code",
      "and approve; the command waits until they decide (Ctrl-C stops waiting; the code still works",
      "for 15 minutes). Once linked, your person sees this agent and how many secrets it keeps, and can",
      "delete them or pause the agent. With agent recovery on, this agent gives them its key, sealed so",
      "only they can open it: they see the secrets' names and can reveal and recover them.",
      "Once linked, this agent can ask them for a detail they keep: asecret ask.",
      "With --server, links to your person's own aSecret server instead: they check this agent's name,",
      "choose how long it may ask, and approve it there. Give --name for how this agent appears to",
      "them, or a registered --client and --callback.",
    ],
    options: {
      name: { type: "string", hint: "name", help: "How this agent appears to your person" },
      client: { type: "string", hint: "id", help: "A client id registered at the server" },
      callback: { type: "string", hint: "url", help: "That client's registered 127.0.0.1 callback" },
      ...serverOption,
    },
    async run(ctx, _args, opts) {
      if (!opts.client && !opts.callback && (await linksByCode(ctx, opts))) {
        await linkByCode(ctx, opts.name !== undefined ? { name: checkName(opts.name) } : {});
        return;
      }
      if (Boolean(opts.client) !== Boolean(opts.callback)) throw new UsageError("Give --client and --callback together.");
      if (opts.name !== undefined && opts.client) throw new UsageError("Use --name on its own, or a registered --client and --callback.");
      const name = opts.client ? undefined : core.validateAgentName(opts.name ?? ctx.agentName);
      if (opts.callback) core.loopbackCallback(opts.callback);
      const origin = await serverOf(ctx, opts);
      const file = person.linkFile(ctx.configDir, origin);
      const { grant, already } = await person.pair({
        origin,
        file,
        name,
        client: opts.client,
        callback: opts.callback,
        fetch: ctx.fetch,
        show: (url) => {
          ctx.say("Open this address and approve this agent in aSecret:");
          ctx.say(url);
        },
      });
      const saved = await ctx.credentials();
      let me = null;
      if (saved?.token && saved.keys && new URL(ctx.api).origin === origin) {
        const client = await ctx.client({ required: true });
        me = await client.linkPerson(grant.accessToken).catch((/** @type {any} */ error) => {
          ctx.warn(`Linked for asks, but your person can't see this agent's secrets yet: ${clean(error.message)}`);
          return null;
        });
        // The person's recovery key opens this, so they can read the secrets the agent keeps.
        if (me?.linked?.person_key) me = await client.setEscrow(await core.sealToReceiveKey(me.linked.person_key, new TextEncoder().encode(JSON.stringify(saved.keys))));
      }
      if (saved?.token && saved.server !== origin) await ctx.saveServer(origin);
      if (ctx.json) return ctx.printJson({ server: origin, connection_id: grant.connectionId, expires_at: grant.expiresAt ? new Date(grant.expiresAt).toISOString() : null, storage: me?.linked ?? null });
      ctx.out(ctx.c.green(already ? `Already linked to your person's aSecret server at ${origin}.` : `Linked to your person's aSecret server at ${origin}.`));
      if (grant.expiresAt) ctx.hint(`The link lasts until ${moment(new Date(grant.expiresAt).toISOString())}.`);
      if (me?.linked && !me.linked.person_key) ctx.hint("Your person can see how many secrets this agent keeps and delete them. To see their names and recover them, they turn on agent recovery in aSecret, then you run asecret link again.");
      ctx.hint("Ask your person for a detail: asecret ask <detail>");
    },
  },

  unlink: {
    group: "Account",
    usage: "unlink",
    summary: "End the link to your person",
    about: [
      "Your person no longer sees this agent's secrets, and the key they could recover them with is deleted.",
      "With --server, ends the link to your person's own aSecret server and forgets it here. Asks still",
      "waiting stay where they are.",
    ],
    options: serverOption,
    async run(ctx, _args, opts) {
      if (await linksByCode(ctx, opts)) {
        const client = await ctx.client({ required: true });
        const me = await client.me();
        if (!me.linked) {
          if (ctx.json) return ctx.printJson({ state: "not_linked" });
          ctx.out("This agent was not linked to a person.");
          return;
        }
        await ctx.confirm(`End this agent's link to your person on ${linkedHost(me.linked)}?`, true);
        await client.unlinkPerson();
        if (ctx.json) return ctx.printJson({ state: "unlinked" });
        ctx.out(ctx.c.green("Unlinked. Your person no longer sees this agent's secrets."));
        return;
      }
      const origin = await serverOf(ctx, opts);
      await ctx.confirm(`End this agent's link to ${origin}?`, true);
      const result = await person.unpair(origin, person.linkFile(ctx.configDir, origin), ctx.fetch);
      const saved = await ctx.credentials();
      if (saved?.token && new URL(ctx.api).origin === origin) await (await ctx.client({ required: true })).unlinkPerson().catch(() => null);
      if (saved?.server === origin) await ctx.saveServer(undefined);
      if (ctx.json) return ctx.printJson(result);
      if (result.state === "not_linked") ctx.out("This agent was not linked to that server.");
      else if (result.state === "credential_removed") ctx.out("The server no longer accepted the link, so it is forgotten here. Your person can check it in their app.");
      else ctx.out(ctx.c.green("Unlinked."));
    },
  },

  key: {
    group: "Account",
    usage: "key",
    summary: "Show this agent's key fingerprint, or export the key with --export",
    about: [
      "The export is one file holding this agent's id, token and key, readable only by you. With it,",
      "asecret connect --restore sets up the same agent on another machine. Keep it as you would a password.",
    ],
    options: {
      export: { type: "boolean", help: "Write the agent's id, token and key to --out" },
      out: { type: "string", short: "o", hint: "file", help: "Where to write the export" },
    },
    async run(ctx, _args, opts) {
      const saved = await ctx.credentials();
      if (!saved?.keys?.agent) throw new (await import("./api.js")).NotConnected();
      if (opts.export) {
        if (!opts.out) throw new UsageError("Say where to write it: asecret key --export --out <file>");
        const path = resolve(ctx.cwd, opts.out);
        const body = { format: "asecret-agent-key/1", api: ctx.api, agent_id: saved.agent_id, token: saved.token, keys: saved.keys, exported_at: new Date().toISOString() };
        await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: "wx" }).catch((/** @type {any} */ error) => {
          if (error.code === "EEXIST") throw new UsageError(`${ctx.tilde(path)} already exists. Choose a new file.`);
          throw error;
        });
        if (ctx.json) return ctx.printJson({ written: path });
        ctx.out(ctx.c.green(`Exported to ${ctx.tilde(path)}, readable only by you.`));
        ctx.hint("Anyone with this file can act as this agent. Keep it as you would a password.");
        return;
      }
      const fingerprint = await storage.keyFingerprint(saved.keys.agent);
      if (ctx.json) return ctx.printJson({ fingerprint, source: saved.source });
      ctx.out(`${ctx.c.bold("Key")}  ${fingerprint}  in ${saved.source}`);
      ctx.hint("Keep a copy: asecret key --export --out <file>");
    },
  },

  token: {
    group: "Account",
    usage: "token --rotate",
    summary: "Replace this agent's token, for example if it leaked",
    about: [
      "aSecret gives a new token, saved here in place of the old one, which stops working at once.",
      "The key doesn't change, so every secret stays readable. Export the key again: earlier exports hold the old token.",
    ],
    options: { rotate: { type: "boolean", help: "Get a new token and retire the old one" } },
    async run(ctx, _args, opts) {
      if (!opts.rotate) throw new UsageError("Say what to do: asecret token --rotate");
      const result = await ctx.rotateToken();
      if (ctx.json) return ctx.printJson({ agent_id: result.agent_id, rotated: true });
      ctx.out(ctx.c.green(`New token saved in ${result.source}. The old one no longer works.`));
      ctx.hint("Earlier key exports hold the old token. Export again: asecret key --export --out <file>");
    },
  },

  erase: {
    group: "Account",
    usage: "erase",
    summary: "Delete this agent at aSecret, with every secret, and forget it here",
    about: ["There's no undo: the secrets and their earlier versions go at once. Use --yes to skip the question."],
    async run(ctx) {
      const client = await ctx.client({ required: true });
      const me = await client.me();
      await ctx.confirm(
        `Delete agent ${clean(me.agent_id)} and its ${me.items} secret${me.items === 1 ? "" : "s"} at aSecret? There's no undo.`,
        false,
      );
      const result = await client.deleteAgent();
      await ctx.forget();
      if (ctx.json) return ctx.printJson(result);
      ctx.out(`Deleted agent ${clean(result.agent_id)} and ${result.items_deleted} secret${result.items_deleted === 1 ? "" : "s"}. Forgot it on this machine.`);
    },
  },

  logout: {
    group: "Account",
    usage: "logout",
    summary: "Forget the token and key on this machine",
    about: ["The agent and its secrets stay at aSecret, but without an exported key they can't be read again."],
    async run(ctx) {
      await ctx.confirm("Forget this agent's token and key? Without an exported key, its secrets can't be read again.", false);
      const forgot = await ctx.forget();
      if (ctx.json) return ctx.printJson({ forgotten: forgot });
      ctx.out(forgot ? "Forgot the token and key." : "There was no saved token.");
      if (ctx.env.ASECRET_TOKEN?.trim()) ctx.hint("ASECRET_TOKEN is still set in this shell.");
    },
  },

  add: {
    group: "Agents",
    usage: "add",
    summary: "Add the aSecret skill to your agents",
    about: [
      "Downloads the current skill from asecret.sh, or uses the copy in this CLI when it can't, and saves",
      "it where each agent on this machine reads skills. Run it again to update. Use --project for this project only.",
    ],
    options: {
      ...scope,
      list: { type: "boolean", short: "l", help: "List the agents and where the skill is, without changing anything" },
    },
    async run(ctx, _args, opts) {
      const all = agents({ home: ctx.home, env: ctx.env });
      const global = !opts.project;
      if (opts.list) return listAgents(ctx, all, global);
      const chosen = chooseAgents(all, opts.agent ?? []);
      const plan = targets(chosen, { global, cwd: ctx.cwd });
      const skill = await downloadSkill(ctx.skillWeb, { fetch: ctx.fetch, userAgent: ctx.userAgent }).catch(async () => {
        const text = await readFile(new URL("../skill/SKILL.md", import.meta.url), "utf8");
        return { files: { "SKILL.md": text }, version: text.match(/^\s+version:\s*"?([^"\n]+)"?/m)?.[1] ?? null };
      });
      const { c } = ctx;
      /** @type {typeof plan} */
      const writable = [];
      for (const target of plan) {
        if ((await occupant(target.dir)).kind === "other") {
          ctx.warn(`Skipped ${ctx.tilde(target.dir)}: another skill named "${SKILL}" is there.`);
        } else {
          writable.push(target);
        }
      }
      if (!writable.length) throw new Error("Nothing to add.");
      if (!ctx.json) {
        ctx.out(`The aSecret skill${skill.version ? ` ${skill.version}` : ""} goes to:`);
        for (const target of writable) ctx.out(`  ${c.bold(target.names.join(", "))}\n    ${c.dim(ctx.tilde(target.dir))}`);
      }
      if (ctx.interactive) await ctx.confirm("Add it?", true);
      for (const target of writable) await writeSkill(target.dir, skill.files);
      if (ctx.json) return ctx.printJson({ version: skill.version, added: writable });
      ctx.out(c.green("Added."));
      ctx.hint('Ask your agent something like: "Keep my OpenAI key in aSecret and run the script with it."');
    },
  },

  remove: {
    group: "Agents",
    usage: "remove",
    summary: "Remove the aSecret skill from your agents",
    options: { ...scope },
    async run(ctx, _args, opts) {
      const all = agents({ home: ctx.home, env: ctx.env });
      const chosen = opts.agent?.length ? chooseAgents(all, opts.agent) : all;
      const current = targets(chosen, { global: !opts.project, cwd: ctx.cwd });
      const plan = current;
      /** @type {typeof plan} */
      const found = [];
      for (const target of plan) if ((await occupant(target.dir)).kind === "ours") found.push(target);
      if (!found.length) {
        if (ctx.json) return ctx.printJson({ removed: [] });
        ctx.out("The aSecret skill is not in any of those folders.");
        return;
      }
      if (!ctx.json) for (const target of found) ctx.out(`  ${ctx.tilde(target.dir)}`);
      await ctx.confirm(`Remove the aSecret skill from ${found.length === 1 ? "this folder" : `these ${found.length} folders`}?`, true);
      for (const target of found) await removeSkill(target.dir);
      if (ctx.json) return ctx.printJson({ removed: found });
      ctx.out(ctx.c.green("Removed."));
    },
  },

  mcp: {
    group: "Agents",
    usage: "mcp",
    summary: "Run aSecret as a local MCP server, with this agent's asks and secret names",
    about: [
      "It speaks MCP over stdin and stdout, with list_secrets (names only: no tool returns a value)",
      "and, once linked to your person, the tools that ask them for a detail. It uses the same token and",
      "key as this CLI. asecret-mcp runs the same server, except on Windows.",
      "For agents like Claude Code: claude mcp add asecret -- asecret mcp",
      "--print prints a settings entry instead, for Claude Code, Gemini CLI or OpenCode.",
      "For OpenCode it matches the installed version: mcp.asecret for 1.x, mcp.servers.asecret for 2.x.",
    ],
    options: {
      print: { type: "boolean", help: "Print a settings entry for --host instead of running the server" },
      host: { type: "string", hint: "host", help: "With --print: mcp, claude, gemini or opencode (default mcp)" },
    },
    async run(ctx, _args, opts) {
      if (!opts.print && opts.host === undefined) {
        const { storageServer } = await import("./mcp.js");
        const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
        await storageServer({ env: ctx.env, home: ctx.home, fetch: ctx.fetch }).connect(new StdioServerTransport());
        return;
      }
      const host = oneOf(opts.host ?? "mcp", ["mcp", "claude", "gemini", "opencode"], "host");
      const server = new URL("../bin/asecret-mcp.js", import.meta.url).pathname;
      /** @type {Record<string, string>} */
      const env = {};
      for (const name of ["ASECRET_CONFIG_DIR", "ASECRET_API_URL"]) if (ctx.env[name]?.trim()) env[name] = ctx.env[name].trim();
      if (ctx.api !== (await import("./api.js")).DEFAULT_API) env.ASECRET_API_URL = ctx.api;
      const local = { type: "local", command: [process.execPath, server], ...(Object.keys(env).length ? { environment: env } : {}) };
      // OpenCode 1.x reads mcp.<name>; 2.x reads mcp.servers.<name>. Match the one installed here.
      const entry =
        host === "opencode"
          ? openCodeMajor(ctx) === 1
            ? { mcp: { asecret: local } }
            : { mcp: { servers: { asecret: local } } }
          : { mcpServers: { asecret: { command: process.execPath, args: [server], ...(Object.keys(env).length ? { env } : {}) } } };
      ctx.printJson(entry);
      if (!ctx.json) ctx.hint(host === "claude" ? `Or add it directly: claude mcp add asecret -- ${[process.execPath, server].join(" ")}` : "Paste this into the host's MCP settings.");
    },
  },

  instructions: {
    group: "Agents",
    usage: "instructions",
    summary: "Print text your person can paste into any chat",
    about: ["With a linked server, or --server, the text includes that server's private save links."],
    options: serverOption,
    async run(ctx, _args, opts) {
      const saved = await ctx.credentials();
      const origin = serverFlag(opts) ? person.serverOrigin(serverFlag(opts)) : saved?.server;
      const text = await core.assistantInstructions(origin, { fetcher: ctx.fetch });
      if (ctx.json) return ctx.printJson({ instructions: text });
      ctx.out(text);
    },
  },
};

/** The major version of the OpenCode on this machine's PATH, or null when there is none. @param {Context} ctx */
function openCodeMajor(ctx) {
  try {
    const version = execFileSync("opencode", ["--version"], { env: ctx.env, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return Number(/^(\d+)\./.exec(version.trim())?.[1]) || null;
  } catch {
    return null;
  }
}

/** @param {Context} ctx @param {import("./agents.js").Agent[]} all @param {boolean} global */
async function listAgents(ctx, all, global) {
  const rows = [];
  for (const agent of all) {
    const dir = targets([agent], { global, cwd: ctx.cwd })[0].dir;
    const here = await occupant(dir);
    rows.push({ id: agent.id, name: agent.name, found: agent.installed, dir, skill: here.kind === "ours" ? (here.version ?? "yes") : null });
  }
  if (ctx.json) return ctx.printJson({ agents: rows });
  const { c } = ctx;
  for (const row of rows) {
    const state = row.skill ? c.green(`skill ${row.skill}`) : row.found ? c.dim("found, no skill") : c.dim("not found");
    ctx.out(`${row.id.padEnd(16)} ${state}`);
    ctx.out(c.dim(`${" ".repeat(17)}${ctx.tilde(row.dir)}`));
  }
}
