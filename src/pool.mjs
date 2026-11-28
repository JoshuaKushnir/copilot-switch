import { DEFAULT_BUCKET } from "./copilot.mjs";

export const COOLDOWN_MS = 5 * 60 * 1000;

const RETRYABLE_PATTERNS = [
  /\b401\b/,
  /\b403\b/,
  /\b429\b/,
  /rate limit/i,
  /rate-limit/i,
  /quota/i,
  /out of (?:credits|requests|chat)/i,
  /premium requests?/i,
  /used all/i,
  /exceeded/i,
  /usage limit/i,
  /no copilot access/i,
  /not entitled/i,
  /unauthorized/i,
  /token (?:expired|invalid|rejected)/i,
  /bad credentials/i,
];

/** True when command output looks like an account problem worth another account. */
export function isRetryableOutput(text) {
  if (!text) return false;
  return RETRYABLE_PATTERNS.some((re) => re.test(text));
}

export function healthOf(account, { bucket = null } = {}) {
  const h = account.health;
  if (!h || !h.checkedAt) return { state: "unknown", remaining: null };
  if (h.failedUntil && Date.parse(h.failedUntil) > Date.now()) {
    return { state: "cooldown", remaining: null, until: h.failedUntil };
  }
  if (!h.ok) return { state: "dead", remaining: null, reason: h.reason };
  // Ranking may ask about a different bucket than the one last probed, so read
  // that bucket's stored quota instead of trusting the probe's overall verdict.
  const asked = bucket && h.buckets && bucket !== h.bucket ? h.buckets[bucket] : null;
  if (asked) {
    const usable = Boolean(asked.unlimited || asked.remaining > 0 || asked.percent > 0);
    return {
      state: usable ? "healthy" : "exhausted",
      remaining: asked.remaining ?? null,
      reason: usable ? "ok" : `${bucket} quota exhausted`,
    };
  }
  return { state: h.healthy ? "healthy" : "exhausted", remaining: h.buckets?.[h.bucket]?.remaining ?? null, reason: h.reason };
}

const RANK = { healthy: 0, unknown: 1, exhausted: 2, cooldown: 3, dead: 4 };

/**
 * Orders accounts for failover: usable first, then unknown, then exhausted/dead.
 * Keeps the given account at the front when it is still usable.
 */
export function orderAccounts(accounts, { currentId = null, bucket = null } = {}) {
  const scored = accounts.map((account, index) => {
    const health = healthOf(account, { bucket });
    return { account, index, rank: RANK[health.state] ?? 1, remaining: Number(health.remaining ?? 0) };
  });
  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (b.remaining !== a.remaining) return b.remaining - a.remaining;
    return a.index - b.index;
  });
  if (currentId) {
    const idx = scored.findIndex((s) => s.account.id === currentId);
    if (idx > 0 && scored[idx].rank <= RANK.unknown) {
      const [cur] = scored.splice(idx, 1);
      scored.unshift(cur);
    }
  }
  return scored.map((s) => s.account);
}

/** Next account after `currentId` that is not dead/cooldown; null when none left. */
export function nextAccount(accounts, currentId, opts = {}) {
  const ordered = orderAccounts(accounts, opts);
  const usable = ordered.filter((a) => {
    const state = healthOf(a, { bucket: opts.bucket }).state;
    return state === "healthy" || state === "unknown" || state === "exhausted";
  });
  if (!currentId) return usable[0] || null;
  const startIndex = usable.findIndex((a) => a.id === currentId);
  if (startIndex === -1) return usable[0] || null;
  return usable.slice(startIndex + 1).find((a) => a.id !== currentId) || null;
}

export function markFailed(account, reason) {
  account.health = {
    ...(account.health || {}),
    ok: true,
    healthy: false,
    bucket: account.health?.bucket || DEFAULT_BUCKET,
    reason: reason || "failed at runtime",
    checkedAt: new Date().toISOString(),
    failedUntil: new Date(Date.now() + COOLDOWN_MS).toISOString(),
  };
  return account;
}

export { DEFAULT_BUCKET };
