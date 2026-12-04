import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../src/core.js";
import { storageServer } from "../src/mcp.js";
import { API, fakeApi, home, run } from "./helpers.js";

/** A connected agent with its own fake server and home folder. */
async function agent() {
  const api = fakeApi();
  const dir = await home();
  const cli = (/** @type {string[]} */ argv, /** @type {any} */ io = {}) => run(argv, { fetch: api.fetch, home: dir, ...io });
  const connected = await cli(["connect"]);
  assert.equal(connected.code, 0, connected.stderr);
  return { api, dir, cli };
}

test("help lists every group of commands, and typos get a suggestion", async () => {
  const dir = await home();
  const { fetch } = fakeApi();
  const help = await run(["--help"], { fetch, home: dir });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^aSecret keeps your AI agent's secrets, encrypted, and lets it use them without seeing them\./);
  for (const group of ["Secrets", "Your person", "Account", "Agents", "Options", "Examples"]) assert.match(help.stdout, new RegExp(`\\n${group}\\n`));
  for (const gone of ["share", "receive", "links", "items", "search", "update"]) assert.doesNotMatch(help.stdout, new RegExp(`\\n  ${gone}\\b`));
  assert.match(help.stdout, /https:\/\/asecret\.sh · https:\/\/github\.com\/asecret-org\/cli/);
  const typo = await run(["sav"], { fetch, home: dir });
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /Did you mean save\?/);
  const gone = await run(["share", "x"], { fetch, home: dir });
  assert.equal(gone.code, 2);
  assert.match(gone.stderr, /Unknown command "share"/);
  const bad = await run(["list", "--nope"], { fetch, home: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /See: asecret list --help/);
  assert.equal((await run(["--version"], { fetch, home: dir })).stdout.trim(), JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
});

test("connect makes a key here, saves it readable only by you, and says so once", async () => {
  const { dir, cli } = await agent();
  const file = join(dir, "config", "credentials.json");
  const saved = JSON.parse(await readFile(file, "utf8"))[API];
  assert.match(saved.token, /^ast_/);
  assert.equal(core.fromBase64url(saved.keys.agent).length, 32);
  assert.deepEqual(Object.keys(saved.keys), ["agent"]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const again = await cli(["connect"]);
  assert.match(again.stdout, /Already connected as agent/);
  const me = await cli(["me"]);
  assert.match(me.stdout, /Secrets\s+0 · 0 B of 1 GiB/);
  assert.match(me.stdout, /Person\s+not linked \(asecret link\)/);
});

test("save accepts piped input, rejects positional values, and keeps only ciphertext", async () => {
  const { api, cli } = await agent();
  const value = `sk-test-${Math.random().toString(36).slice(2)}`;
  const saved = await cli(["save", "OPENAI_API_KEY"], { stdin: `${value}\n` });
  assert.equal(saved.code, 0, saved.stderr);
  assert.match(saved.stdout, /^Saved secret OPENAI_API_KEY\./);
  assert.ok(!saved.stdout.includes(value) && !saved.stderr.includes(value));
  const stored = [...api.items.values()][0];
  assert.ok(!stored.content.toString("latin1").includes(value), "the value reached aSecret in the clear");
  assert.ok(!stored.meta.includes("OPENAI"), "the name reached aSecret in the clear");
  for (const request of api.requests) assert.ok(!JSON.stringify(request.body ?? "").includes(value));

  const onCommandLine = await cli(["save", "GITHUB_TOKEN", value]);
  assert.equal(onCommandLine.code, 2);
  assert.match(onCommandLine.stderr, /private prompt or standard input/);
  assert.ok(!onCommandLine.stderr.includes(value));
  const badName = await cli(["save", "not a name"], { stdin: "x" });
  assert.equal(badName.code, 2);
  assert.match(badName.stderr, /the way an environment variable is named/);
  const empty = await cli(["save", "EMPTY"], { stdin: "\n" });
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /The secret is empty/);
  const big = await cli(["save", "TOO_BIG"], { stdin: "x".repeat(64 * 1024 + 1) });
  assert.equal(big.code, 2);
  assert.match(big.stderr, /A secret can be up to 64 KiB/);
  assert.equal(api.items.size, 1);
});

test("a Mac terminal and an agent can both save from the masked window", async () => {
  const api = fakeApi();
  const dir = await home();
  const value = "  dummy-🔑-'$\\key  ";
  const names = [];
  const io = {
    home: dir, fetch: api.fetch, platform: "darwin",
    promptSecret: async (name, origin) => { names.push(name); assert.equal(origin, API); return value; },
  };
  const first = await run(["save", "TEST_KEY"], { ...io, tty: true });
  const retry = await run(["save", "TEST_KEY", "--popup", "--json"], io);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).version, 2);
  assert.deepEqual(names, ["TEST_KEY", "TEST_KEY"]);
  assert.ok(!(first.stdout + first.stderr + retry.stdout + retry.stderr).includes(value));
  assert.equal((await run(["get", "TEST_KEY"], io)).stdout, value);
  assert.ok(![...api.items.values()][0].content.includes(Buffer.from(value)));
  const piped = await run(["save", "PIPE_KEY"], { ...io, stdin: "piped\n" });
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal((await run(["get", "PIPE_KEY"], io)).stdout, "piped");
  assert.equal(names.length, 2);
});

