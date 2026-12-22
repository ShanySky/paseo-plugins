import {
  type AgentToolDefinition,
  type PluginSessionOpenRequest,
  defineAgentTool,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type { MobileFileDropPreferences } from "../shared/settings";
import type { DropServerManager } from "./http-server";

export const MOBILE_FILE_DROP_MARKER = "[mobile-file-drop]";

/**
 * 生成注入到交互式会话的精简引导提示词。
 */
export function buildAgentGuidancePrompt(cliScriptPath?: string): string {
  const fallbackLine = cliScriptPath
    ? `若当前模型未加载该工具，可运行 \`node "${cliScriptPath}" "<文件路径>"\` 获取下载链接。`
    : "";
  return [
    `${MOBILE_FILE_DROP_MARKER} 手机端下载电脑本地文件约定：`,
    "- 当用户要求将电脑端文件下载到手机、生成临时下载链接、通过 Tailscale 下载，或需要远程保存电脑本地文件（尤其是工作区外文件）时，禁止只发 `file://` 本地路径，请优先调用 `share_file_to_mobile` 工具注册该文件。",
    ...(fallbackLine ? [`- ${fallbackLine}`] : []),
    "- 拿到返回的 `downloadUrl` 后，直接以标准 Markdown 链接（`[文件名](downloadUrl)`）发给用户点击下载。",
  ].join("\n");
}

/**
 * 创建供 Agent 调用的 `share_file_to_mobile` 工具定义。
 */
export function createShareFileTool(manager: DropServerManager): AgentToolDefinition {
  return defineAgentTool({
    name: "share_file_to_mobile",
    title: "生成手机端下载链接",
    description:
      "将电脑端任意本地文件（支持工作区外文件、~/ 路径及绝对路径）注册为临时 HTTP 下载链接，供手机端通过 Tailscale 直接下载保存。",
    input: z.object({
      filePath: z.string().min(1).describe("电脑端要分享给手机下载的本地文件路径"),
    }),
    async execute(input, context) {
      try {
        const result = await manager.registerFile(input.filePath, {
          cwd: context.agent.cwd,
        });
        return {
          text: [
            `已生成手机端下载链接：${result.downloadUrl}`,
            `文件名：${result.fileName}（${result.sizeBytes} bytes）`,
            `过期时间：${result.expiresAt}`,
          ].join("\n"),
          structuredContent: result,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          text: `生成下载链接失败：${message}`,
          isError: true,
        };
      }
    },
  });
}

/**
 * 在交互式会话启动时注入 `share_file_to_mobile` 工具与精简提示词（带去重标记）。
 */
export function evaluateAgentOpenBefore(
  request: PluginSessionOpenRequest,
  prefs: MobileFileDropPreferences,
  shareTool: AgentToolDefinition,
  cliScriptPath?: string,
): PluginSessionOpenRequest | undefined {
  if (!prefs.injectAgentGuidance) {
    return undefined;
  }
  if (request.background || request.purpose !== "interactive") {
    return undefined;
  }

  const existingPrompts = request.appendSystemPrompt ?? [];
  const hasPrompt = existingPrompts.some((entry) => entry.includes(MOBILE_FILE_DROP_MARKER));
  const nextPrompts = hasPrompt
    ? existingPrompts
    : [...existingPrompts, buildAgentGuidancePrompt(cliScriptPath)];

  const existingTools = request.tools ?? [];
  const hasTool = existingTools.some((tool) => tool.name === shareTool.name);
  const nextTools = hasTool ? existingTools : [...existingTools, shareTool];

  if (hasPrompt && hasTool) {
    return undefined;
  }

  return {
    ...request,
    appendSystemPrompt: nextPrompts,
    tools: nextTools,
  };
}
