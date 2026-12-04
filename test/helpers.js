import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { main } from "../src/main.js";

export const API = "https://server.test";

/**
 * aSecret's API for an agent's secrets in memory, as spec/0.2/agent-secrets.md describes it. The CLI
 * tests run against this; the server's test/agent-cli.test.js runs the same flows against the real one.
 */
export function fakeApi({ quota = 1024 * 1024 * 1024, maxItem = 64 * 1024, personLink = false } = {}) {
  const agents = new Map();
  // With personLink, it links people as api.asecret.sh does: by a code they approve at asecret.sh.
  // `person` is what they do there: decide on the agent's code the next time it checks, and turn
  // on agent recovery with a public key. failEscrow makes PUT /v1/me/escrow answer 500.
  // person.share, when set, answers a details.share ask: it returns the detail sealed to the ask's key.
  const person = {
    decision: /** @type {string | null} */ (null),
    recoveryKey: /** @type {string | null} */ (null),
    failEscrow: false,
    /** @type {string | null | undefined} */ answer: undefined,
    /** @type {((ask: any) => Promise<string>) | null} */ share: null,
  };
  const codes = new Map();
  let escrowWanted = false;
  const items = new Map();
  const writes = new Map();
  const iso = (ms) => new Date(ms).toISOString();
  const etag = () => `"${randomUUID().slice(0, 8)}"`;
  const problem = (status, code) => new Response(JSON.stringify({ error: code, status, code }), { status, headers: { "content-type": "application/json" } });
  const json = (status, value, headers = {}) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...(escrowWanted ? { "asecret-escrow": "wanted" } : {}), ...headers } });
  const used = (agent) =>
    [...items.values()].filter((i) => i.agent === agent).reduce((n, i) => n + i.content.length + i.versions.reduce((m, v) => m + v.content.length, 0), 0);
  const itemView = (i) => ({
    id: i.id, version: i.version, etag: i.etag, wrap: i.wrap, wrapped_key: i.wrapped_key, meta: i.meta, size: i.content.length,
    created_at: i.created_at, updated_at: i.updated_at, expires_at: i.expires_at ?? null,
  });
  const meView = (a) => ({
    agent_id: a.id, name: a.name ?? null, created_at: a.created_at, quota_bytes: quota, used_bytes: used(a.id), max_item_bytes: maxItem,
    items: [...items.values()].filter((i) => i.agent === a.id).length,
    linked: a.owner ? { server: "https://asecret.sh", connection_id: null, person_key: person.recoveryKey, escrow: !!a.escrow, linked_at: a.linked_at } : null,
  });
  const asks = new Map();
  const askView = (a) =>
    a.state === "awaiting_owner"
      ? { request_id: a.id, state: a.state, expires_at: a.expires_at, review_url: `${API}/review/${a.id}` }
      : a.state === "confirmed" && a.operation === "details.share"
        ? { request_id: a.id, state: a.state, result: { detail_status: "shared", detail_type: a.detail_type, sealed: a.sealed ?? null }, receipt_id: "receipt" }
        : a.state === "confirmed"
          ? { request_id: a.id, state: a.state, result: a.operation === "details.save" ? { detail_status: "saved" } : { owner_status: "ready" }, receipt_id: "receipt" }
          : { request_id: a.id, state: a.state };
  const codeView = (c) => ({ code: c.code, url: `https://asecret.sh/link/${c.code}`, state: c.state, expires_at: c.expires_at });
  const decoded = (b64) => Buffer.from(b64 ?? "", "base64url");
  const requests = [];

  /** @type {typeof fetch} */
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const framed = headers.get("content-type") === "application/asecret-item";
    let body;
    if (framed) {
      const bytes = /** @type {Uint8Array} */ (init.body);
      const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
      body = { ...JSON.parse(Buffer.from(bytes.subarray(4, 4 + length)).toString("utf8")), content: Buffer.from(bytes.subarray(4 + length)).toString("base64url") };
    } else body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, headers, body });
    const path = url.pathname;
    escrowWanted = false;
    if (path === "/.well-known/asecret")
      return json(200, {
        versions: ["0.2"], profiles: ["agent-http", "private-save-link", "agent-storage", ...(personLink ? ["person-link", "share-detail"] : [])],
        operations: ["details.save"], api_base: `${API}/v1`, save_detail_types: ["postal_address", "email", "phone", "document"],
        ...(personLink ? { link_url: "https://asecret.sh/link", share_detail_types: ["postal_address", "email", "phone", "card"] } : {}),
      });
    if (path === "/v1/agents" && method === "POST") {
      if (body && Object.keys(body).length) return problem(400, "invalid_request");
      const agent = { id: randomUUID(), token: `ast_${randomUUID()}`, created_at: iso(Date.now()) };
      agents.set(agent.token, agent);
      return json(201, { agent: { agent_id: agent.id, created_at: agent.created_at, quota_bytes: quota, max_item_bytes: maxItem }, token: agent.token });
    }
    const token = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
    const agent = token && agents.get(token);
    if (!agent) return problem(401, "invalid_token");
    const idem = headers.get("idempotency-key");
    const replay = idem && writes.get(`${agent.id}:${idem}`);
    if (replay) return replay.digest === digest(body) ? json(200, replay.result) : problem(409, "idempotency_conflict");
    const remember = (status, result) => {
      if (idem) writes.set(`${agent.id}:${idem}`, { digest: digest(body), result });
      return json(status, result);
    };
    escrowWanted = personLink && !!agent.owner && !!person.recoveryKey && !agent.escrow && path !== "/v1/me/escrow" && path !== "/v1/me/link";
    if (path === "/v1/me" && method === "GET") return json(200, meView(agent));
    if (personLink && path === "/v1/me" && method === "PATCH") {
      agent.name = body.name;
      return json(200, meView(agent));
    }
    if (personLink && path === "/v1/me/link-code" && method === "POST") {
      const code = Array.from({ length: 8 }, () => "23456789ABCDEFGHJKMNPQRSTUVWXYZ"[Math.floor(Math.random() * 31)]).join("");
      codes.set(agent.id, { code, state: "waiting", expires_at: iso(Date.now() + 15 * 60e3) });
      return json(201, codeView(codes.get(agent.id)));
    }
    if (personLink && path === "/v1/me/link-code" && method === "GET") {
      const c = codes.get(agent.id);
      if (!c) return problem(404, "not_found");
      if (c.state === "waiting" && person.decision) {
        c.state = person.decision;
        if (c.state === "approved") Object.assign(agent, { owner: "person", linked_at: iso(Date.now()), escrow: null });
      }
      return json(200, codeView(c));
    }
    if (personLink && path === "/v1/me/escrow" && method === "PUT") {
      if (person.failEscrow) return problem(500, "internal_error");
      if (!agent.owner) return problem(409, "not_linked");
      if (!person.recoveryKey) return problem(409, "recovery_off");
      agent.escrow = body.escrow;
      return json(200, meView(agent));
    }
    // Asks to the linked person (agent-http on api.asecret.sh), answered by the test through person.answer.
    if (personLink && path === "/v1/requests" && method === "POST") {
      if (!agent.owner) return problem(409, "not_linked");
      if (!["details.save", "details.request_setup", "details.share"].includes(body.operation)) return problem(400, "unsupported_operation");
      if (body.operation === "details.share" && decoded(body.public_key).length !== 32) return problem(400, "invalid_request");
      const ask = {
        id: randomUUID(), agent: agent.id, operation: body.operation, detail_type: body.detail_type, public_key: body.public_key,
        state: "awaiting_owner", expires_at: iso(Date.now() + 15 * 60e3), sealed: /** @type {string | null} */ (null),
      };
      asks.set(ask.id, ask);
      return remember(201, askView(ask));
    }
    let match = /^\/v1\/requests\/([\w-]+)(\/cancel|\/received)?$/.exec(path);
    if (personLink && match) {
      const ask = asks.get(match[1]);
      if (!ask || ask.agent !== agent.id) return problem(404, "not_found");
      if (match[2] === "/received") {
        ask.sealed = null;
        return json(200, askView(ask));
      }
      if (ask.state === "awaiting_owner" && ask.operation === "details.share" && person.share) {
        ask.sealed = await person.share(ask);
        ask.state = "confirmed";
      }
      if (ask.state === "awaiting_owner" && person.answer) ask.state = person.answer;
      if (match[2] && ask.state === "awaiting_owner") ask.state = "canceled";
      return json(200, askView(ask));
    }
    if (personLink && path === "/v1/me/link" && method === "DELETE") {
      Object.assign(agent, { owner: null, linked_at: null, escrow: null });
      return json(200, meView(agent));
    }
    if (path === "/v1/items" && method === "POST") {
      const content = decoded(body.content);
      if (content.length > maxItem + 28) return problem(413, "item_too_large");
      if (used(agent.id) + content.length > quota) return problem(413, "quota_exceeded");
      const now = Date.now();
      const item = { id: randomUUID(), agent: agent.id, version: 1, etag: etag(), wrap: body.wrap, wrapped_key: body.wrapped_key, meta: body.meta, content, created_at: iso(now), updated_at: iso(now), expires_at: body.expires_at, versions: [] };
      items.set(item.id, item);
      return remember(201, itemView(item));
    }
    if (path === "/v1/items" && method === "GET") {
      const own = [...items.values()].filter((i) => i.agent === agent.id).reverse();
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const page = own.slice(start, start + limit);
      return json(200, { data: page.map(itemView), next_cursor: start + limit < own.length ? String(start + limit) : null });
    }
    match = /^\/v1\/items\/([\w-]+)(\/content|\/versions)?$/.exec(path);
    if (match) {
      const item = items.get(match[1]);
      if (!item || item.agent !== agent.id) return problem(404, "not_found");
      if (!match[2] && method === "GET") return json(200, itemView(item), { etag: item.etag });
      if (match[2] === "/versions") return json(200, { data: [{ version: item.version, size: item.content.length, wrap: item.wrap, wrapped_key: item.wrapped_key, meta: item.meta, updated_at: item.updated_at }, ...item.versions.map((v) => ({ ...v, content: undefined, size: v.content.length }))] });
      if (match[2] === "/content") {
        const wanted = url.searchParams.get("version");
        const content = !wanted || Number(wanted) === item.version ? item.content : item.versions.find((v) => v.version === Number(wanted))?.content;
        if (!content) return problem(404, "not_found");
        return new Response(content, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      const ifMatch = headers.get("if-match");
      if (!ifMatch) return problem(428, "precondition_required");
      if (ifMatch !== item.etag) return problem(412, "precondition_failed");
      if (method === "PUT") {
        item.versions.unshift({ version: item.version, wrap: item.wrap, wrapped_key: item.wrapped_key, meta: item.meta, content: item.content, updated_at: item.updated_at });
        item.version++;
        item.etag = etag();
        item.meta = body.meta;
        if (body.content !== undefined) item.content = decoded(body.content);
        if (body.expires_at !== undefined) item.expires_at = body.expires_at;
        item.updated_at = iso(Date.now());
        return json(200, itemView(item));
      }
      if (method === "DELETE") {
        items.delete(item.id);
        return json(200, { id: item.id, deleted: true });
      }
    }
    return problem(404, "not_found");
  };
  return { fetch, agents, items, requests, person };
}

