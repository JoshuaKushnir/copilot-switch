import { spawn } from "node:child_process";
import { orderAccounts, isRetryableOutput } from "./pool.mjs";

const COOLDOWN_MS = 5 * 60 * 1000;

function runOnce({ argv, token, env, spawnImpl, account, out = process.stdout, errOut = process.stderr }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(argv[0], argv.slice(1), {
        env: {
          ...env,
          GH_TOKEN: token,
          GITHUB_TOKEN: token,
          COPILOT_SWITCH_ACCOUNT: account.login,
        },
        stdio: ["inherit", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      resolve({ code: 127, output: err.message });
      return;
    }
    let output = "";
    child.stdout.on("data", (d) => {
      output += d.toString();
      out.write(d);
    });
    child.stderr.on("data", (d) => {
      output += d.toString();
      errOut.write(d);
    });
    child.on("error", (err) => resolve({ code: 127, output: `${output}${err.message}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

/**
 * Runs a command under the best account; on a retryable failure (quota, 401/403/429,
 * bad credentials) it switches to the next account and retries.
 */
export async function runWithFailover({
  store,
  argv,
  bucket = "chat",
  maxAttempts,
  env = process.env,
  spawnImpl = spawn,
  out = process.stdout,
  errOut = process.stderr,
  log = (line) => process.stderr.write(`${line}\n`),
}) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error("no command given (use: copilot-switch run -- <command>)");
  const accounts = store.accounts();
  if (accounts.length === 0) throw new Error("no accounts stored; add one with: copilot-switch add --from-gh <login>");

  const ordered = orderAccounts(accounts, { currentId: store.data.activeId, bucket });
  const attempts = Math.max(1, Math.min(maxAttempts || ordered.length, ordered.length));
  let last = null;
  let tried = 0;

  for (let i = 0; i < attempts; i += 1) {
    const account = ordered[i];
    tried = i + 1;
    let token;
    try {
      token = store.token(account);
    } catch (err) {
      last = { account, code: 1, output: err.message };
      log(`[copilot-switch] skip ${account.login}: ${err.message}`);
      continue;
    }

    log(`[copilot-switch] attempt ${i + 1}/${attempts} as ${account.login}`);
    const result = await runOnce({ argv, token, env, spawnImpl, account, out, errOut });

    if (result.code === 0) {
      // Exit 0 proves the command worked, not that quota is funded: keep a probed
      // "exhausted" verdict instead of overwriting it.
      const prior = account.health || {};
      store.setHealth(account.id, {
        ...prior,
        ok: true,
        healthy: prior.healthy ?? true,
        bucket,
        reason: prior.reason || "ok",
        checkedAt: new Date().toISOString(),
        failedUntil: undefined,
        lastOkAt: new Date().toISOString(),
      });
      if (store.data.activeId !== account.id && accounts.length > 1) {
        // Keep the working account as the default for next time.
        store.data.activeId = account.id;
      }
      store.save();
      return { ok: true, account, code: 0, attempts: i + 1 };
    }

    last = { account, ...result };
    const retryable = isRetryableOutput(result.output);
    store.setHealth(account.id, {
      ...(account.health || {}),
      ok: true,
      healthy: false,
      bucket,
      reason: `exit ${result.code}`,
      checkedAt: new Date().toISOString(),
      failedUntil: retryable ? new Date(Date.now() + COOLDOWN_MS).toISOString() : account.health?.failedUntil,
    });
    store.save();

    if (!retryable) {
      log(`[copilot-switch] non-retryable failure (exit ${result.code}); not switching accounts`);
      break;
    }
    const more = i + 1 < attempts;
    log(`[copilot-switch] ${account.login} failed (exit ${result.code}); ${more ? "switching account" : "no accounts left"}`);
  }

  return { ok: false, account: last?.account || null, code: last?.code ?? 1, attempts: tried };
}