test("a canceled, empty, oversized or unavailable popup makes no API requests", async () => {
  const api = fakeApi();
  const dir = await home();
  const args = ["save", "TEST_KEY", "--popup"];
  const io = { home: dir, fetch: api.fetch, platform: "darwin" };
  for (const [value, code] of [[null, 1], ["", 2], ["é".repeat(32769), 2]]) {
    const result = await run(args, { ...io, promptSecret: async () => value });
    assert.equal(result.code, code, result.stderr);
  }
  const unavailable = await run(args, { ...io, promptSecret: async () => { throw new Error("Window unavailable"); } });
  assert.equal(unavailable.code, 1);
  let opened = false;
  const terminal = { ...io, tty: true, promptSecret: async () => { opened = true; return "unused"; } };
  const linux = await run(args, { ...terminal, platform: "linux" });
  assert.equal(linux.code, 2);
  assert.match(linux.stderr, /requires macOS/);
  const ssh = await run(["save", "TEST_KEY"], { ...terminal, env: { SSH_TTY: "/dev/ttys001" } });
  assert.match(ssh.stderr, /Value for TEST_KEY/);
  assert.equal(opened, false);
  assert.equal(api.requests.length, 0);
});

test("list shows names only; secret and secrets still work as their old names", async () => {
  const { cli } = await agent();
  const value = "ghp_example_value";
  assert.equal((await cli(["secret", "GITHUB_TOKEN"], { stdin: value })).code, 0);
  assert.equal((await cli(["save", "OPENAI_API_KEY"], { stdin: "sk-other" })).code, 0);
  const list = await cli(["list"]);
  assert.match(list.stdout, /OPENAI_API_KEY\s+version 1 · changed/);
  assert.match(list.stdout, /GITHUB_TOKEN\s+version 1 · changed/);
  assert.ok(!list.stdout.includes(value) && !list.stdout.includes("sk-other"));
  assert.equal((await cli(["secrets"])).stdout, list.stdout);
  assert.equal((await cli(["ls"])).stdout, list.stdout);
  const json = JSON.parse((await cli(["list", "--json"])).stdout);
  assert.deepEqual(json.data.map((/** @type {any} */ s) => s.name).sort(), ["GITHUB_TOKEN", "OPENAI_API_KEY"]);
  assert.ok(!JSON.stringify(json).includes(value));
  const none = await run(["list"], { fetch: fakeApi().fetch, home: await home() });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /not connected to aSecret yet/);
});

