import type { PluginServerContext } from "@getpaseo/plugin/server";
import { USER_MARKDOWN_SETTINGS } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(USER_MARKDOWN_SETTINGS);
  return () => {};
}
