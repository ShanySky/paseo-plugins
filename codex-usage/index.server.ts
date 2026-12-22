import type { PluginServerContext } from "@getpaseo/plugin/server";
import { CodexUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  const source = new CodexUsageSource();
  server.registerUsageSource(source.registration());
  return () => {
    source.dispose();
  };
}
