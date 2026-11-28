export const COPILOT_API = "https://api.github.com";
export const COPILOT_CHAT_BASE = "https://api.githubcopilot.com";
export const DEFAULT_BUCKET = "chat";

export const BUCKETS = ["chat", "premium_interactions", "completions"];

export function copilotHeaders(token, { integrationId = "vscode-chat" } = {}) {
  return {
    authorization: `token ${token}`,
    accept: "application/json",
    "user-agent": "GitHubCopilotChat/0.26.7",
    "editor-version": "vscode/1.99.0",
    "copilot-integration-id": integrationId,
    "x-github-api-version": "2022-11-28",
  };
}

function bucketView(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const remaining = Number(snapshot.remaining ?? snapshot.quota_remaining ?? 0);
  const entitlement = Number(snapshot.entitlement ?? 0);
  const unlimited = Boolean(snapshot.unlimited);
  const percent = Number(snapshot.percent_remaining ?? 0);
  return {
    remaining,
    entitlement,
    unlimited,
    percent,
    hasQuota: Boolean(snapshot.has_quota) && (unlimited || remaining > 0 || percent > 0),
  };
}

/**
 * Reads Copilot entitlement + remaining quota for one GitHub token.
 * Never throws on auth/quota problems: returns a status object.
 */
export async function probe(token, { bucket = DEFAULT_BUCKET, fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const url = `${COPILOT_API}/copilot_internal/user`;
  let res;
  try {
    res = await fetchImpl(url, {
      headers: copilotHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { ok: false, bucket, healthy: false, httpStatus: 0, reason: `network: ${err.message}` };
  }

  if (!res.ok) {
    const reason =
      res.status === 401
        ? "token rejected"
        : res.status === 403
          ? "Copilot blocked for this account"
          : res.status === 404
            ? "no Copilot entitlement"
            : `HTTP ${res.status}`;
    return { ok: false, bucket, healthy: false, httpStatus: res.status, reason };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, bucket, healthy: false, httpStatus: res.status, reason: "unreadable response" };
  }

  const snapshots = body.quota_snapshots || {};
  const buckets = {};
  for (const name of BUCKETS) buckets[name] = bucketView(snapshots[name]);

  const selected = buckets[bucket] || null;
  const healthy = Boolean(selected && (selected.unlimited || selected.remaining > 0 || selected.percent > 0));

  return {
    ok: true,
    httpStatus: res.status,
    bucket,
    healthy,
    login: body.login,
    plan: body.copilot_plan,
    sku: body.access_type_sku,
    resetDate: body.quota_reset_date,
    buckets,
    reason: healthy ? "ok" : `${bucket} quota exhausted`,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Exchanges a GitHub OAuth token for a short-lived Copilot session token.
 */
export async function exchangeSessionToken(token, { fetchImpl = globalThis.fetch, timeoutMs = 20000, integrationId = "vscode-chat" } = {}) {
  const res = await fetchImpl(`${COPILOT_API}/copilot_internal/v2/token`, {
    headers: copilotHeaders(token, { integrationId }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`session exchange failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const body = await res.json();
  return { token: body.token, expiresAt: Number(body.expires_at) };
}