test("get prints the value, with a warning on stderr; saving again keeps the one before", async () => {
  const { cli } = await agent();
  await cli(["save", "API_KEY"], { stdin: "first-value\n" });
  const piped = await cli(["get", "API_KEY"]);
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal(piped.stdout, "first-value", "to a pipe, exactly the value");
  assert.match(piped.stderr, /This prints the secret API_KEY\. Whatever reads this output sees it\. Use a secret without seeing it: asecret run --secret API_KEY -- <command>/);
  const again = await cli(["save", "API_KEY"], { stdin: "second-value" });
  assert.match(again.stdout, /Saved secret API_KEY, version 2\./);
  const tty = await cli(["get", "API_KEY"], { tty: true });
  assert.equal(tty.stdout, "second-value\n");
  assert.match(tty.stderr, /This prints the secret API_KEY/);
  assert.equal((await cli(["get", "API_KEY", "--version", "1"])).stdout, "first-value");
  const json = JSON.parse((await cli(["get", "API_KEY", "--json"])).stdout);
  assert.deepEqual(json, { name: "API_KEY", value: "second-value", version: 2 });
  const missing = await cli(["get", "NOPE"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No secret named NOPE\. See them with: asecret list/);
});

test("run hands secrets to the command alone, and prints nothing about them", async () => {
  const { cli } = await agent();
  const value = `sk-test-${Math.random().toString(36).slice(2)}`;
  await cli(["save", "OPENAI_API_KEY"], { stdin: value });
  let seen;
  const ran = await cli(["run", "--secret", "OPENAI_API_KEY", "--", "python", "agent.py"], {
    spawn: async (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ env) => {
      seen = { command, args, env };
      return 7;
    },
  });
  assert.equal(ran.code, 7);
  assert.deepEqual(seen, { command: "python", args: ["agent.py"], env: { OPENAI_API_KEY: value } });
  assert.ok(!ran.stdout.includes(value) && !ran.stderr.includes(value));
  const missing = await cli(["run", "--secret", "NOPE", "--", "true"], { spawn: async () => 0 });
  assert.match(missing.stderr, /No secret named NOPE\. Save it with: asecret save NOPE/);
  const noCommand = await cli(["run", "--secret", "OPENAI_API_KEY"]);
  assert.equal(noCommand.code, 2);
});

test("delete asks first, and a stale ETag is refused instead of deleting", async () => {
  const { cli } = await agent();
  await cli(["save", "OLD_KEY"], { stdin: "x" });
  const refused = await cli(["delete", "OLD_KEY"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /Add --yes to do this without a prompt/);
  const stale = await cli(["delete", "OLD_KEY", "--yes", "--etag", '"stale"']);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /The secret changed since it was read\. \(412 precondition_failed\)/);
  const deleted = await cli(["delete", "OLD_KEY", "--yes"]);
  assert.match(deleted.stdout, /Deleted OLD_KEY\./);
  assert.match((await cli(["list"])).stdout, /No secrets yet\./);
  assert.equal((await cli(["rm", "OLD_KEY", "--yes"])).code, 2);
});

test("an exported key restores the same agent on a new machine", async () => {
  const { api, dir, cli } = await agent();
  await cli(["save", "KEPT"], { stdin: "kept" });
  const exported = await cli(["key", "--export", "--out", "agent.key"]);
  assert.match(exported.stdout, /Exported to .*agent\.key, readable only by you\./);
  assert.equal((await stat(join(dir, "agent.key"))).mode & 0o777, 0o600);
  const overwrite = await cli(["key", "--export", "--out", "agent.key"]);
  assert.equal(overwrite.code, 2);
  const elsewhere = await home();
  await writeFile(join(elsewhere, "agent.key"), await readFile(join(dir, "agent.key")));
  const restored = await run(["connect", "--restore", "agent.key"], { fetch: api.fetch, home: elsewhere });
  assert.equal(restored.code, 0, restored.stderr);
  assert.match(restored.stdout, /Restored agent/);
  assert.equal((await run(["get", "KEPT"], { fetch: api.fetch, home: elsewhere })).stdout, "kept");
  const out = await cli(["logout", "--yes"]);
  assert.match(out.stdout, /Forgot the token and key\./);
  assert.match((await cli(["list"])).stderr, /not connected to aSecret yet/);
});

test("--json prints the API's view; errors stay on stderr with a reason", async () => {
  const { cli, dir } = await agent();
  const saved = JSON.parse((await cli(["save", "A_KEY", "--json"], { stdin: "x" })).stdout);
  assert.equal(saved.name, "A_KEY");
  assert.equal(saved.version, 1);
  const refused = await run(["list"], { fetch: fakeApi().fetch, home: dir });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /aSecret did not accept the token from ~\/config\/credentials\.json/);
});

test("ask works before linking with the server's public link, and says how to track it", async () => {
  const { cli } = await agent();
  const asked = await cli(["ask", "postal_address"]);
  assert.equal(asked.code, 0, asked.stderr);
  assert.match(asked.stdout, /^https:\/\/server\.test\/save\/postal_address\n/);
  assert.match(asked.stdout, /Link your person to track asks: asecret link/);
  const address = await cli(["ask", "address", "--to", "northline", "--order", "1846"]);
  assert.equal(address.code, 2);
  assert.match(address.stderr, /needs a linked server/);
  const unknown = await cli(["ask", "shoe_size"]);
  assert.match(unknown.stderr, /Say the detail: address, order-status, setup, form, payment_method/);
  assert.match((await cli(["asks"])).stdout, /No asks yet\./);
});

