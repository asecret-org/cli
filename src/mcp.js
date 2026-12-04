// asecret-mcp: a local MCP server for this agent, using the same token and key as the CLI. It lists
// the agent's secrets by name and never returns a value: an agent must not read a secret into its
// conversation, so it uses one through `asecret run`. Asks to the agent's person are offered too once
// it is linked: at asecret.sh, or to their own aSecret server.

import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { ApiError, createClient, DEFAULT_API } from "./api.js";
import { configDir, credentialsFile, loadCredentials, setting } from "./config.js";
import * as core from "./core.js";
import { partName, receiveShared, secretNameOf } from "./commands.js";
import { defaultName, detectAgent, userAgent, VERSION } from "./main.js";
import { UsageError } from "./errors.js";
import { clean } from "./output.js";
import { promptSecret } from "./secret-popup.js";
import * as storage from "./storage.js";
import * as person from "./server.js";

/** The agent host's name for a default agent name: "Claude Code". @param {NodeJS.ProcessEnv} env */
const AGENT_NAMES_FALLBACK = (env) => {
  const agent = detectAgent(env);
  return agent ? agent.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "My agent";
};

/** @param {unknown} value */
const reply = (value) => ({ content: [{ type: /** @type {const} */ ("text"), text: typeof value === "string" ? value : JSON.stringify(value) }] });
/** @param {string} message */
const refuse = (message) => ({ isError: true, content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify({ error: message }) }] });

/** Keep each field on its own line in the native request window. @param {string} text */
const singleLine = (text) => clean(text).replace(/\s+/gu, " ").trim();

