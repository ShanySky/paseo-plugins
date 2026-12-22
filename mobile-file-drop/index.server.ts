import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { createShareFileTool, evaluateAgentOpenBefore } from "./server/agent-integration";
import {
  BridgeControlServer,
  DEFAULT_BRIDGE_DIR,
  DropServerManager,
  ensurePrivateDirectory,
} from "./server/http-server";
import { getDropServerStatusRpc, stopDropServerRpc } from "./shared/contracts";
import {
  MOBILE_FILE_DROP_DEFAULTS,
  MOBILE_FILE_DROP_SETTINGS,
  type MobileFileDropPreferences,
  mobileFileDropSettingsSchema,
  parseMobileFileDropSettings,
} from "./shared/settings";

const CLI_BRIDGE_SCRIPT_PATH = path.join(DEFAULT_BRIDGE_DIR, "cli-register.mjs");

const CLI_BRIDGE_SCRIPT_SOURCE = `#!/usr/bin/env node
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

const response = await fetch(\`http://127.0.0.1:\${bridge.port}/_internal/register\`, {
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
  console.error(payload.error || \`Request failed with status \${response.status}\`);
  process.exit(1);
}

console.log(JSON.stringify(payload, null, 2));
`;

async function ensureBridgeInfrastructure(bridgeServer: BridgeControlServer): Promise<string | undefined> {
  try {
    await ensurePrivateDirectory(DEFAULT_BRIDGE_DIR);
    await writeFile(CLI_BRIDGE_SCRIPT_PATH, CLI_BRIDGE_SCRIPT_SOURCE, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      await chmod(CLI_BRIDGE_SCRIPT_PATH, 0o600);
    }
    await bridgeServer.start();
    return CLI_BRIDGE_SCRIPT_PATH;
  } catch (err) {
    console.error("[mobile-file-drop] Failed to start bridge infrastructure:", err);
    return undefined;
  }
}

export default function contribute(server: PluginServerContext) {
  const settingsStore = server.registerSettings(MOBILE_FILE_DROP_SETTINGS);
  let currentPrefs: MobileFileDropPreferences = { ...MOBILE_FILE_DROP_DEFAULTS };

  const applyState = (state: PluginSettingsState<typeof mobileFileDropSettingsSchema>) => {
    if (state.status === "ready") {
      currentPrefs = parseMobileFileDropSettings(state.values);
    } else {
      console.error(`[mobile-file-drop] Invalid settings state: ${state.error}`);
      currentPrefs = { ...MOBILE_FILE_DROP_DEFAULTS };
    }
  };

  const initialLoad = settingsStore
    .read()
    .then(applyState)
    .catch((err) => {
      console.error("[mobile-file-drop] Failed to read initial settings:", err);
      currentPrefs = { ...MOBILE_FILE_DROP_DEFAULTS };
    });

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    applyState(state);
  });

  const getPrefs = async (): Promise<MobileFileDropPreferences> => {
    await initialLoad;
    return currentPrefs;
  };

  const manager = new DropServerManager(getPrefs);
  const bridgeServer = new BridgeControlServer(manager);
  const shareTool = createShareFileTool(manager);
  const bridgeReady = ensureBridgeInfrastructure(bridgeServer);

  server.handle(getDropServerStatusRpc, async () => {
    return manager.getStatus();
  });

  server.handle(stopDropServerRpc, async () => {
    const stopped = await manager.stop();
    return { stopped };
  });

  const removeAgentOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    const [prefs, cliPath] = await Promise.all([getPrefs(), bridgeReady]);
    return evaluateAgentOpenBefore(request, prefs, shareTool, cliPath);
  });

  return () => {
    unsubscribeSettings();
    removeAgentOpenHook();
    void bridgeServer.stop();
    void manager.stop();
  };
}
