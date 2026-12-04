// What this agent keeps: its secrets, encrypted on the way in and decrypted on the way out. The API
// only ever sees ciphertext; every name and value is sealed here first.

import { idsNamed } from "./name-index.js";
import * as core from "./core.js";
import { UsageError } from "./errors.js";

/** The largest secret a server keeps. */
export const MAX_SECRET = 64 * 1024;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * @typedef {{ agentKey: string }} Keys
 * @typedef {{ name: string, kind: "secret", type: string, size: number, sha256: string, tags: string[], note: string }} Meta
 * @typedef {{ item: any, meta: Meta | null, itemKey: Uint8Array | null }} Opened
 */

/** The key saved with this agent's credentials. @param {any} saved @returns {Keys} */
export function keysOf(saved) {
  const keys = saved?.keys;
  if (!keys?.agent) throw new Error("This machine has the agent's token but not its key. Restore it with: asecret connect --restore <file>");
  return { agentKey: keys.agent };
}

/** The key for a new agent. */
export function newKeys() {
  return { agent: core.newKey() };
}

/**
 * This agent's key, sealed to its person's recovery key and sent to aSecret, when the person turned
 * agent recovery on and has no copy from this agent yet. Only their browser opens it. Returns the
 * new me view, or null when there was nothing to send.
 * @param {import("./api.js").Client} client @param {any} saved @param {any} me
 */
export async function shareKeys(client, saved, me) {
  if (!me?.linked?.person_key || me.linked.escrow || !saved?.keys?.agent) return null;
  return client.setEscrow(await core.sealToReceiveKey(me.linked.person_key, new TextEncoder().encode(JSON.stringify(saved.keys))));
}

/** A short, stable way to tell two keys apart. @param {string} key */
export async function keyFingerprint(key) {
  return (await core.sha256Hex(core.fromBase64url(key))).slice(0, 16).match(/.{4}/g)?.join("-") ?? "";
}

/** One item with its metadata decrypted, or null metadata when it does not decrypt. @param {any} item @param {Keys} keys @returns {Promise<Opened>} */
export async function opened(item, keys) {
  try {
    const itemKey = await core.itemKeyOf(item, keys);
    return { item, meta: await core.openMeta(itemKey, item.meta), itemKey };
  } catch {
    return { item, meta: null, itemKey: null };
  }
}

/** Every secret this agent has, decrypted, newest change first. @param {import("./api.js").Client} client @param {Keys} keys */
export async function secrets(client, keys) {
  /** @type {Opened[]} */
  const all = [];
  let cursor;
  do {
    const page = await client.items(cursor, 200);
    all.push(...(await Promise.all(page.data.map((/** @type {any} */ item) => opened(item, keys)))));
    cursor = page.next_cursor;
  } while (cursor);
  return all.filter((entry) => entry.meta?.kind === "secret");
}

/** The secret with this name, or null. @param {import("./api.js").Client} client @param {Keys} keys @param {string} name */
export async function find(client, keys, name) {
  const [id] = await idsNamed(client, keys.agentKey, name, () => secrets(client, keys));
  if (!id) return null;
  const entry = await opened(await client.item(id), keys);
  return entry.meta?.kind === "secret" && entry.meta.name === name ? entry : null;
}

/** The secret with this name, or a usage error that says how to save it. @param {import("./api.js").Client} client @param {Keys} keys @param {string} name */
export async function named(client, keys, name) {
  const found = await find(client, keys, name);
  if (!found) throw new UsageError(`No secret named ${name}. See them with: asecret list`);
  return found;
}

/** A secret's name: the way an environment variable is named. @param {string | undefined} name */
export function checkSecretName(name) {
  if (!SECRET_NAME.test(name ?? ""))
    throw new UsageError(`Name the secret the way an environment variable is named, such as OPENAI_API_KEY.`);
  return /** @type {string} */ (name);
}

/** Validate a value before storing it. @param {string} value */
export function secretBytes(value) {
  if (!value) throw new UsageError("The secret is empty. Nothing was saved.");
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > MAX_SECRET) throw new UsageError(`A secret can be up to ${size(MAX_SECRET)}. Nothing was saved.`);
  return bytes;
}

/** `512 B`, `1.2 KiB`, `3.4 MiB`. @param {number} bytes */
export function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

/**
 * Seal and store a new secret.
 * @param {import("./api.js").Client} client @param {Keys} keys
 * @param {{ name: string, bytes: Uint8Array, key?: string, type?: string, note?: string }} input
 */
export async function saveSecret(client, keys, { name, bytes, key, type = "text/plain", note = "" }) {
  /** @type {Meta} */
  const meta = { name, kind: "secret", type, size: bytes.length, sha256: await core.sha256Hex(bytes), tags: [], note };
  const sealed = await core.sealItem(keys.agentKey, meta, bytes);
  const item = await client.createItem({ wrap: sealed.wrap, wrapped_key: sealed.wrapped_key, meta: sealed.meta }, sealed.content, key);
  return { item, meta };
}

/** The decrypted value of a secret, checked against the fingerprint saved with it. @param {import("./api.js").Client} client @param {Opened} entry @param {number} [version] */
export async function readSecret(client, entry, version) {
  if (!entry.itemKey || !entry.meta) throw new Error("This secret does not decrypt with this agent's key.");
  let meta = entry.meta;
  if (version !== undefined && version !== entry.item.version) {
    const old = (await client.versions(entry.item.id)).data.find((/** @type {any} */ v) => v.version === version);
    if (!old && version > entry.item.version) throw new UsageError(`There's no version ${version} yet: the latest is ${entry.item.version}.`);
    if (!old) throw new UsageError(`Version ${version} isn't kept anymore: a replaced version stays 30 days. See what's kept: asecret list ${entry.meta.name}`);
    meta = await core.openMeta(entry.itemKey, old.meta);
  }
  const bytes = await core.openContent(entry.itemKey, await client.content(entry.item.id, version));
  if ((await core.sha256Hex(bytes)) !== meta.sha256) throw new Error("The value does not match its saved fingerprint.");
  return { bytes, meta };
}

/**
 * Save a new value for a secret. It keeps its key; the value before is kept for 30 days.
 * @param {import("./api.js").Client} client @param {Opened} entry @param {{ bytes: Uint8Array, etag: string, type?: string, note?: string }} change
 */
export async function updateSecret(client, entry, { bytes, etag, type, note }) {
  if (!entry.itemKey || !entry.meta) throw new Error("This secret does not decrypt with this agent's key.");
  /** @type {Meta} */
  const meta = { ...entry.meta, ...(type ? { type } : {}), ...(note !== undefined ? { note } : {}), size: bytes.length, sha256: await core.sha256Hex(bytes) };
  const input = { wrap: entry.item.wrap, wrapped_key: entry.item.wrapped_key, meta: await core.sealMeta(entry.itemKey, meta) };
  return { item: await client.updateItem(entry.item.id, input, await core.sealContent(entry.itemKey, bytes), etag), meta };
}