/** @param {{ env?: NodeJS.ProcessEnv, home?: string, fetch?: typeof fetch, platform?: string, promptSecret?: typeof promptSecret }} [io] */
export function storageServer({ env = process.env, home = homedir(), fetch: send = globalThis.fetch, platform = process.platform, promptSecret: prompt = promptSecret } = {}) {
  const api = (setting(env, "API_URL") || DEFAULT_API).replace(/\/+$/, "");
  const dir = configDir(env, home);
  const agent = userAgent(env);
  const mcp = new McpServer({ name: "asecret", version: VERSION });
  /** Requests for the same agent and name take turns checking and saving. @type {Map<string, Promise<void>>} */
  const requests = new Map();

  async function session() {
    const saved = await loadCredentials(credentialsFile(env, home), api);
    const token = setting(env, "TOKEN") || saved?.token;
    if (!token || !saved?.keys) throw new Error("This agent is not connected on this machine. Run asecret connect in a terminal first.");
    return { client: createClient({ base: api, token, userAgent: agent, fetch: send, indexRoot: credentialsFile(env, home) + ".names" }), keys: storage.keysOf(saved), saved };
  }

  /** @param {(s: Awaited<ReturnType<typeof session>>) => Promise<any>} work */
  const run = async (work) => {
    try {
      return await work(await session());
    } catch (error) {
      return refuse(/** @type {Error} */ (error).message);
    }
  };

  mcp.registerTool(
    "request_secret",
    {
      description: "Make a named secret available for this agent. If it is missing, open a masked window on the user's Mac showing the agent name and purpose. Returns only already_available, saved, or canceled. On canceled, stop asking. Use a saved secret with asecret run --secret NAME -- <command>.",
      inputSchema: z.strictObject({
        name: z.string().min(1).max(128).describe("Environment variable name, e.g. GITHUB_TOKEN"),
        purpose: z.string().trim().min(1).max(200).describe("What you need the credential to do, e.g. publish the release you requested. Never include the credential."),
      }),
      annotations: { destructiveHint: false },
    },
    ({ name, purpose }, { mcpReq }) => run(async ({ client, keys, saved }) => {
      storage.checkSecretName(name);
      const reason = singleLine(purpose);
      if (!reason) return refuse("Give a purpose to show in the aSecret window.");
      const me = await client.me();
      if (me.agent_id !== saved.agent_id) return refuse("The active token belongs to a different agent. Select the matching aSecret configuration.");
      const id = JSON.stringify([saved.agent_id, name]);
      const previous = requests.get(id) ?? Promise.resolve();
      const signal = mcpReq.signal;
      const result = previous.then(async () => {
        if (signal.aborted) return "canceled";
        if (await storage.find(client, keys, name)) return "already_available";
        if (platform !== "darwin" || env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT)
          throw new UsageError(`A local Mac session is needed for the window. Ask your user to run asecret save ${name} in their terminal, then retry.`);
        if (signal.aborted) return "canceled";
        const value = await prompt(name, new URL(api).origin, { agent: singleLine(me.name).slice(0, 120) || me.agent_id, purpose: reason, signal });
        if (value === null || signal.aborted) return "canceled";
        const bytes = storage.secretBytes(value);
        // The person might have saved it from another terminal while this window was open.
        if (await storage.find(client, keys, name)) return "already_available";
        if (signal.aborted) return "canceled";
        await storage.saveSecret(client, keys, { name, bytes });
        return "saved";
      });
      const done = result.then(() => {}, () => {});
      requests.set(id, done);
      try {
        return reply({ state: await result });
      } finally {
        if (requests.get(id) === done) requests.delete(id);
      }
    }),
  );

  mcp.registerTool(
    "list_secrets",
    {
      description:
        "List the names of the secrets this agent keeps in aSecret. No tool returns a value: to use one, run a command with it in its environment, `asecret run --secret NAME -- <command>`, so the value never enters the conversation.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true },
    },
    () =>
      run(async ({ client, keys }) => {
        const names = (await storage.secrets(client, keys)).map((entry) => entry.meta?.name);
        return reply({ names, use: "asecret run --secret NAME -- <command>" });
      }),
  );

  // Asks to the person's aSecret server, through the same tools the server's MCP adapter offers.
  async function linked() {
    const saved = await loadCredentials(credentialsFile(env, home), api);
    const origin = saved?.server ?? new URL(api).origin;
    return { origin, file: person.linkFile(dir, origin) };
  }
  /** @param {(server: any) => Promise<any>} action */
  async function use(action) {
    try {
      // Linked by code on asecret.sh: asks go through the storage API, with this agent's token.
      const saved = await loadCredentials(credentialsFile(env, home), api);
      if (!saved?.server) {
        const { client } = await session();
        const profiles = (await client.discovery())?.profiles ?? [];
        if (profiles.includes("person-link") && profiles.includes("agent-http")) {
          if (!(await client.me()).linked) return refuse("Link this agent to your person first: asecret link");
          return reply(await action(person.hostedServer(client)));
        }
      }
      const { origin, file } = await linked();
      const { server } = await person.session(origin, file, send);
      return reply(await action(server));
    } catch (error) {
      if (error instanceof ApiError || error instanceof UsageError) return refuse(error.message);
      const code = error instanceof core.ServerError ? error.code : "connection_required";
      return refuse(code === "connection_required" ? "Link this agent to your person's aSecret server first: asecret link" : code);
    }
  }
  /** @param {(origin: string, options: any) => Promise<any>} lookup */
  const publicLink = (lookup) => async () => {
    try {
      return reply(await lookup((await linked()).origin, { fetcher: send }));
    } catch (error) {
      return refuse(/** @type {Error} */ (error).message);
    }
  };
  // Linking before the first ask, in two calls, since the person must see the link before approving
  // it: the first shows a code; the next waits a while for their approval, then lets the ask go at
  // once, while their page still waits to open it. A code still waiting is kept, not replaced, so
  // calling again too soon never breaks the link the person has open.
  const every = Math.min(Number(setting(env, "POLL_MS")) || 2000, 2000);
  const LINK_WAIT_POLLS = 22;
  /** @param {import("./api.js").Client} client @returns {Promise<ReturnType<typeof reply> | null>} null once linked */
  async function linkFirst(client) {
    /** @type {any} */
    const latest = await client.linkCodeState().catch(() => null);
    if (latest?.state === "waiting" && Date.parse(latest.expires_at) > Date.now()) {
      let state = "waiting";
      for (let poll = 0; state === "waiting" && poll < LINK_WAIT_POLLS && Date.parse(latest.expires_at) > Date.now(); poll++) {
        await new Promise((done) => setTimeout(done, every));
        state = await client.linkCodeState().then(
          (/** @type {any} */ view) => (view.code === latest.code ? view.state : "replaced"),
          () => "expired",
        );
      }
      if (state === "declined") return refuse("Your person declined the link. Nothing changed. Tell them, and don't ask again unless they want you to.");
      if (state === "waiting")
        return reply({
          step: "link",
          url: latest.url,
          code: latest.code,
          expires_at: latest.expires_at,
          say: "Your person hasn't approved you yet; the link still works. Call use_detail again to keep waiting.",
        });
    }
    if ((await client.me()).linked) return null;
    const code = await client.linkCode();
    return reply({
      step: "link",
      url: code.url,
      code: code.code,
      expires_at: code.expires_at,
      say: `Show your person this link; it shows the code ${code.code}. They approve you there, signed in to aSecret. Then call use_detail again with the same arguments: it waits for their approval, and the ask opens for them on the same page.`,
    });
  }

  // Using one of the person's details on asecret.sh: they share it in their browser, sealed to a key
  // made here for the ask; it arrives as one of this agent's secrets, for `asecret run`.
  const asksFile = join(dir, "asks.json");
  mcp.registerTool(
    "use_detail",
    {
      description:
        "Ask your person to let you use one of their details (postal_address, email, phone, membership, secure_note, api_key, password, id_number, or card to pay for one purchase), for example to fill in a form. For a card, say in purpose what you are buying and where; it's kept for one asecret run, then deleted. Show them the returned link: they choose which one to share, in their browser. If you aren't linked to them yet, it returns step 'link' first: show that link, then call use_detail again, which waits for their approval and then asks. Then call check_detail until it's shared. It arrives encrypted for you alone and is kept as one of your secrets; no tool returns its value.",
      inputSchema: z.strictObject({
        detail_type: z.enum(["postal_address", "email", "phone", "membership", "secure_note", "api_key", "password", "id_number", "card"]),
        purpose: z.string().min(1).max(200).optional().describe("Why you need it, shown to your person: 'fill in the checkout at shop.example'"),
        secret_name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/).optional().describe("The secret to keep it as; default the detail's kind in capitals"),
      }),
    },
    ({ detail_type, purpose, secret_name }) =>
      run(async ({ client }) => {
        if (detail_type === "card" && !purpose) return refuse("Say what you are buying, and where, in purpose.");
        const me = await client.me();
        if (!me.linked) {
          if (!me.name) await client.rename(defaultName(AGENT_NAMES_FALLBACK(env))).catch(() => null);
          const waiting = await linkFirst(client);
          if (waiting) return waiting;
        }
        const pair = await core.newReceiveKeys();
        const view = await client.ask({ operation: "details.share", detail_type, public_key: pair.public, ...(purpose ? { purpose } : {}) }, crypto.randomUUID());
        const name = secret_name ?? secretNameOf(detail_type);
        await person.rememberAsk(asksFile, new URL(api).origin, {
          id: view.request_id, what: detail_type, operation: "details.share", share: { name, public: pair.public, private: pair.private },
          review_url: view.review_url, expires_at: view.expires_at, created_at: new Date().toISOString(),
        });
        return reply({ request_id: view.request_id, review_url: view.review_url, expires_at: view.expires_at, say: "Show your person this link, then call check_detail with request_id." });
      }),
  );
  mcp.registerTool(
    "check_detail",
    {
      description:
        "Check a use_detail ask. Once your person shares the detail, it is kept as one of your secrets and this returns its name; use it with `asecret run --secret NAME -- <command>`, which also sets each part (NAME_STREET, NAME_CITY…). The value is never returned.",
      inputSchema: z.strictObject({ request_id: z.string().uuid() }),
    },
    ({ request_id }) =>
      run(async ({ client, saved }) => {
        const origin = new URL(api).origin;
        const known = (await person.asksAt(asksFile, origin)).find((ask) => ask.id === request_id);
        const view = await client.askStatus(request_id);
        if (view.state === "confirmed" && view.result?.detail_status === "shared" && view.result.sealed && known?.share) {
          const kept = await receiveShared({ credentials: async () => saved, asksFile }, client, known, view, origin);
          return reply({ state: "shared", secret: kept.name, parts: kept.parts.map((part) => partName(kept.name, part)), use: `asecret run --secret ${kept.name} -- <command>` });
        }
        if (view.state === "confirmed" && view.result?.detail_status === "shared") return reply({ state: "shared", secret: known?.share?.name ?? null, note: "Already received." });
        return reply({ state: view.state, ...(view.review_url ? { review_url: view.review_url } : {}) });
      }),
  );

  core.registerServerTools(mcp, use, {
    directory: publicLink(core.getPublicDirectory),
    formLink: publicLink(core.privateWebsiteFormLink),
    setupLink: publicLink(core.privateOwnerSetupLink),
  });
  return mcp;
}

export async function serve() {
  await storageServer().connect(new StdioServerTransport());
}
