import { randomUUID } from "node:crypto";
import { frameItem, ITEM_TYPE } from "./core.js";
// The aSecret API for an agent's secrets, as described in spec/0.2/agent-secrets.md.

export const DEFAULT_API = "https://api.asecret.sh";
export const DEFAULT_WEB = "https://asecret.sh";

/** What each refusal means, in the words the CLI uses when the API gives no detail. */
const MEANING = /** @type {Record<string, string>} */ ({
  invalid_request: "aSecret could not use that request.",
  invalid_token: "aSecret did not accept this agent's token.",
  not_found: "Nothing with that id belongs to this agent.",
  precondition_required: "aSecret needs the secret's current ETag for this change.",
  precondition_failed: "The secret changed since it was read.",
  idempotency_conflict: "That --key was already used for a different write.",
  item_too_large: "A secret can be up to 64 KiB.",
  quota_exceeded: "This agent's secrets fill its space at aSecret.",
  invalid_grant: "That server link is not live at this server.",
  not_linked: "This agent is not linked to a person yet.",
  recovery_off: "This agent's person hasn't turned on agent recovery.",
  rate_limited: "Too many requests for now.",
});

/** What to do next, for the refusals that have one. */
const NEXT = /** @type {Record<string, string>} */ ({
  precondition_failed: "It changed while this ran. Run the command again.",
  quota_exceeded: "Delete secrets you no longer need: asecret list",
});

/** A refusal from the API, carrying its problem details. */
export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {any} problem
   * @param {string | null} retryAfter
   */
  constructor(status, problem, retryAfter) {
    const code = problem?.code ?? problem?.error ?? null;
    super(problem?.detail || problem?.title || MEANING[code] || `The API answered ${status}`);
    this.status = status;
    this.problem = problem;
    this.code = code;
    /** What the API says to do next, printed under the message. */
    this.next = typeof problem?.next === "string" ? problem.next : (NEXT[code] ?? null);
    this.retryAfter = retryAfter;
  }
}

/** An authenticated call with no token to send. */
export class NotConnected extends Error {
  constructor() {
    super("This agent is not connected to aSecret yet.");
  }
}

/** Bytes as the base64url the API takes. @param {Uint8Array} bytes */
export const base64url = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");

/**
 * @typedef {{ base: string, token?: string | null, userAgent: string, indexRoot?: string, fetch?: typeof fetch }} ClientOptions
 * @typedef {{ body?: unknown, upload?: { fields: Record<string, unknown>, content: Uint8Array }, query?: Record<string, string | number | undefined | null>, auth?: "required" | "optional", headers?: Record<string, string>, withTag?: boolean, raw?: boolean, origin?: string }} RequestOptions
 */

