import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.mjs";
import { dpapiAvailable } from "../src/dpapi.mjs";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cps-store-"));
  return new Store(path.join(dir, "accounts.json")).load();
}

test("store persists accounts and hides tokens at rest", () => {
  const store = tempStore();
  store.upsert({ login: "alice", token: "ghu_secret_alice", label: "work" });
  store.save();

  const raw = fs.readFileSync(store.file, "utf8");
  assert.equal(raw.includes("ghu_secret_alice"), false, "token must not be plaintext when DPAPI is available");

  const reloaded = new Store(store.file).load();
  const account = reloaded.find("alice");
  assert.ok(account);
  assert.equal(reloaded.token(account), "ghu_secret_alice");
  assert.equal(reloaded.active().login, "alice");
});

test("upsert refreshes an existing login instead of duplicating", () => {
  const store = tempStore();
  store.upsert({ login: "bob", token: "one" });
  store.upsert({ login: "Bob", token: "two" });
  assert.equal(store.accounts().length, 1);
  assert.equal(store.token(store.find("bob")), "two");
});

test("remove falls back to another account and clears active", () => {
  const store = tempStore();
  const a = store.upsert({ login: "a", token: "ta" });
  const b = store.upsert({ login: "b", token: "tb" });
  store.setActive(a.id);
  store.remove("a");
  assert.equal(store.data.activeId, b.id);
  store.remove("b");
  assert.equal(store.data.activeId, null);
});

test("secret scheme is dpapi when the platform supports it", () => {
  const store = tempStore();
  const account = store.upsert({ login: "c", token: "x" });
  const expected = dpapiAvailable() ? "dpapi" : "plain";
  assert.equal(account.token.scheme, expected);
});
