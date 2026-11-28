import { test } from "node:test";
import assert from "node:assert/strict";
import { isRetryableOutput, orderAccounts, nextAccount, healthOf } from "../src/pool.mjs";

function account(login, health = null) {
  return { id: login, login, label: login, health };
}

const healthy = {
  ok: true,
  healthy: true,
  bucket: "chat",
  checkedAt: new Date().toISOString(),
  buckets: { chat: { remaining: 100 } },
};
const exhausted = {
  ok: true,
  healthy: false,
  bucket: "chat",
  reason: "chat quota exhausted",
  checkedAt: new Date().toISOString(),
  buckets: { chat: { remaining: 0 } },
};
const dead = { ok: false, healthy: false, reason: "token rejected", checkedAt: new Date().toISOString() };

test("retryable detection matches quota, auth and rate limits", () => {
  for (const text of [
    "Error: 429 Too Many Requests",
    "quota exceeded for chat",
    "you have used all your premium requests",
    "HTTP 401 Unauthorized",
    "rate limit reached",
    "bad credentials",
    "no copilot access for this account",
  ]) {
    assert.equal(isRetryableOutput(text), true, text);
  }
  for (const text of ["SyntaxError: unexpected token", "ENOENT no such file", "AssertionError [ERR_ASSERTION]"]) {
    assert.equal(isRetryableOutput(text), false, text);
  }
});

test("ordering puts healthy accounts first, dead last", () => {
  const ordered = orderAccounts([account("dead", dead), account("ex", exhausted), account("ok", healthy)]);
  assert.deepEqual(
    ordered.map((a) => a.login),
    ["ok", "ex", "dead"]
  );
});

test("ordering prefers more remaining quota among healthy accounts", () => {
  const low = { ...healthy, buckets: { chat: { remaining: 10 } } };
  const high = { ...healthy, buckets: { chat: { remaining: 900 } } };
  const ordered = orderAccounts([account("low", low), account("high", high)]);
  assert.deepEqual(
    ordered.map((a) => a.login),
    ["high", "low"]
  );
});

test("nextAccount walks past dead accounts and returns null at the end", () => {
  const a = account("a", healthy);
  const b = account("b", dead);
  const c = account("c", healthy);
  assert.equal(nextAccount([a, b, c], a.id).login, "c");
  assert.equal(nextAccount([a, b, c], c.id), null);
});

test("cooldown hides a recently failed account", () => {
  const cooled = {
    ok: true,
    healthy: true,
    bucket: "chat",
    checkedAt: new Date().toISOString(),
    failedUntil: new Date(Date.now() + 60000).toISOString(),
    buckets: { chat: { remaining: 100 } },
  };
  assert.equal(healthOf(account("x", cooled)).state, "cooldown");
});

test("ranking on one bucket prefers an account that still has that bucket", () => {
  const checked = new Date().toISOString();
  // probed on chat: out of chat, but 2000 completions remain
  const a = account("main", {
    ok: true,
    healthy: false,
    bucket: "chat",
    reason: "chat quota exhausted",
    checkedAt: checked,
    buckets: {
      chat: { remaining: -1, entitlement: 200, percent: 0, unlimited: false },
      completions: { remaining: 2000, entitlement: 2000, percent: 100, unlimited: false },
    },
  });
  // an account with no entitlements at all (no quota snapshots returned)
  const b = account("empty", {
    ok: true,
    healthy: false,
    bucket: "chat",
    reason: "chat quota exhausted",
    checkedAt: checked,
    buckets: { chat: null, completions: null, premium_interactions: null },
  });

  assert.equal(healthOf(a, { bucket: "completions" }).state, "healthy");
  assert.equal(healthOf(b, { bucket: "completions" }).state, "exhausted");
  assert.equal(healthOf(a, { bucket: "chat" }).state, "exhausted");

  assert.deepEqual(orderAccounts([b, a], { bucket: "completions" }).map((x) => x.login), ["main", "empty"]);
  // when both are exhausted on the asked bucket, order is not meaningful; only
  // that neither is reported healthy matters.
  assert.deepEqual(
    orderAccounts([a, b], { bucket: "chat" }).map((x) => healthOf(x, { bucket: "chat" }).state),
    ["exhausted", "exhausted"],
  );
});