/** @param {ClientOptions} options */
export function createClient({ base, token = null, userAgent, indexRoot, fetch: send = globalThis.fetch }) {
  const root = base.replace(/\/+$/, "");
  // Whether the API's last answer said this agent's person wants its key (asecret-escrow: wanted).
  let escrowWanted = false;

  /**
   * @param {string} method
   * @param {string} path
   * @param {RequestOptions} [options]
   * @returns {Promise<any>}
   */
  async function request(method, path, { body, upload, query, auth, headers: extra = {}, withTag = false, raw = false, origin } = {}) {
    const url = new URL((origin ?? root) + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    /** @type {Record<string, string>} */
    const headers = {
      Accept: raw ? "application/octet-stream" : "application/json",
      "User-Agent": userAgent,
      "asecret-version": "0.2",
      ...extra,
    };
    if (auth === "required" && !token) throw new NotConnected();
    if (auth && token) headers.Authorization = `Bearer ${token}`;
    /** @type {BodyInit | undefined} */
    let payload;
    if (upload) {
      // Sealed bytes travel as they are, after their JSON fields, so servers need not decode them.
      headers["Content-Type"] = ITEM_TYPE;
      payload = /** @type {BodyInit} */ (/** @type {unknown} */ (frameItem(upload.fields, upload.content)));
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await send(url, { method, headers, body: payload, redirect: "error" });
    if (!response.ok) {
      const text = await response.text();
      let problem = null;
      try {
        problem = text ? JSON.parse(text) : null;
      } catch {
        problem = { detail: text.slice(0, 500) };
      }
      throw new ApiError(response.status, problem, response.headers.get("retry-after"));
    }
    if (auth && token && !origin) escrowWanted = response.headers.get("asecret-escrow") === "wanted";
    if (raw) return new Uint8Array(await response.arrayBuffer());
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    return withTag ? { data, etag: response.headers.get("etag") } : data;
  }

  const id = (/** @type {string} */ value) => encodeURIComponent(value);

  /** @param {string} path @param {unknown} body @param {string} [key] */
  const post = (path, body, key = randomUUID()) =>
    request("POST", path, {
      body,
      auth: "required",
      headers: { "Idempotency-Key": key },
    });
  /** @param {string} path @param {Record<string, unknown>} fields @param {Uint8Array} content @param {string} [key] */
  const postUpload = (path, fields, content, key = randomUUID()) =>
    request("POST", path, { upload: { fields, content }, auth: "required", headers: { "Idempotency-Key": key } });

  return {
    origin: root,
    indexRoot,
    itemsRevision: () => request("GET", "/v1/items", { query: { limit: 1, revision_only: 1 }, auth: "required" }),
    /** The API asked for this agent's key for its person (PUT /v1/me/escrow), on its last answer. */
    get escrowWanted() {
      return escrowWanted;
    },
    async register() {
      const { agent, token } = await request("POST", "/v1/agents", { body: {} });
      return { ...agent, token };
    },
    discovery: () => request("GET", "/.well-known/asecret"),
    me: () => request("GET", "/v1/me", { auth: "required" }),
    /** A new token; the old one works until the new one is first used. */
    rotateToken: () => request("POST", "/v1/me/token", { auth: "required" }),
    /** Delete this agent with every secret it has. */
    deleteAgent: () => request("DELETE", "/v1/me", { auth: "required" }),
    /** @param {string} [cursor] @param {number} [limit] */
    items: (cursor, limit) => request("GET", "/v1/items", { query: { cursor, limit }, auth: "required" }),
    /** @param {string} item */
    item: (item) => request("GET", `/v1/items/${id(item)}`, { auth: "required" }),
    /** @param {string} item */
    versions: (item) => request("GET", `/v1/items/${id(item)}/versions`, { auth: "required" }),
    /** @param {string} item @param {number} [version] */
    content: (item, version) =>
      request("GET", `/v1/items/${id(item)}/content`, { query: { version }, auth: "required", raw: true }),
    /** @param {Record<string, unknown>} fields @param {Uint8Array} content @param {string} [key] */
    createItem: (fields, content, key) => postUpload("/v1/items", fields, content, key),
    /** New fields, and new sealed bytes when the contents change. @param {string} item @param {Record<string, unknown>} fields @param {Uint8Array | undefined} content @param {string} etag */
    updateItem: (item, fields, content, etag) =>
      request("PUT", `/v1/items/${id(item)}`, {
        ...(content ? { upload: { fields, content } } : { body: fields }),
        headers: { "If-Match": etag },
        auth: "required",
      }),
    /** @param {string} item @param {string} etag */
    deleteItem: (item, etag) =>
      request("DELETE", `/v1/items/${id(item)}`, { headers: { "If-Match": etag }, auth: "required" }),
    /** @param {string} accessToken */
    linkPerson: (accessToken) => request("POST", "/v1/me/link", { body: { access_token: accessToken }, auth: "required" }),
    /** @param {string} escrow */
    setEscrow: (escrow) => request("PUT", "/v1/me/escrow", { body: { escrow }, auth: "required" }),
    /** A code for this agent's person to approve at asecret.sh, replacing one still waiting. */
    linkCode: () => request("POST", "/v1/me/link-code", { auth: "required" }),
    /** This agent's latest link code: waiting, approved, declined or expired. */
    linkCodeState: () => request("GET", "/v1/me/link-code", { auth: "required" }),
    unlinkPerson: () => request("DELETE", "/v1/me/link", { auth: "required" }),
    /**
     * Ask the linked person (POST /v1/requests): save a detail, or set up aSecret. The same key
     * brings back the same ask. @param {Record<string, unknown>} body @param {string} key
     */
    ask: (body, key) => post("/v1/requests", body, key),
    /** Where an ask stands. @param {string} ask */
    askStatus: (ask) => request("GET", `/v1/requests/${id(ask)}`, { auth: "required" }),
    /** Stop an ask that still waits. @param {string} ask */
    cancelAsk: (ask) => request("POST", `/v1/requests/${id(ask)}/cancel`, { auth: "required" }),
    /** Say this agent opened the detail its person shared, so the sealed copy goes. @param {string} ask */
    askReceived: (ask) => request("POST", `/v1/requests/${id(ask)}/received`, { auth: "required" }),
    /** How this agent appears to its person; null goes back to its short id. @param {string | null} name */
    rename: (name) => request("PATCH", "/v1/me", { body: { name }, auth: "required" }),
  };
}

/** @typedef {ReturnType<typeof createClient>} Client */
