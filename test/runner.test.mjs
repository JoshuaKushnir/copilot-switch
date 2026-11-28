import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Store } from "../src/store.mjs";
import { runWithFailover } from "../src/runner.mjs";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cps-run-"));
  return new Store(path.join(dir, "accounts.json")).load();
}

// Fake spawn: returns the scripted result for the account named in COPILOT_SWITCH_ACCOUNT.
function fakeSpawn(script) {
  return (file, args, opts) => {
    const login = opts.env.COPILOT_SWITCH_ACCOUNT;
    const outcome = script[login] || { code: 0, stdout: "" };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      if (outcome.stdout) child.stdout.write(outcome.stdout);
      if (outcome.stderr) child.stderr.write(outcome.stderr);
      child.stdout.end();
      child.stderr.end();
      setTimeout(() => child.emit("close", outcome.code ?? 0), 5);
    });
    return child;
  };
}

test("failover retries the next account on a quota error and succeeds", async () => {
  const store = tempStore();
  const a = store.upsert({ login: "a", token: "ta" });
  const b = store.upsert({ login: "b", token: "tb" });
  store.save();

  const quiet = { stdout: { write() {} }, stderr: { write() {} } };
  const spawnImpl = fakeSpawn({
    a: { code: 1, stderr: "Error: 429 quota exceeded for chat" },
    b: { code: 0, stdout: "worked" },
  });

  const result = await runWithFailover({
    store,
    argv: ["fake-copilot", "hello"],
    spawnImpl,
    env: {},
    log: () => {},
    out: quiet.stdout,
    errOut: quiet.stderr,
  });

  assert.equal(result.ok, true);
  assert.equal(result.account.login, "b");
  assert.equal(result.attempts, 2);
  assert.equal(store.data.activeId, b.id);
  assert.equal(store.find("a").health.healthy, false);
  assert.ok(store.find("a").health.failedUntil, "failed account should be cooling down");
});

test("a non-retryable error stops without switching accounts", async () => {
  const store = tempStore();
  store.upsert({ login: "a", token: "ta" });
  store.upsert({ login: "b", token: "tb" });
  store.save();

  const quiet = { stdout: { write() {} }, stderr: { write() {} } };
  const spawnImpl = fakeSpawn({
    a: { code: 1, stderr: "SyntaxError: unexpected token <" },
    b: { code: 0 },
  });

  const result = await runWithFailover({ store, argv: ["x"], spawnImpl, env: {}, log: () => {}, out: quiet.stdout, errOut: quiet.stderr });
  assert.equal(result.ok, false);
  assert.equal(result.account.login, "a");
  assert.equal(result.attempts, 1);
});

test("all accounts failing retryably ends with a failure code", async () => {
  const store = tempStore();
  store.upsert({ login: "a", token: "ta" });
  store.upsert({ login: "b", token: "tb" });
  store.save();

  const quiet = { stdout: { write() {} }, stderr: { write() {} } };
  const spawnImpl = fakeSpawn({
    a: { code: 1, stderr: "HTTP 401 Unauthorized" },
    b: { code: 1, stderr: "HTTP 401 Unauthorized" },
  });

  const result = await runWithFailover({ store, argv: ["x"], spawnImpl, env: {}, log: () => {}, out: quiet.stdout, errOut: quiet.stderr });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2);
});

test("a successful run does not turn an exhausted probe into healthy", async () => {
  const store = tempStore();
  const a = store.upsert({ login: "a", token: "ta" });
  store.setHealth(a.id, {
    ok: true,
    healthy: false,
    bucket: "chat",
    reason: "chat quota exhausted",
    checkedAt: new Date().toISOString(),
    buckets: { chat: { remaining: 0 } },
  });
  store.save();

  const quiet = { stdout: { write() {} }, stderr: { write() {} } };
  const result = await runWithFailover({
    store,
    argv: ["x"],
    spawnImpl: fakeSpawn({ a: { code: 0 } }),
    env: {},
    log: () => {},
    out: quiet.stdout,
    errOut: quiet.stderr,
  });
  assert.equal(result.ok, true);
  assert.equal(store.find("a").health.healthy, false);
  assert.ok(store.find("a").health.lastOkAt);
});

test("run refuses when no accounts are stored", async () => {
  const store = tempStore();
  await assert.rejects(() => runWithFailover({ store, argv: ["x"], log: () => {} }), /no accounts/);
});
