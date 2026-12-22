import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { getDropServerStatusRpc, stopDropServerRpc } from "../shared/contracts";
import {
  MOBILE_FILE_DROP_SETTINGS,
  type MobileFileDropPreferences,
} from "../shared/settings";

function parseIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < min || num > max) return null;
  return num;
}

interface ReadySettingsBodyProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  values: MobileFileDropPreferences;
  revision: string;
  saving: boolean;
  saveError: string | null;
  onSave: (next: MobileFileDropPreferences, revision: string) => Promise<boolean>;
  onReset: () => Promise<boolean>;
}

function ReadySettingsBody({
  theme,
  layout,
  values,
  revision,
  saving,
  saveError,
  onSave,
  onReset,
}: ReadySettingsBodyProps) {
  const toast = useToast();
  const fetchStatus = useRpc(getDropServerStatusRpc);
  const stopServer = useRpc(stopDropServerRpc);
  const statusQuery = useQuery({
    queryKey: ["mobile-file-drop", "status"],
    queryFn: () => fetchStatus({}),
  });

  const [portDraft, setPortDraft] = useState(() => String(values.port));
  const [ttlDraft, setTtlDraft] = useState(() => String(values.linkTtlMinutes));
  const [idleDraft, setIdleDraft] = useState(() => String(values.idleShutdownMinutes));
  const [hostDraft, setHostDraft] = useState(() => values.hostOverride);

  const portRef = useRef<SettingsInputHandle>(null);
  const ttlRef = useRef<SettingsInputHandle>(null);
  const idleRef = useRef<SettingsInputHandle>(null);
  const hostRef = useRef<SettingsInputHandle>(null);

  useEffect(() => {
    const nextPort = String(values.port);
    const nextTtl = String(values.linkTtlMinutes);
    const nextIdle = String(values.idleShutdownMinutes);
    const nextHost = values.hostOverride;

    setPortDraft(nextPort);
    setTtlDraft(nextTtl);
    setIdleDraft(nextIdle);
    setHostDraft(nextHost);

    portRef.current?.replaceText(nextPort);
    ttlRef.current?.replaceText(nextTtl);
    idleRef.current?.replaceText(nextIdle);
    hostRef.current?.replaceText(nextHost);
  }, [revision, values.port, values.linkTtlMinutes, values.idleShutdownMinutes, values.hostOverride]);

  const handleToggleGuidance = async (injectAgentGuidance: boolean) => {
    try {
      const ok = await onSave({ ...values, injectAgentGuidance }, revision);
      if (!ok) {
        toast.error(saveError ?? "更新会话引导开关失败，请重试");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveInputs = async () => {
    const port = parseIntInRange(portDraft, 1024, 65535);
    if (port === null) {
      toast.error("监听端口必须为 1024 - 65535 之间的整数");
      return;
    }
    const linkTtlMinutes = parseIntInRange(ttlDraft, 1, 1440);
    if (linkTtlMinutes === null) {
      toast.error("链接有效时长必须为 1 - 1440 分钟之间的整数");
      return;
    }
    const idleShutdownMinutes = parseIntInRange(idleDraft, 0, 1440);
    if (idleShutdownMinutes === null) {
      toast.error("闲置自动休眠时间必须为 0 - 1440 分钟之间的整数");
      return;
    }

    try {
      const ok = await onSave(
        {
          ...values,
          port,
          linkTtlMinutes,
          idleShutdownMinutes,
          hostOverride: hostDraft.trim(),
        },
        revision,
      );
      if (!ok) {
        toast.error(saveError ?? "保存设置失败，请重试");
        return;
      }
      await statusQuery.refetch();
      toast.show("已保存设置", { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReset = async () => {
    try {
      const ok = await onReset();
      if (!ok) {
        toast.error(saveError ?? "恢复默认配置失败，请重试");
        return;
      }
      await statusQuery.refetch();
      toast.show("已恢复默认配置", { variant: "info" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopServer = async () => {
    try {
      const res = await stopServer({});
      await statusQuery.refetch();
      toast.show(res.stopped ? "已停止下载服务" : "下载服务当前未运行", {
        variant: "info",
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const statusData = statusQuery.data;
  const statusLabel = statusQuery.isLoading
    ? "正在检查..."
    : statusData?.running
      ? `运行中（端口 ${statusData.port}，活跃链接 ${statusData.activeLinkCount} 个）`
      : `休眠中（按需启动，活跃链接 ${statusData?.activeLinkCount ?? 0} 个）`;
  const hostHint = statusData?.resolvedHost
    ? `当前解析主机：${statusData.resolvedHost}`
    : (statusData?.hostError ?? "将在生成链接时自动探测 Tailscale IPv4");

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 24,
        gap: 20,
      }}
    >
      <SettingsSection
        title="下载服务状态"
        info="按需在后台启动轻量 HTTP 流式下载服务，支持大文件 Range 断点续传与强制保存下载。"
      >
        <SettingsCard>
          <SettingsRow label="服务状态" hint={`${statusLabel} · ${hostHint}`} />
          <SettingsAction
            label="立即停止下载服务并清空临时链接"
            actionLabel="停止"
            disabled={!statusData?.running}
            onPress={() => {
              void handleStopServer();
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="网络与生命周期配置"
        info="建议固定端口后在 Windows 防火墙一次性放行 Tailscale 网段（100.64.0.0/10）入站访问。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用工具与会话引导（injectAgentGuidance）"
            hint="向非后台交互式会话注入 share_file_to_mobile 工具及精简使用说明。"
            value={values.injectAgentGuidance}
            disabled={saving}
            onValueChange={(next) => {
              void handleToggleGuidance(next);
            }}
          />
          <SettingsInput
            ref={portRef}
            label="监听端口（1024 - 65535）"
            hint="默认 18765，修改保存后将在下次生成链接时生效。"
            initialValue={String(values.port)}
            placeholder="18765"
            disabled={saving}
            onChangeText={setPortDraft}
          />
          <SettingsInput
            ref={ttlRef}
            label="链接有效时长（分钟，1 - 1440）"
            hint="默认 60 分钟，过期后自动返回 410 并失效。"
            initialValue={String(values.linkTtlMinutes)}
            placeholder="60"
            disabled={saving}
            onChangeText={setTtlDraft}
          />
          <SettingsInput
            ref={idleRef}
            label="闲置自动休眠时间（分钟，0 表示不关闭）"
            hint="默认 30 分钟，无下载或注册活动后自动关闭监听端口。"
            initialValue={String(values.idleShutdownMinutes)}
            placeholder="30"
            disabled={saving}
            onChangeText={setIdleDraft}
          />
          <SettingsInput
            ref={hostRef}
            label="手动覆盖主机 IP / 域名（可选）"
            hint="留空则自动调用 tailscale ip -4 探测；若需走局域网 IP 可在此填写。"
            initialValue={values.hostOverride}
            placeholder="留空自动探测 Tailscale IP"
            disabled={saving}
            onChangeText={setHostDraft}
          />
          <SettingsAction
            label="应用并保存输入配置"
            actionLabel={saving ? "保存中..." : "保存"}
            disabled={saving}
            onPress={() => {
              void handleSaveInputs();
            }}
          />
          {saveError ? <SettingsRow label="最近一次保存错误" hint={saveError} /> : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="重置">
        <SettingsCard>
          <SettingsAction
            label="恢复默认配置"
            actionLabel="重置"
            disabled={saving}
            onPress={() => {
              void handleReset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

export function MobileFileDropSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(MOBILE_FILE_DROP_SETTINGS);

  if (settings.status !== "ready") {
    return <Loading />;
  }

  return (
    <ReadySettingsBody
      theme={theme}
      layout={layout}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      onSave={(next, rev) => settings.save(next, rev)}
      onReset={() => settings.reset()}
    />
  );
}
