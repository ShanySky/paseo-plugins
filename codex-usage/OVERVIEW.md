Codex Usage reports ChatGPT Codex subscription quota windows (5-hour and 7-day), reset timestamps, and remaining credits in Paseo UI and `list_profiles` without depending on any external gateway service.

## What it does

- Registers a `codex-usage` usage source via Paseo's `registerUsageSource` API for both host-wide usage cards and `codex` agent profile resolution (`list_profiles`).
- Reads the local `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) login store on demand, even when `OPENAI_BASE_URL` is configured in the environment.
- Queries `https://chatgpt.com/backend-api/wham/usage` directly (with automatic HTTP/HTTPS proxy environment variable and Windows WinINET system proxy support) to collect 5-hour window, 7-day window, `resetsAt`, and `credits` balance.

## Low-frequency anti-risk-control design

- Runs no background polling timers.
- Caches responses (including failure cooldowns) in memory for 12 minutes so repeated UI views or profile lookups do not trigger frequent upstream requests.
- Never retries failed requests in a loop. On network errors, timeouts, Cloudflare non-JSON/HTML challenges, or expired/rejected tokens, it immediately stops remote requests and falls back to the latest local rate-limit snapshot in `~/.codex/sessions/` (guiding you to run `codex login` when the token is expired or rejected).

## Requirements and privacy

- Requires Paseo `>=0.20.3` with plugins enabled on the host daemon.
- Reads `~/.codex/auth.json` and `~/.codex/sessions/` locally on the daemon host and sends the bearer token only to `https://chatgpt.com/backend-api/wham/usage`.
- Never persists, exposes, or logs access tokens, refresh tokens, or proxy credentials in plugin inputs, usage reports, or logs.