test("the MCP server lists secret names and never returns a value", async () => {
  const { api, cli, dir } = await agent();
  await cli(["save", "STRIPE_KEY"], { stdin: "sk_test_hidden" });
  const mcp = storageServer({ env: { ASECRET_API_URL: API, ASECRET_CONFIG_DIR: join(dir, "config") }, home: dir, fetch: api.fetch });
  const tools = Object.keys(/** @type {any} */ (mcp)._registeredTools);
  assert.ok(tools.includes("list_secrets"));
  for (const gone of ["list_items", "save_item", "get_item", "share_item"]) assert.ok(!tools.includes(gone), gone);
  for (const ask of ["request_save", "check_request"]) assert.ok(tools.includes(ask), ask);
  const listed = await /** @type {any} */ (mcp)._registeredTools.list_secrets.handler({}, {});
  assert.deepEqual(JSON.parse(listed.content[0].text), { names: ["STRIPE_KEY"], use: "asecret run --secret NAME -- <command>" });
  assert.ok(!listed.content[0].text.includes("sk_test_hidden"));
});

test("request_secret shows the registered name and purpose once, encrypts the value, and reuses it", async () => {
  const api = fakeApi({ personLink: true });
  const dir = await home();
  const io = { home: dir, fetch: api.fetch, env: { ASECRET_API_URL: API, ASECRET_CONFIG_DIR: join(dir, "config") } };
  assert.equal((await run(["connect", "--name", "Build bot"], io)).code, 0);
  const dummy = "  dummy-request-value  ";
  let windows = 0;
  const mcp = storageServer({ ...io, platform: "darwin", promptSecret: async (name, origin, request) => {
    windows++;
    assert.equal(name, "GITHUB_TOKEN");
    assert.equal(origin, API);
    assert.equal(request.agent, "Build bot");
    assert.equal(request.purpose, "Publish the release.");
    return dummy;
  } });
  const args = { name: "GITHUB_TOKEN", purpose: "Publish\n the release." };
  const context = { mcpReq: { signal: new AbortController().signal } };
  const tool = mcp._registeredTools.request_secret;
  assert.equal(tool.inputSchema.safeParse({ ...args, value: dummy }).success, false);
  assert.equal(tool.inputSchema.safeParse({ ...args, purpose: " " }).success, false);
  const results = await Promise.all([tool.handler(args, context), tool.handler(args, context)]);
  assert.deepEqual(results.map(r => JSON.parse(r.content[0].text).state).sort(), ["already_available", "saved"]);
  assert.equal(windows, 1);
  const headless = storageServer({ ...io, platform: "linux", promptSecret: () => assert.fail("unexpected popup") });
  const existing = await headless._registeredTools.request_secret.handler(args, context);
  assert.deepEqual(JSON.parse(existing.content[0].text), { state: "already_available" });
  const missing = await headless._registeredTools.request_secret.handler({ ...args, name: "MISSING" }, context);
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /asecret save MISSING/);
  assert.ok(!api.requests.some(r => r.path.endsWith("/content")));
  assert.ok(!api.requests.some(r => JSON.stringify(r.body ?? "").includes(dummy) || JSON.stringify(r.body ?? "").includes("Publish")));
  assert.ok(!JSON.stringify(results).includes(dummy));
  assert.equal(api.items.size, 1);
  assert.equal([...api.items.values()][0].version, 1);
  assert.equal((await run(["get", "GITHUB_TOKEN"], io)).stdout, dummy);
});

