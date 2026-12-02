// Encryption for an agent's secrets. The same file runs in Node and in a browser: it uses only
// WebCrypto and never touches the network. Every secret gets its own AES-256-GCM key, which the
// agent key wraps. The X25519 half (a "receive key" pair) seals bytes so only the holder of a
// private key can open them: an agent's keys, sealed to its person's recovery key (the escrow).

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const KEY = 'asecret-item-key/1';
const META = 'asecret-item-meta/1';
const CONTENT = 'asecret-item-content/1';
const RECEIVE = 'asecret-receive/1';

export function toBase64url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('Damaged encrypted data');
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function randomBytes(length) {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

/** A new 256-bit key, as base64url. */
export function newKey() {
  return toBase64url(randomBytes(32));
}

async function seal(rawKey, bytes, label) {
  const iv = randomBytes(12);
  const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(label) }, key, bytes),
  );
  return concat(iv, sealed);
}

async function open(rawKey, sealed, label) {
  if (!(sealed instanceof Uint8Array) || sealed.length < 28) throw new Error('Damaged encrypted data');
  const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  try {
    return new Uint8Array(
      await subtle.decrypt(
        { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: encoder.encode(label) },
        key,
        sealed.subarray(12),
      ),
    );
  } catch {
    throw new Error('This data does not decrypt with this key');
  }
}

export async function sha256Hex(bytes) {
  const hash = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** An X25519 key pair: the public key is shared, the private key stays here. A person's recovery key is one. */
export async function newReceiveKeys() {
  const pair = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  return {
    public: toBase64url(new Uint8Array(await subtle.exportKey('raw', pair.publicKey))),
    private: toBase64url(new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey))),
  };
}

async function agreedKey(privateKey, peerRaw, ephemeralRaw, recipientRaw) {
  const peer = await subtle.importKey('raw', peerRaw, { name: 'X25519' }, false, []);
  const bits = await subtle.deriveBits({ name: 'X25519', public: peer }, privateKey, 256);
  const material = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: concat(ephemeralRaw, recipientRaw), info: encoder.encode(RECEIVE) },
      material,
      256,
    ),
  );
}

/** Seal bytes (an item key, or an agent's keys for escrow) so only the holder of the private key can open them. */
export async function sealToReceiveKey(publicKey, itemKey) {
  const recipient = fromBase64url(publicKey);
  if (recipient.length !== 32) throw new Error('Damaged receive key');
  const ephemeral = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const ephemeralRaw = new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey));
  const key = await agreedKey(ephemeral.privateKey, recipient, ephemeralRaw, recipient);
  return toBase64url(concat(ephemeralRaw, await seal(key, itemKey, RECEIVE)));
}

async function openFromReceiveKey(envelope, keys) {
  if (!keys.receivePrivate || !keys.receivePublic) throw new Error('This agent has no receive key');
  if (envelope.length < 32 + 28) throw new Error('Damaged encrypted data');
  const ephemeralRaw = envelope.subarray(0, 32);
  const privateKey = await subtle.importKey(
    'pkcs8',
    fromBase64url(keys.receivePrivate),
    { name: 'X25519' },
    false,
    ['deriveBits'],
  );
  const key = await agreedKey(privateKey, ephemeralRaw, ephemeralRaw, fromBase64url(keys.receivePublic));
  return open(key, envelope.subarray(32), RECEIVE);
}

export async function wrapItemKey(agentKey, itemKey) {
  return toBase64url(await seal(fromBase64url(agentKey), itemKey, KEY));
}

/**
 * The raw key of a stored item. `item.wrap` says how it was wrapped: "agent" with the agent key,
 * "receive" to an X25519 key (how an escrow opens). `keys` holds `agentKey`, or `receivePrivate`
 * and `receivePublic`.
 */
export async function itemKeyOf(item, keys) {
  const wrapped = fromBase64url(item.wrapped_key);
  if (item.wrap === 'receive') return openFromReceiveKey(wrapped, keys);
  if (item.wrap !== 'agent') throw new Error('Unknown key wrapping');
  return open(fromBase64url(keys.agentKey), wrapped, KEY);
}

export async function sealMeta(itemKey, meta) {
  return toBase64url(await seal(itemKey, encoder.encode(JSON.stringify(meta)), META));
}

export async function openMeta(itemKey, sealedMeta) {
  return JSON.parse(decoder.decode(await open(itemKey, fromBase64url(sealedMeta), META)));
}

export async function sealContent(itemKey, bytes) {
  return seal(itemKey, bytes, CONTENT);
}

export async function openContent(itemKey, sealedBytes) {
  return open(itemKey, sealedBytes, CONTENT);
}

/** A new secret: its own key, wrapped with the agent key, with sealed metadata and value. */
export async function sealItem(agentKey, meta, bytes) {
  const itemKey = randomBytes(32);
  return {
    itemKey,
    wrap: 'agent',
    wrapped_key: await wrapItemKey(agentKey, itemKey),
    meta: await sealMeta(itemKey, meta),
    content: await sealContent(itemKey, bytes),
  };
}

/**
 * An upload as raw bytes: a 4-byte big-endian length, that many bytes of JSON fields, then the
 * sealed contents. Servers stream the contents without decoding them, which keeps uploads cheap.
 */
export const ITEM_TYPE = 'application/asecret-item';

export function frameItem(fields, content) {
  const head = encoder.encode(JSON.stringify(fields));
  const out = new Uint8Array(4 + head.length + content.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(content, 4 + head.length);
  return out;
}

/** The fields and contents of a framed upload. */
export function unframeItem(bytes) {
  if (bytes.length < 4) throw new Error('The upload is too short.');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (length > 65536 || bytes.length < 4 + length) throw new Error('The upload header is damaged.');
  return { fields: JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))), content: bytes.subarray(4 + length) };
}
