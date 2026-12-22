#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const bridgePath = path.join(os.homedir(), ".paseo", "mobile-file-drop", "bridge.json");
const targetFilePath = process.argv[2];

if (!targetFilePath) {
  console.error("Usage: node cli-register.mjs <file-path>");
  process.exit(1);
}

let bridge;
try {
  const raw = await fs.readFile(bridgePath, "utf8");
  bridge = JSON.parse(raw);
} catch {
  console.error(
    "Mobile File Drop bridge is not running. Please check whether the mobile-file-drop plugin is enabled in Paseo.",
  );
  process.exit(2);
}

const response = await fetch(`http://127.0.0.1:${bridge.port}/_internal/register`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-bridge-secret": bridge.secret,
  },
  body: JSON.stringify({
    filePath: targetFilePath,
    cwd: process.cwd(),
  }),
  signal: AbortSignal.timeout(10000),
});

const payload = await response.json();
if (!response.ok) {
  console.error(payload.error || `Request failed with status ${response.status}`);
  process.exit(1);
}

console.log(JSON.stringify(payload, null, 2));