test("request_secret leaves storage alone on cancellation, invalid entry, or a conflicting local identity", async () => {
  const { api, dir, cli } = await agent();
  const env = { ASECRET_API_URL: API, ASECRET_CONFIG_DIR: join(dir, "config") };
  const io = { env, home: dir, fetch: api.fetch, platform: "darwin" };
  const args = { name: "APP_TOKEN", purpose: "Sync the calendar." };
  const call = (promptSecret, signal = new AbortController().signal, options = {}) =>
    storageServer({ ...io, ...options, promptSecret })._registeredTools.request_secret.handler(args, { mcpReq: { signal } });
  const cancel = await call(async () => null);
  assert.deepEqual(JSON.parse(cancel.content[0].text), { state: "canceled" });
  const controller = new AbortController();
  const aborted = await call(async () => { controller.abort(); return "discarded"; }, controller.signal);
  assert.deepEqual(JSON.parse(aborted.content[0].text), { state: "canceled" });
  for (const value of ["", "é".repeat(32769)]) {
    const result = await call(async () => value);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Nothing was saved/);
  }
  await run(["connect"], { home: await home(), fetch: api.fetch });
  const otherToken = [...api.agents.keys()][1];
  const mismatch = await call(() => assert.fail("unexpected popup"), undefined, { env: { ...env, ASECRET_TOKEN: otherToken } });
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.content[0].text, /different agent/);
  assert.equal(api.items.size, 0);
  const race = await call(async () => {
    assert.equal((await cli(["save", "APP_TOKEN"], { stdin: "from-terminal" })).code, 0);
    return "from-window";
  });
  assert.deepEqual(JSON.parse(race.content[0].text), { state: "already_available" });
  assert.equal(api.items.size, 1);
  assert.equal((await cli(["get", "APP_TOKEN"])).stdout, "from-terminal");
});

test("mcp prints a host entry for asecret-mcp; add installs the skill where agents read it", async () => {
  const { cli, dir } = await agent();
  const claude = JSON.parse((await cli(["mcp", "--host", "claude", "--json"])).stdout);
  assert.match(claude.mcpServers.asecret.args[0], /bin\/asecret-mcp\.js$/);
  assert.equal(claude.mcpServers.asecret.env.ASECRET_API_URL, API);
  const opencode = JSON.parse((await cli(["mcp", "--host", "opencode", "--json"])).stdout);
  assert.equal(opencode.mcp.servers.asecret.type, "local");
  const offline = async () => new Response("", { status: 503 });
  const added = await run(["add", "--agent", "claude-code"], { fetch: offline, home: dir });
  assert.equal(added.code, 0, added.stderr);
  const skill = await readFile(join(dir, ".claude", "skills", "asecret", "SKILL.md"), "utf8");
  assert.match(skill, /^---\nname: asecret\n/);
  const removed = await run(["remove", "--agent", "claude-code", "--yes"], { fetch: offline, home: dir });
  assert.match(removed.stdout, /Removed\./);
});

