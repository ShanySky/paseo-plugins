import type { PluginServerContext } from "@getpaseo/plugin/server";
import { CHAT_TIMESTAMPS_SETTINGS } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(CHAT_TIMESTAMPS_SETTINGS);
  return () => {};
}
