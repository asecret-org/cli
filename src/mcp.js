// asecret-mcp: a local MCP server for this agent, using the same token and key as the CLI. It lists
// the agent's secrets by name and never returns a value: an agent must not read a secret into its
// conversation, so it uses one through `asecret run`. Asks to the agent's person are offered too once
// it is linked: at asecret.sh, or to their own aSecret server.

import { homedir } from "node:os";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { ApiError, createClient, DEFAULT_API } from "./api.js";
import { configDir, credentialsFile, loadCredentials, setting } from "./config.js";
import * as core from "./core.js";
import { userAgent, VERSION } from "./main.js";
import { UsageError } from "./errors.js";
import * as storage from "./storage.js";
import * as person from "./server.js";

/** @param {unknown} value */
const reply = (value) => ({ content: [{ type: /** @type {const} */ ("text"), text: typeof value === "string" ? value : JSON.stringify(value) }] });
/** @param {string} message */
const refuse = (message) => ({ isError: true, content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify({ error: message }) }] });

/** @param {{ env?: NodeJS.ProcessEnv, home?: string, fetch?: typeof fetch }} [io] */
export function storageServer({ env = process.env, home = homedir(), fetch: send = globalThis.fetch } = {}) {
  const api = (setting(env, "API_URL") || DEFAULT_API).replace(/\/+$/, "");
  const dir = configDir(env, home);
  const agent = userAgent(env);
  const mcp = new McpServer({ name: "asecret", version: VERSION });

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
