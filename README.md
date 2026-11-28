# copilot-switch

Multi-account GitHub Copilot switcher with automatic failover. Zero dependencies, Node 20+.

Each account's GitHub token is stored per-user with Windows DPAPI (never plaintext). The tool reads live Copilot entitlement/quota from the Copilot internal API, picks a usable account, and moves to the next one when an account hits quota, rate limit, or an auth failure.

## Commands

```powershell
copilot-switch add --from-gh <login> [--label work]   # import a gh-authenticated account
copilot-switch add --token <token> [--label other]    # import a PAT / OAuth token
copilot-switch list [--json]                          # cached view, no network
copilot-switch status [--bucket chat] [--json]        # live probe of every account
copilot-switch use <login|label> [--gh]               # set the default account
copilot-switch current
copilot-switch remove <login|label>
copilot-switch run [--bucket chat] [--max N] -- <command...>
copilot-switch proxy [--port 8787] [--bucket chat]
copilot-switch doctor
```

## Automatic failover

**1. Wrapper mode** — injects `GH_TOKEN`/`GITHUB_TOKEN` and retries on failure:

```powershell
copilot-switch run -- gh copilot suggest "list files"
copilot-switch run -- npx some-copilot-client
```

Retryable signatures: `401`, `403`, `429`, `rate limit`, `quota`, `premium requests`, `out of credits`, `no copilot access`, `not entitled`, `bad credentials`, `token expired/invalid/rejected`. Any other non-zero exit is returned unchanged without switching.

A failed account gets a 5-minute cooldown; the account that succeeds becomes the default for the next run.

**2. Gateway mode** — a local reverse proxy in front of `api.githubcopilot.com`:

```powershell
copilot-switch proxy --port 8787
# client base URL: http://127.0.0.1:8787
# pool status:     http://127.0.0.1:8787/health
```

It exchanges the chosen account's GitHub token for a short-lived Copilot session token, forwards the request, and on upstream `401/403/429` replays it with the next account.

**Ordering:** healthy accounts first (most remaining quota), then unknown, then exhausted, then cooling-down, then dead. The current account stays first while it is still usable.

## Storage

- `%APPDATA%\copilot-switch\accounts.json` (override with `COPILOT_SWITCH_HOME`).
- Tokens encrypted with DPAPI `CurrentUser`; `doctor` reports the scheme.
- Tokens are never printed by any command or log line.

## Adding a second account

```powershell
gh auth login                                  # sign in as the second account
copilot-switch add --from-gh <second-login>
copilot-switch status
```

Each account needs its own Copilot entitlement; an account without Copilot is reported as `dead` and skipped.

## Limits

- The VS Code Copilot extension keeps its own token in VS Code SecretStorage and is **not** switched by this tool. Use wrapper mode for CLIs, or gateway mode for clients that accept a custom base URL.
- Session exchange (`/copilot_internal/v2/token`) returns `403` for an account with no remaining quota; the gateway then fails over (or returns `403` if it is the only account).
- Probing quota calls GitHub's internal Copilot endpoints, which are undocumented and may change.

## Tests

```powershell
node --test test/
```

21 tests: store/DPAPI round-trip, quota probe (healthy/exhausted/401/403/network), ordering and cooldown, retryable classification, failover against a scripted child process, and gateway failover against a local upstream returning `429`.
