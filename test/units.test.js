import assert from "node:assert/strict";
import test from "node:test";
import { detectAgent } from "../src/main.js";
import * as storage from "../src/storage.js";
import * as person from "../src/server.js";

test("sizes read the way the docs write them", () => {
  assert.equal(storage.size(0), "0 B");
  assert.equal(storage.size(1536), "1.5 KiB");
  assert.equal(storage.size(25 * 1024 * 1024), "25 MiB");
  assert.equal(storage.size(1024 ** 3), "1 GiB");
});

test("secrets take environment-variable names", () => {
  assert.equal(storage.checkSecretName("OPENAI_API_KEY"), "OPENAI_API_KEY");
  assert.equal(storage.checkSecretName("_private2"), "_private2");
  assert.throws(() => storage.checkSecretName("open ai"), /environment variable/);
  assert.throws(() => storage.checkSecretName("2FA"), /environment variable/);
  assert.throws(() => storage.checkSecretName(undefined), /environment variable/);
  assert.equal(storage.MAX_SECRET, 64 * 1024);
});

test("server origins and ask states read plainly", () => {
  assert.equal(person.serverOrigin("https://server.example"), "https://server.example");
  assert.throws(() => person.serverOrigin("http://server.example"), /https:\/\//);
  assert.throws(() => person.serverOrigin("https://server.example/path"), /no path/);
  assert.equal(person.describe({ state: "awaiting_owner" }, undefined), "Waiting for your person.");
  assert.equal(
    person.describe({ state: "confirmed", result: { order_id: "1846", delivery_address_status: "accepted" } }, { id: "x", what: "address", operation: "", recipient: "northline", created_at: "" }),
    "northline accepted the address for order 1846.",
  );
  assert.equal(person.describe({ state: "confirmed", result: { detail_status: "saved" } }, undefined), "Your person saved it in aSecret.");
  assert.ok(person.finished("declined") && !person.finished("awaiting_owner"));
  assert.match(person.linkFile("/c", "https://127.0.0.1:8443"), /\/c\/servers\/127\.0\.0\.1_8443\.json$/);
});

test("waiting stops when the ask is decided", async () => {
  const states = ["awaiting_owner", "awaiting_owner", "confirmed"];
  let checks = 0;
  const final = await person.waitFor(async () => ({ state: states[checks++] }), { every: 0, sleep: async () => {} });
  assert.equal(final.state, "confirmed");
  assert.equal(checks, 3);
});

test("the agent running the CLI is named from its environment", () => {
  assert.equal(detectAgent({ CLAUDECODE: "1" }), "claude-code");
});

test("links to a person's own server are kept one file per server", () => {
  assert.match(person.linkFile("/c", "https://server.example"), /\/c\/servers\/server\.example\.json$/);
});