test("npx @asecret/cli finds one command, and the same file called asecret-mcp runs the MCP server", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(new Set(Object.values(pkg.bin)).size, 1, "npx runs a package's command only when its commands share one file");
  assert.equal(pkg.mcpName, "sh.asecret/asecret");
  const dir = await home();
  const file = fileURLToPath(new URL("../bin/asecret.js", import.meta.url));
  await symlink(file, join(dir, "asecret-mcp"));
  const env = { ...process.env, ASECRET_CONFIG_DIR: join(dir, "config"), ASECRET_API_URL: API };
  const version = spawnSync(process.execPath, [file, "--version"], { env, encoding: "utf8" });
  assert.equal(version.stdout.trim(), pkg.version);
  const server = spawn(process.execPath, [join(dir, "asecret-mcp")], { env, stdio: ["pipe", "pipe", "inherit"] });
  try {
    const line = new Promise((done) => server.stdout.once("data", (chunk) => done(String(chunk))));
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } })}\n`);
    const reply = JSON.parse(/** @type {string} */ (await line).split("\n")[0]);
    assert.equal(reply.result.serverInfo.name, "asecret");
  } finally {
    server.kill();
  }
});

/** A connected agent whose API links people by code, as api.asecret.sh does. */
async function linkable() {
  const api = fakeApi({ personLink: true });
  const dir = await home();
  const cli = (/** @type {string[]} */ argv, /** @type {any} */ io = {}) => run(argv, { fetch: api.fetch, home: dir, ...io });
  assert.equal((await cli(["connect"])).code, 0);
  const saved = JSON.parse(await readFile(join(dir, "config", "credentials.json"), "utf8"))[API];
  return { api, cli, saved, dir, agent: () => [...api.agents.values()][0] };
}

test("link prints a code for asecret.sh, waits for the person, then gives them the agent's key", async () => {
  const { api, cli, saved, agent } = await linkable();
  const recovery = await core.newReceiveKeys();
  Object.assign(api.person, { decision: "approved", recoveryKey: recovery.public });
  const linked = await cli(["link"]);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /Show your person this address\. They open it, signed in to aSecret, and approve this agent:\nhttps:\/\/asecret\.sh\/link\/([2-9A-HJKMNP-Z]{8})\nIt shows the code [2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}\./);
  assert.match(linked.stdout, /Linked to your person on asecret\.sh\.\nYour person can see this agent's secrets by name, and recover them\./);
  // Only the person's recovery key opens it, and inside are this agent's keys.
  const opened = await core.itemKeyOf({ wrap: "receive", wrapped_key: agent().escrow }, { receivePrivate: recovery.private, receivePublic: recovery.public });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(opened)), saved.keys);
  const me = await cli(["me"]);
  assert.match(me.stdout, /Person\s+linked on asecret\.sh\nRecovery\s+on: your person can recover this agent's secrets/);
  assert.match((await cli(["link"])).stdout, /Already linked to your person on asecret\.sh\./);
  const unlinked = await cli(["unlink", "--yes"]);
  assert.equal(unlinked.code, 0, unlinked.stderr);
  assert.match(unlinked.stdout, /Unlinked\./);
  assert.equal(agent().escrow, null);
  assert.match((await cli(["me"])).stdout, /Person\s+not linked \(asecret link\)/);
  assert.match((await cli(["unlink", "--yes"])).stdout, /This agent was not linked to a person\./);
});

test("a person who turns on recovery later gets the key on the agent's next command, once", async () => {
  const { api, cli, agent } = await linkable();
  api.person.decision = "approved";
  const linked = await cli(["link"]);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /To see their names and recover them, they turn on agent recovery there/);
  assert.match((await cli(["me"])).stdout, /Recovery\s+off \(your person turns it on at asecret\.sh\)/);
  api.person.recoveryKey = (await core.newReceiveKeys()).public;
  // A failure never fails the command; it is only mentioned, on stderr.
  api.person.failEscrow = true;
  const failed = await cli(["list"]);
  assert.equal(failed.code, 0, failed.stderr);
  assert.match(failed.stderr, /Couldn't give your person this agent's key for recovery yet .* It tries again on the next command\./);
  assert.equal(agent().escrow, null);
  api.person.failEscrow = false;
  const quiet = await cli(["list"]);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.stderr, "");
  assert.ok(agent().escrow);
  const sent = () => api.requests.filter((r) => r.path === "/v1/me/escrow").length;
  const before = sent();
  await cli(["list"]);
  assert.equal(sent(), before);
});

test("linked on asecret.sh, ask goes through the agent API; the person answers there", async () => {
  const { api, cli } = await linkable();
  const before = await cli(["ask", "email"]);
  assert.equal(before.code, 0, before.stderr);
  assert.match(before.stdout, /^https:\/\/asecret\.sh\/details\/save\/email$/m);
  assert.match(before.stdout, /Link your person to track asks: asecret link/);
  api.person.decision = "approved";
  assert.equal((await cli(["link"])).code, 0);

  const asked = await cli(["ask", "email"]);
  assert.equal(asked.code, 0, asked.stderr);
  const id = /\/review\/([\w-]+)/.exec(asked.stdout)?.[1];
  assert.ok(id, asked.stdout);
  assert.match(asked.stdout, /Waiting for your person\./);
  assert.match((await cli(["asks"])).stdout, new RegExp(`email · Waiting for your person\\.\n  ${id}`));
  api.person.answer = "confirmed";
  assert.match((await cli(["check", id])).stdout, /Your person saved it in aSecret\./);
  api.person.answer = undefined;

  const setup = JSON.parse((await cli(["ask", "setup", "--json"])).stdout);
  assert.match((await cli(["cancel", setup.request_id])).stdout, /Canceled\./);
  const card = await cli(["ask", "payment_method"]);
  assert.equal(card.code, 2);
  assert.match(card.stderr, /asecret\.sh doesn't take payment methods\./);
  const order = await cli(["ask", "address", "--to", "shop", "--order", "1"]);
  assert.match(order.stderr, /asecret\.sh doesn't take deliveries to merchants\./);
  assert.equal(api.requests.filter((r) => r.path === "/v1/requests").length, 2);
});

test("the MCP server's ask tools go through asecret.sh once linked there", async () => {
  const { api, cli, dir } = await linkable();
  const mcp = storageServer({ env: { ASECRET_API_URL: API, ASECRET_CONFIG_DIR: join(dir, "config") }, home: dir, fetch: api.fetch });
  // The SDK keeps its tools in a registry; calling a handler is what a host's tools/call does.
  const tool = (/** @type {string} */ name, /** @type {any} */ args) => /** @type {any} */ (mcp)._registeredTools[name].handler(args, {});
  assert.match((await tool("request_save", { detail_type: "email" })).content[0].text, /Link this agent to your person first: asecret link/);
  api.person.decision = "approved";
  assert.equal((await cli(["link"])).code, 0);
  const made = JSON.parse((await tool("request_save", { detail_type: "email" })).content[0].text);
  assert.equal(made.state, "awaiting_owner");
  api.person.answer = "confirmed";
  assert.deepEqual(JSON.parse((await tool("check_request", { request_id: made.request_id })).content[0].text).result, { detail_status: "saved" });
  assert.match((await tool("request_save", { detail_type: "payment_method" })).content[0].text, /asecret\.sh doesn't take payment methods\./);
});

test("a shared card needs a reason, and is gone after the one command that uses it", async () => {
  const api = fakeApi({ personLink: true });
  const dir = await home();
  const io = { fetch: api.fetch, home: dir, env: { ASECRET_POLL_MS: "1" } };
  const card = { name: "Noa Levi", number: "4242424242424242", expiry: "12/29", cvc: "123", postal_code: "12345" };
  api.person.decision = "approved";
  api.person.share = async (/** @type {any} */ ask) =>
    core.sealToReceiveKey(ask.public_key, new TextEncoder().encode(JSON.stringify({ type: "card", label: "Virtual card", value: card })));
  const reasonless = await run(["ask", "card", "--use"], io);
  assert.equal(reasonless.code, 2);
  assert.match(reasonless.stderr, /Say what you are buying, and where/);
  const used = await run(["ask", "card", "--use", "--for", "pay for order 1846 at shop.example, $42"], io);
  assert.equal(used.code, 0, used.stderr);
  assert.match(used.stdout, /It's kept as the secret CARD\./);
  assert.match(used.stdout, /It's for one command/);
  assert.doesNotMatch(used.stdout + used.stderr, /4242424242424242/);
  /** @type {Record<string, string>} */
  let seen = {};
  const paid = await run(["run", "--secret", "CARD", "--", "pay"], {
    ...io,
    spawn: async (/** @type {string} */ _c, /** @type {string[]} */ _a, /** @type {Record<string, string>} */ env) => {
      seen = env;
      return 0;
    },
  });
  assert.equal(paid.code, 0, paid.stderr);
  assert.equal(seen.CARD_NUMBER, card.number);
  assert.equal(seen.CARD_CVC, "123");
  assert.match(paid.stderr, /CARD was for one command, so it's deleted now\./);
  assert.match((await run(["list"], io)).stdout, /No secrets yet\./);
});

test("before connecting, ask prints the public save link at once, and registers nothing", async () => {
  const api = fakeApi({ personLink: true });
  const dir = await home();
  const asked = await run(["ask", "email"], { fetch: api.fetch, home: dir });
  assert.equal(asked.code, 0, asked.stderr);
  assert.match(asked.stdout, /^https:\/\/asecret\.sh\/details\/save\/email\n/);
  assert.match(asked.stdout, /asecret ask email --use/);
  assert.equal(api.requests.filter((r) => r.path === "/v1/requests" || r.path === "/v1/agents").length, 0);
});

test("ask --use links first, then the shared detail arrives sealed to this agent and becomes a secret", async () => {
  const api = fakeApi({ personLink: true });
  const dir = await home();
  const cli = (/** @type {string[]} */ argv) => run(argv, { fetch: api.fetch, home: dir, env: { ASECRET_POLL_MS: "1" } });
  const address = { street: "1 Test Street", city: "Testville", region: "", postal_code: "12345", country: "US" };
  // At asecret.sh the person approves the code, then shares their address, sealed in their browser
  // to the key the agent sent with the ask.
  api.person.decision = "approved";
  api.person.share = async (/** @type {any} */ ask) =>
    core.sealToReceiveKey(ask.public_key, new TextEncoder().encode(JSON.stringify({ type: "postal_address", label: "Home", value: address })));
  const used = await cli(["ask", "postal_address", "--use", "--for", "fill in the checkout at shop.example"]);
  assert.equal(used.code, 0, used.stderr);
  assert.match(used.stdout, /\/link\/[2-9A-HJKMNP-Z]{8}/);
  assert.match(used.stdout, /Your person shared their postal address\. It's kept as the secret POSTAL_ADDRESS\./);
  assert.match(used.stdout, /POSTAL_ADDRESS_STREET, POSTAL_ADDRESS_CITY, POSTAL_ADDRESS_POSTAL_CODE, POSTAL_ADDRESS_COUNTRY/);
  assert.doesNotMatch(used.stdout + used.stderr, /1 Test Street|Testville/);
  const made = api.requests.find((r) => r.path === "/v1/requests" && r.method === "POST");
  assert.equal(made?.body.operation, "details.share");
  assert.equal(made?.body.purpose, "fill in the checkout at shop.example");
  // The sealed copy is gone once received, and so is the ask's key on this machine.
  assert.ok(api.requests.some((r) => /\/received$/.test(r.path)));
  const remembered = JSON.parse(await readFile(join(dir, "config", "asks.json"), "utf8"));
  assert.equal(Object.values(remembered).flat()[0].share.private, undefined);
  // The agent uses it without seeing it: the command gets the whole detail and each part.
  /** @type {Record<string, string>} */
  let seen = {};
  const ran = await run(["run", "--secret", "POSTAL_ADDRESS", "--", "fill"], {
    fetch: api.fetch,
    home: dir,
    spawn: async (/** @type {string} */ _c, /** @type {string[]} */ _a, /** @type {Record<string, string>} */ env) => {
      seen = env;
      return 0;
    },
  });
  assert.equal(ran.code, 0, ran.stderr);
  assert.deepEqual(JSON.parse(seen.POSTAL_ADDRESS), address);
  assert.equal(seen.POSTAL_ADDRESS_CITY, "Testville");
  assert.equal(seen.POSTAL_ADDRESS_REGION, undefined);
  assert.doesNotMatch(ran.stdout + ran.stderr, /Testville/);
});

test("use_detail over MCP links first, keeps the code while it waits, then the shared detail arrives as a secret", async () => {
  const { api, dir } = await linkable();
  const mcp = storageServer({ env: { ASECRET_API_URL: API, ASECRET_CONFIG_DIR: join(dir, "config"), ASECRET_POLL_MS: "1" }, home: dir, fetch: api.fetch });
  const tool = async (/** @type {string} */ name, /** @type {any} */ args) => JSON.parse((await /** @type {any} */ (mcp)._registeredTools[name].handler(args, {})).content[0].text);
  const codesMade = () => api.requests.filter((r) => r.path === "/v1/me/link-code" && r.method === "POST").length;
  const args = { detail_type: "postal_address", purpose: "fill in the checkout at shop.example" };
  const first = await tool("use_detail", args);
  assert.equal(first.step, "link");
  assert.match(first.url, /\/link\/[2-9A-HJKMNP-Z]{8}$/);
  // Calling again before the person approves keeps the code they have open.
  const again = await tool("use_detail", args);
  assert.equal(again.step, "link");
  assert.equal(again.code, first.code);
  assert.equal(codesMade(), 1);
  // Once they approve, the next call asks at once.
  api.person.decision = "approved";
  const asked = await tool("use_detail", args);
  assert.ok(asked.request_id, JSON.stringify(asked));
  assert.equal(codesMade(), 1);
  const address = { street: "1 Test Street", city: "Testville", region: "", postal_code: "12345", country: "US" };
  api.person.share = async (/** @type {any} */ ask) =>
    core.sealToReceiveKey(ask.public_key, new TextEncoder().encode(JSON.stringify({ type: "postal_address", label: "Home", value: address })));
  const shared = await tool("check_detail", { request_id: asked.request_id });
  assert.equal(shared.state, "shared");
  assert.equal(shared.secret, "POSTAL_ADDRESS");
  assert.ok(shared.parts.includes("POSTAL_ADDRESS_CITY"));
  assert.doesNotMatch(JSON.stringify(shared), /Testville/);
});

test("a declined code says so and links nothing", async () => {
  const { api, cli, agent } = await linkable();
  api.person.decision = "declined";
  const declined = await cli(["link"]);
  assert.equal(declined.code, 1);
  assert.match(declined.stderr, /Your person declined the link\. Nothing changed\./);
  assert.equal(agent().owner, undefined);
});
