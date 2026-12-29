# Chat Timestamps

Chat Timestamps keeps message timestamps permanently visible in Paseo's web and desktop chat timeline instead of hiding them behind hover states, and formats cross-day timestamps with a clear five-tier local-calendar convention.

## How it works

- **AI reply footers (`turn-footer`)**: Keeps Paseo's turn duration visible and displays the completion timestamp right beside it (for example `工作了 18s · 昨天 18:54`), without modifying Paseo's installation files or replacing native timeline renderers.
- **User messages (`user-message-trailing-row`)**: Pins the formatted timestamp flush right beneath each sent user bubble while keeping action buttons (Rewind / Copy) revealed on hover or keyboard focus.
- **Five-tier cross-day formatting** (computed by local calendar days, DST-safe):
  - Today: `18:54`
  - Yesterday: `昨天 18:54`
  - 2–6 days ago: `周六 18:54`
  - Earlier this year (≥7 days): `12月19日 18:54` (or `12-19 18:54` in compact style)
  - Previous years: `2025年12月19日 18:54` (or `2025-12-19 18:54` in compact style)
- **Hover tooltip & midnight refresh**: Hovering any timestamp shows the full precision date and time (`2026-12-28 周一 18:54:12`). Labels refresh automatically across local midnight and when returning to the window on a new day.

## Settings

Configured per daemon host under Settings -> Plugins -> 聊天消息时间:

- Enable always-visible timestamps (`enabled`, default on).
- Show AI reply timestamps beside turn duration (`showAssistantTimestamp`, default on).
- Show user message timestamps (`showUserTimestamp`, default on).
- Cross-day date style: Natural Chinese (`12月19日 18:54`) or Compact Numeric (`12-19 18:54`).

## Data access and limits

- Reads rendered message timestamps from the active client UI only; sends no data to external servers and runs no background daemon jobs beyond persisting plugin settings.
- Applies to web and desktop Paseo clients only; mobile native clients (iOS / Android) are skipped safely without side effects.
