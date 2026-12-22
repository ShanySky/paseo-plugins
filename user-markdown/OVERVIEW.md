# User Markdown

User Markdown beautifies sent user message bubbles on web and desktop Paseo clients and renders Markdown inside them, while keeping Paseo's native user message component intact so quote-notes annotations remain visible.

## How it works

Instead of replacing the `user_message` timeline item through a timeline transformer, User Markdown leaves Paseo's native `[data-testid="user-message"]` React tree untouched. On web and desktop clients it visually hides the plain-text node when a message has non-empty text and mounts a rendered Markdown view alongside it, with hover controls to toggle raw text or copy the message and code blocks.

It also adds a composer pill button (`Markdown 预览`) that opens a live popover rendering the current composer text with Paseo's built-in Markdown component.

## Settings

Settings are stored per daemon host under Settings -> Plugins -> User Markdown:

- Enable user message beautification and Markdown rendering (`enabled`, default on).
- Bubble appearance preset: Card, Rail, or Minimal (`styleVariant`, default Card).
- Show hover actions for raw/rendered toggle and copy (`showActions`, default on).
- Show composer Markdown preview pill (`composerPreview`, default on).

## Data access and limits

- Reads the message text of rendered user messages in the active client DOM and the current draft prompt text from the composer API when the preview popover is opened.
- Sends no data to external servers and runs no daemon-side background processes beyond persisting plugin settings.
- Markdown bubble rendering runs on web and desktop clients only; the composer preview pill works across Paseo clients.
