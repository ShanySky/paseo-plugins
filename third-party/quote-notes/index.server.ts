import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readMobileSentImage, type ScopedPaseoLike } from "./server/mobile-image";
import { mobileImageRpc, quoteAttachmentSearchRpc } from "./shared/mobile-rpc";
import { preferences } from "./shared/preferences";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(preferences);
  server.handle(quoteAttachmentSearchRpc, async () => ({ items: [] }));
  server.handle(mobileImageRpc, async (input, context) =>
    readMobileSentImage(input, { paseo: context.paseo as unknown as ScopedPaseoLike }),
  );
  return () => {};
}
