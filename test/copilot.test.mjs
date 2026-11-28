import { test } from "node:test";
import assert from "node:assert/strict";
import { probe } from "../src/copilot.mjs";

function mockFetch({ status = 200, body = {} }) {
  return async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const healthyBody = {
  login: "alice",
  copilot_plan: "individual",
  access_type_sku: "copilot_individual",
  quota_reset_date: "2026-12-01",
  quota_snapshots: {
    chat: { remaining: 190, entitlement: 200, unlimited: false, percent_remaining: 95, has_quota: true },
    completions: { remaining: 2000, entitlement: 2000, unlimited: false, percent_remaining: 100, has_quota: true },
    premium_interactions: { remaining: 50, entitlement: 50, unlimited: false, percent_remaining: 100, has_quota: true },
  },
};

test("probe marks a funded account healthy", async () => {
  const r = await probe("tok", { bucket: "chat", fetchImpl: mockFetch({ body: healthyBody }) });
  assert.equal(r.ok, true);
  assert.equal(r.healthy, true);
  assert.equal(r.login, "alice");
  assert.equal(r.buckets.chat.remaining, 190);
});

test("probe marks an exhausted chat bucket unhealthy", async () => {
  const body = structuredClone(healthyBody);
  body.quota_snapshots.chat = { remaining: -1, entitlement: 200, unlimited: false, percent_remaining: 0, has_quota: false };
  const r = await probe("tok", { bucket: "chat", fetchImpl: mockFetch({ body }) });
  assert.equal(r.ok, true);
  assert.equal(r.healthy, false);
  assert.match(r.reason, /exhausted/);
});

test("probe honours the selected bucket", async () => {
  const body = structuredClone(healthyBody);
  body.quota_snapshots.chat = { remaining: 0, entitlement: 200, unlimited: false, percent_remaining: 0, has_quota: false };
  const r = await probe("tok", { bucket: "completions", fetchImpl: mockFetch({ body }) });
  assert.equal(r.healthy, true);
});

test("probe reports rejected and blocked accounts without throwing", async () => {
  const rejected = await probe("tok", { fetchImpl: mockFetch({ status: 401, body: {} }) });
  assert.equal(rejected.healthy, false);
  assert.match(rejected.reason, /rejected/);

  const blocked = await probe("tok", { fetchImpl: mockFetch({ status: 403, body: {} }) });
  assert.equal(blocked.healthy, false);
  assert.match(blocked.reason, /blocked/);
});

test("probe survives a network error", async () => {
  const r = await probe("tok", {
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(r.healthy, false);
  assert.match(r.reason, /network/);
});
