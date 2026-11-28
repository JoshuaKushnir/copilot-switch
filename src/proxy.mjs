import http from "node:http";
import https from "node:https";
import { orderAccounts, healthOf } from "./pool.mjs";
import { exchangeSessionToken, COPILOT_CHAT_BASE } from "./copilot.mjs";

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "authorization",
  "accept-encoding",
  "keep-alive",
  "proxy-connection",
  "upgrade",
]);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function forward({ base, path, method, headers, body }) {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? https : http;
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path,
        method,
        headers,
      },
      (res) => resolve({ res, stream: res })
    );
    req.on("error", reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

/**
 * Local gateway in front of the Copilot API. Requests carry no account token;
 * the gateway picks a healthy account, and on 401/403/429 retries with the next one.
 */
export function createGateway({
  store,
  bucket = "chat",
  base = COPILOT_CHAT_BASE,
  fetchImpl = globalThis.fetch,
  log = () => {},
  integrationId = "vscode-chat",
}) {
  const sessions = new Map();

  async function sessionFor(account) {
    const cached = sessions.get(account.id);
    if (cached && cached.expiresAt * 1000 - 60000 > Date.now()) return cached.token;
    const s = await exchangeSessionToken(store.token(account), { fetchImpl, integrationId });
    sessions.set(account.id, s);
    return s.token;
  }

  function fail(account, reason) {
    account.health = {
      ...(account.health || {}),
      ok: true,
      healthy: false,
      bucket,
      reason,
      checkedAt: new Date().toISOString(),
      failedUntil: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    };
    store.setHealth(account.id, account.health);
    store.save();
  }

  const server = http.createServer(async (req, res) => {
    if (req.url === "/health" || req.url === "/") {
      const rows = orderAccounts(store.accounts(), { currentId: store.data.activeId, bucket }).map((a) => ({
        login: a.login,
        label: a.label,
        state: healthOf(a, { bucket }).state,
        remaining: healthOf(a, { bucket }).remaining,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bucket, accounts: rows }, null, 2));
      return;
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      res.writeHead(400).end(`body read failed: ${err.message}`);
      return;
    }

    const candidates = orderAccounts(store.accounts(), { currentId: store.data.activeId, bucket });
    if (candidates.length === 0) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no accounts stored" }));
      return;
    }

    let lastStatus = 502;
    let lastText = "no upstream attempt";
    for (let i = 0; i < candidates.length; i += 1) {
      const account = candidates[i];
      let sessionToken;
      try {
        sessionToken = await sessionFor(account);
      } catch (err) {
        fail(account, `session exchange failed: ${err.message}`);
        lastText = err.message;
        lastStatus = err.status || 403;
        log(`[copilot-switch] ${account.login}: session failed (${err.message})`);
        continue;
      }

      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
      headers.authorization = `Bearer ${sessionToken}`;
      headers["copilot-integration-id"] = integrationId;
      headers["editor-version"] = headers["editor-version"] || "vscode/1.99.0";
      headers["user-agent"] = headers["user-agent"] || "GitHubCopilotChat/0.26.7";

      let upstream;
      try {
        upstream = await forward({ base, path: req.url, method: req.method, headers, body });
      } catch (err) {
        lastText = err.message;
        lastStatus = 502;
        log(`[copilot-switch] ${account.login}: upstream error (${err.message})`);
        continue;
      }

      const status = upstream.res.statusCode || 502;
      const retryable = status === 401 || status === 403 || status === 429;
      if (retryable && i + 1 < candidates.length) {
        upstream.res.resume();
        fail(account, `upstream HTTP ${status}`);
        lastStatus = status;
        lastText = `upstream HTTP ${status}`;
        log(`[copilot-switch] ${account.login}: HTTP ${status}; failing over`);
        continue;
      }

      res.writeHead(status, upstream.res.headers);
      upstream.stream.pipe(res);
      return;
    }

    res.writeHead(lastStatus, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "all accounts failed", detail: lastText }));
  });

  return server;
}
