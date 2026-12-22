# Mobile File Drop

Mobile File Drop lets AI agents share any local file on the Paseo daemon host (including files outside the workspace) as a temporary HTTP download link over Tailscale or LAN.

## How it works

1. On interactive agent launch, the plugin registers the `share_file_to_mobile` tool and injects a concise usage hint.
2. When you ask to download a file to your phone, the agent registers the file path and receives an expiring `http://<tailscale-ip>:<port>/d/<token>/<filename>` URL.
3. The built-in Node.js HTTP server starts on demand, streams files with `Content-Disposition: attachment` and HTTP `Range` resume support, expires links after the configured TTL (default 60 minutes), and shuts down automatically after idle timeout (default 30 minutes).
