#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, defaultStorePath } from "./store.mjs";
import { dpapiAvailable } from "./dpapi.mjs";
import { probe, DEFAULT_BUCKET } from "./copilot.mjs";
import { healthOf } from "./pool.mjs";
import { runWithFailover } from "./runner.mjs";
import { createGateway } from "./proxy.mjs";

const USAGE = `copilot-switch - GitHub Copilot multi-account switcher with automatic failover

Usage:
  copilot-switch add (--from-gh [login] | --token <token>) [--label name] [--host github.com]
  copilot-switch list [--json]
  copilot-switch status [--bucket chat|completions|premium_interactions] [--json]
  copilot-switch use <login|label> [--gh]
  copilot-switch current
  copilot-switch remove <login|label>
  copilot-switch run [--bucket b] [--max N] -- <command> [args...]
  copilot-switch proxy [--port 8787] [--bucket b] [--host 127.0.0.1]
  copilot-switch doctor

Notes:
  run    injects GH_TOKEN/GITHUB_TOKEN and switches account on quota/401/403/429.
  proxy  local gateway to the Copilot API; retries another account automatically.
  Tokens are stored per-user with Windows DPAPI.`;
const KNOWN = new Set(["add", "list", "status", "use", "current", "remove", "run", "proxy", "doctor", "help", "--help", "-h"]);

function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const rest = command === argv[0] ? argv.slice(1) : argv;
  const flags = {};
  const positional = [];
  let passthrough = null;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--") {
      passthrough = rest.slice(i + 1);
      break;
    }
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, flags, positional, passthrough };
}

function gh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8", windowsHide: true, timeout: 20000 });
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim();
}

function ghActiveLogin() {
  return gh(["api", "user", "--jq", ".login"]);
}

function ghTokenFor(login) {
  const direct = gh(["auth", "token", "--user", login]);
  if (direct) return direct;
  const candidates = [
    process.env.GH_CONFIG_DIR && path.join(process.env.GH_CONFIG_DIR, "hosts.yml"),
    path.join(process.env.APPDATA || "", "GitHub CLI", "hosts.yml"),
    path.join(os.homedir(), ".config", "gh", "hosts.yml"),
    process.env.OPENBOT_GH_CONFIG_DIR && path.join(process.env.OPENBOT_GH_CONFIG_DIR, "hosts.yml"),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    const m = raw.match(new RegExp(`^        ${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*\\r?\\n\\s+oauth_token:\\s*(\\S+)`, "m"));
    if (m) return m[1];
  }
  return null;
}

function fmtQuota(bucket) {
  if (!bucket) return "-";
  if (bucket.unlimited) return "unlimited";
  return `${Math.round(bucket.remaining)}/${Math.round(bucket.entitlement)}`;
}