/** @param {unknown} value */
function digest(value) {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}

/** A temporary home for one test. */
export async function home() {
  return mkdtemp(join(tmpdir(), "asecret-cli-"));
}

/**
 * Run the CLI as a test would type it.
 * @param {string[]} argv
 * @param {{ fetch: typeof fetch, home: string, cwd?: string, stdin?: string | Uint8Array, tty?: boolean, env?: Record<string, string>, spawn?: any, platform?: NodeJS.Platform, promptSecret?: import("../src/main.js").IO["promptSecret"] }} io
 */
export async function run(argv, { fetch, home, cwd, stdin, tty = false, env = {}, spawn, platform, promptSecret }) {
  const out = new PassThrough();
  const err = new PassThrough();
  /** @type {Buffer[]} */
  const outChunks = [];
  /** @type {Buffer[]} */
  const errChunks = [];
  out.on("data", (chunk) => outChunks.push(Buffer.from(chunk)));
  err.on("data", (chunk) => errChunks.push(Buffer.from(chunk)));
  const input = Object.assign(Readable.from(stdin === undefined ? [] : [Buffer.from(stdin)]), { isTTY: tty && stdin === undefined });
  Object.assign(out, { isTTY: tty });
  const code = await main(argv, {
    env: { ASECRET_API_URL: API, ASECRET_CONFIG_DIR: join(home, "config"), ASECRET_POLL_MS: "1", NO_COLOR: "1", ...env },
    home,
    cwd: cwd ?? home,
    fetch,
    stdin: input,
    stdout: /** @type {any} */ (out),
    stderr: /** @type {any} */ (err),
    spawn,
    platform,
    promptSecret,
  });
  const bytes = Buffer.concat(outChunks);
  return { code, stdout: bytes.toString("utf8"), bytes, stderr: Buffer.concat(errChunks).toString("utf8") };
}
