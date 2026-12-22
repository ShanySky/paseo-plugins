import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const mobileFileDropSettingsSchema = z.object({
  /** 监听端口（建议固定端口以便 Windows 防火墙一次放行，默认 18765）。 */
  port: z.number().int().min(1024).max(65535).catch(18765),
  /** 分享链接有效时长（分钟，默认 60 分钟）。 */
  linkTtlMinutes: z.number().int().min(1).max(1440).catch(60),
  /** 无下载与注册活动后的自动休眠时间（分钟，0 表示不自动关闭，默认 30 分钟）。 */
  idleShutdownMinutes: z.number().int().min(0).max(1440).catch(30),
  /** 手动覆盖下载链接主机 IP 或域名；留空时自动探测 Tailscale IPv4。 */
  hostOverride: z.string().catch(""),
  /** 是否在交互式会话启动时注入工具与精简使用提示。 */
  injectAgentGuidance: z.boolean().catch(true),
});

export type MobileFileDropPreferences = z.output<typeof mobileFileDropSettingsSchema>;

export const MOBILE_FILE_DROP_DEFAULTS: Readonly<MobileFileDropPreferences> = {
  port: 18765,
  linkTtlMinutes: 60,
  idleShutdownMinutes: 30,
  hostOverride: "",
  injectAgentGuidance: true,
};

export const MOBILE_FILE_DROP_SETTINGS = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: mobileFileDropSettingsSchema,
});

/**
 * 将读取到的原始设置规范化为完整配置对象，缺失或非法字段回退到默认值。
 */
export function parseMobileFileDropSettings(raw: unknown): MobileFileDropPreferences {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return mobileFileDropSettingsSchema.parse(raw);
  }
  return { ...MOBILE_FILE_DROP_DEFAULTS };
}