function printTable(rows) {
  if (rows.length === 0) {
    process.stdout.write("no accounts\n");
    return;
  }
  const headers = ["", "LOGIN", "PLAN", "CHAT", "COMPLETIONS", "PREMIUM", "STATE"];
  const data = rows.map((r) => [
    r.active ? "*" : " ",
    r.login,
    r.plan || "-",
    fmtQuota(r.buckets?.chat),
    fmtQuota(r.buckets?.completions),
    fmtQuota(r.buckets?.premium_interactions),
    r.state,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...data.map((d) => String(d[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd();
  process.stdout.write(`${line(headers)}\n`);
  process.stdout.write(`${widths.map((w) => "-".repeat(w)).join("  ")}\n`);
  for (const d of data) process.stdout.write(`${line(d)}\n`);
}

function accountRow(account, activeId) {
  const health = account.health || {};
  return {
    active: account.id === activeId,
    id: account.id,
    login: account.login,
    label: account.label,
    host: account.host,
    plan: health.plan || account.health?.plan,
    sku: health.sku,
    buckets: health.buckets || null,
    state: healthOf(account).state,
    reason: health.reason,
    checkedAt: health.checkedAt,
  };
}

async function cmdStatus(store, flags) {
  const bucket = flags.bucket || DEFAULT_BUCKET;
  const accounts = store.accounts();
  if (accounts.length === 0) {
    process.stdout.write("no accounts; add one: copilot-switch add --from-gh <login>\n");
    return 0;
  }
  for (const account of accounts) {
    let token;
    try {
      token = store.token(account);
    } catch (err) {
      store.setHealth(account.id, { ok: false, healthy: false, bucket, reason: err.message, checkedAt: new Date().toISOString() });
      continue;
    }
    const health = await probe(token, { bucket });
    store.setHealth(account.id, health);
  }
  store.save();
  const rows = accounts.map((a) => accountRow(a, store.data.activeId));
  if (flags.json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  else printTable(rows);
  return rows.some((r) => r.state === "healthy") ? 0 : 1;
}

async function main() {
  const { command, flags, positional, passthrough } = parseArgs(process.argv.slice(2));
  const store = new Store().load();

  switch (command) {
    case "add": {
      let token = flags.token;
      let login = positional[0];
      if (flags["from-gh"] !== undefined) {
        const wanted = typeof flags["from-gh"] === "string" ? flags["from-gh"] : positional[0];
        login = wanted || ghActiveLogin();
        if (!login) {
          process.stderr.write("could not determine a gh login; run: gh auth login\n");
          return 2;
        }
        token = ghTokenFor(login);
        if (!token) {
          process.stderr.write(`no gh token for ${login}; run: gh auth login --hostname github.com\n`);
          return 2;
        }
      }
      if (!token) {
        process.stderr.write("no token given. Use --from-gh <login> or --token <token>\n");
        return 2;
      }
      const health = await probe(token, { bucket: flags.bucket || DEFAULT_BUCKET });
      if (health.httpStatus === 401) {
        process.stderr.write("token rejected by GitHub; not added\n");
        return 2;
      }
      const account = store.upsert({
        login: health.login || login || "unknown",
        host: flags.host || "github.com",
        token,
        label: flags.label,
      });
      store.setHealth(account.id, health);
      store.save();
      process.stdout.write(
        `added ${account.login} (${health.buckets?.[health.bucket] ? `${health.bucket} ${fmtQuota(health.buckets[health.bucket])}` : health.reason})\n`
      );
      return 0;
    }

    case "list": {
      const rows = store.accounts().map((a) => accountRow(a, store.data.activeId));
      if (flags.json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      else printTable(rows);
      return 0;
    }

    case "status":
      return cmdStatus(store, flags);

    case "use": {
      const ref = positional[0];
      if (!ref) {
        process.stderr.write("usage: copilot-switch use <login|label> [--gh]\n");
        return 2;
      }
      const account = store.find(ref);
      if (!account) {
        process.stderr.write(`no such account: ${ref}\n`);
        return 2;
      }
      store.setActive(account.id).save();
      if (flags.gh) {
        const out = gh(["auth", "switch", "--hostname", account.host, "--user", account.login]);
        if (out === null) process.stderr.write(`warning: gh auth switch failed for ${account.login}\n`);
      }
      process.stdout.write(`active: ${account.login}\n`);
      return 0;
    }

    case "current": {
      const active = store.active();
      if (!active) {
        process.stdout.write("none\n");
        return 1;
      }
      process.stdout.write(`${active.login}\n`);
      return 0;
    }

    case "remove": {
      const ref = positional[0];
      if (!ref) {
        process.stderr.write("usage: copilot-switch remove <login|label>\n");
        return 2;
      }
      const removed = store.remove(ref);
      store.save();
      process.stdout.write(`removed ${removed.login}\n`);
      return 0;
    }

    case "run": {
      const argv = passthrough || positional;
      if (!argv.length) {
        process.stderr.write("usage: copilot-switch run -- <command> [args...]\n");
        return 2;
      }
      const result = await runWithFailover({
        store,
        argv,
        bucket: flags.bucket || DEFAULT_BUCKET,
        maxAttempts: flags.max ? Number(flags.max) : undefined,
      });
      if (result.ok) process.stderr.write(`[copilot-switch] ok on ${result.account.login}\n`);
      else process.stderr.write(`[copilot-switch] all attempts failed\n`);
      return result.code;
    }

    case "proxy": {
      const port = Number(flags.port || process.env.COPILOT_SWITCH_PORT || 8787);
      const host = flags.host || "127.0.0.1";
      if (store.accounts().length === 0) {
        process.stderr.write("no accounts stored; add one first\n");
        return 2;
      }
      const server = createGateway({
        store,
        bucket: flags.bucket || DEFAULT_BUCKET,
        log: (line) => process.stderr.write(`${line}\n`),
      });
      await new Promise((resolve) => server.listen(port, host, resolve));
      process.stdout.write(`copilot-switch gateway on http://${host}:${port}  (health: /health)\n`);
      process.stdout.write(`point clients at: http://${host}:${port}\n`);
      const shutdown = () => server.close(() => process.exit(0));
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      await new Promise(() => {});
      return 0;
    }

    case "doctor": {
      const file = defaultStorePath();
      process.stdout.write(`store: ${file}${fs.existsSync(file) ? "" : " (not created yet)"}\n`);
      process.stdout.write(`secret scheme: ${dpapiAvailable() ? "Windows DPAPI (per-user)" : "plain (DPAPI unavailable)"}\n`);
      process.stdout.write(`accounts: ${store.accounts().length}\n`);
      const active = store.active();
      process.stdout.write(`active: ${active ? active.login : "none"}\n`);
      const ghUser = ghActiveLogin();
      process.stdout.write(`gh active login: ${ghUser || "not signed in"}\n`);
      process.stdout.write(`node: ${process.version}\n`);
      return 0;
    }

    default:
      process.stdout.write(`${USAGE}\n`);
      return command === "help" || command === "--help" || command === "-h" ? 0 : 2;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`error: ${err.message}\n`);
    process.exitCode = 1;
  });
