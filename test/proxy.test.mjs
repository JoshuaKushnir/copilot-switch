import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.mjs";
import { createGateway } from "../src/proxy.mjs";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cps-proxy-"));
  return new Store(path.join(dir, "accounts.json")).load();
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("gateway fails over to the next account on upstream 429", async () => {
  let upstreamAuth = [];
  const upstream = http.createServer((req, res) => {
    upstreamAuth.push(req.headers.authorization);
    if (req.headers.authorization === "Bearer tok-a") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rate limited" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, account: req.headers.authorization }));
  });
  const upstreamPort = await listen(upstream);

  const store = tempStore();
  const a = store.upsert({ login: "a", token: "ga" });
  const b = store.upsert({ login: "b", token: "gb" });
  store.save();

  const sessionTokens = ["tok-a", "tok-b"];
  const fetchImpl = async () =>
    new Response(JSON.stringify({ token: sessionTokens.shift(), expires_at: Math.floor(Date.now() / 1000) + 3600 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const gateway = createGateway({ store, base: `http://127.0.0.1:${upstreamPort}`, fetchImpl, log: () => {} });
  const gatewayPort = await listen(gateway);

  const res = await fetch(`http://127.0.0.1:${gatewayPort}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [] }),
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.account, "Bearer tok-b");
  assert.deepEqual(upstreamAuth, ["Bearer tok-a", "Bearer tok-b"]);
  assert.ok(store.find("a").health.failedUntil, "first account should be cooling down");

  const health = await fetch(`http://127.0.0.1:${gatewayPort}/health`).then((r) => r.json());
  assert.equal(health.accounts.length, 2);
  assert.equal(health.bucket, "chat");

  await new Promise((r) => gateway.close(r));
  await new Promise((r) => upstream.close(r));
  assert.ok(a.id && b.id);
});

test("gateway returns 503 when no accounts are stored", async () => {
  const store = tempStore();
  const gateway = createGateway({ store, base: "http://127.0.0.1:1", log: () => {} });
  const port = await listen(gateway);
  const res = await fetch(`http://127.0.0.1:${port}/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(res.status, 503);
  await new Promise((r) => gateway.close(r));
});
