import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { SubagentState, SubagentStep } from "../shared/contracts";
import { useAgySubagentsSubscription, useIsAgyAgent } from "./use-subagents";

const LONG_DETAIL_COLLAPSE_THRESHOLD = 160;
const MAX_INDENT_DEPTH = 5;

interface FlattenedSubagentNode {
  item: SubagentState;
  depth: number;
}

function buildIndentedSubagentList(subagents: readonly SubagentState[]): FlattenedSubagentNode[] {
  const byId = new Map<string, SubagentState>();
  const childrenByParent = new Map<string, SubagentState[]>();

  for (const item of subagents) {
    byId.set(item.id, item);
  }

  const roots: SubagentState[] = [];
  for (const item of subagents) {
    if (byId.has(item.parentId)) {
      const list = childrenByParent.get(item.parentId);
      if (list) list.push(item);
      else childrenByParent.set(item.parentId, [item]);
    } else {
      roots.push(item);
    }
  }

  const ordered: FlattenedSubagentNode[] = [];
  const visited = new Set<string>();

  function visit(node: SubagentState, depth: number) {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push({ item: node, depth: Math.min(depth, MAX_INDENT_DEPTH) });
    const children = childrenByParent.get(node.id) ?? [];
    for (const child of children) {
      visit(child, depth + 1);
    }
  }

  for (const root of roots) {
    visit(root, 0);
  }
  for (const item of subagents) {
    if (!visited.has(item.id)) {
      visit(item, 0);
    }
  }

  return ordered;
}

function formatLastLogTime(iso?: string): string {
  if (!iso) return "未知";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  const ss = String(parsed.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function getStatusMeta(
  status: SubagentState["status"],
  theme: PluginTheme,
): { label: string; color: string; icon: string } {
  switch (status) {
    case "running":
      return { label: "运行中", color: theme.colors.statusWarning, icon: "Loader" };
    case "done":
      return { label: "已完成", color: theme.colors.statusSuccess, icon: "CheckCircle2" };
    case "error":
      return { label: "异常", color: theme.colors.statusDanger, icon: "AlertCircle" };
  }
}

function getStepMeta(
  step: SubagentStep,
  theme: PluginTheme,
): { badge: string; color: string; icon: string } {
  switch (step.type) {
    case "tool":
      return { badge: step.name ?? "工具", color: theme.colors.accent, icon: "Wrench" };
    case "thinking":
      return { badge: "思考", color: theme.colors.foregroundMuted, icon: "Brain" };
    case "text":
      return { badge: "回复", color: theme.colors.foreground, icon: "MessageSquare" };
    case "error":
      return { badge: "错误", color: theme.colors.statusDanger, icon: "AlertTriangle" };
  }
}

function shouldCollapseDetailByDefault(step: SubagentStep): boolean {
  if (step.type === "thinking") return true;
  if (!step.detail) return false;
  return step.detail.length > LONG_DETAIL_COLLAPSE_THRESHOLD || step.detail.includes("\n");
}

function pickDefaultExpandedIds(subagents: readonly SubagentState[]): Set<string> {
  const runningIds = subagents.filter((item) => item.status === "running").map((item) => item.id);
  if (runningIds.length > 0) {
    return new Set(runningIds);
  }
  const latest = subagents[subagents.length - 1];
  return latest ? new Set([latest.id]) : new Set();
}

interface StepRowProps {
  step: SubagentStep;
  expanded: boolean;
  onToggle: () => void;
  theme: PluginTheme;
  compact: boolean;
}

function StepRow({ step, expanded, onToggle, theme, compact }: StepRowProps) {
  const meta = getStepMeta(step, theme);
  const hasDetail = Boolean(step.detail && step.detail.length > 0);
  const baseFont = theme.fontSize?.sm ?? (compact ? 12 : 12);
  const codeFont = theme.fontSize?.code ?? (compact ? 11 : 12);

  return (
    <View
      style={{
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingVertical: compact ? 6 : 8,
        gap: 4,
      }}
    >
      <Pressable
        accessibilityRole={hasDetail ? "button" : "text"}
        disabled={!hasDetail}
        onPress={hasDetail ? onToggle : undefined}
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 6,
        }}
      >
        <View style={{ marginTop: 2 }}>
          <Icon name={meta.icon} size={13} color={meta.color} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text style={{ color: meta.color, fontSize: baseFont, fontWeight: "600" }}>
              {meta.badge}
            </Text>
            {step.timestamp ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, baseFont - 1) }}>
                {formatLastLogTime(step.timestamp)}
              </Text>
            ) : null}
            {hasDetail ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, baseFont - 1) }}>
                {expanded ? "收起详情" : "展开详情"}
              </Text>
            ) : null}
          </View>
          <Text
            style={{
              color: step.type === "thinking" ? theme.colors.foregroundMuted : theme.colors.foreground,
              fontSize: baseFont,
            }}
            numberOfLines={expanded ? undefined : 2}
          >
            {step.type === "thinking" && !expanded ? "已折叠思考过程（点击展开）" : step.summary}
          </Text>
        </View>
        {hasDetail ? (
          <View style={{ marginTop: 2 }}>
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </View>
        ) : null}
      </Pressable>

      {hasDetail && expanded ? (
        <View
          style={{
            marginLeft: 19,
            marginTop: 2,
            padding: compact ? 8 : 10,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text
            selectable
            style={{
              color: theme.colors.foreground,
              fontSize: codeFont,
              lineHeight: Math.round(codeFont * 1.45),
            }}
          >
            {step.detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

interface EmptyMessageProps {
  icon: string;
  title: string;
  description: string;
  theme: PluginTheme;
  compact: boolean;
  tone?: "default" | "danger";
}

function EmptyMessage({ icon, title, description, theme, compact, tone = "default" }: EmptyMessageProps) {
  const titleFont = theme.fontSize?.base ?? 14;
  const descFont = theme.fontSize?.sm ?? 12;
  const iconColor = tone === "danger" ? theme.colors.statusDanger : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
        padding: compact ? 16 : 24,
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
      }}
    >
      <Icon name={icon} size={24} color={iconColor} />
      <Text
        style={{
          color: tone === "danger" ? theme.colors.statusDanger : theme.colors.foreground,
          fontSize: titleFont,
          fontWeight: "600",
          textAlign: "center",
        }}
      >
        {title}
      </Text>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: descFont,
          textAlign: "center",
          maxWidth: 320,
        }}
      >
        {description}
      </Text>
    </View>
  );
}

interface ActiveSubagentPanelProps {
  agentId: string;
  theme: PluginTheme;
  compact: boolean;
}

function ActiveSubagentPanel({ agentId, theme, compact }: ActiveSubagentPanelProps) {
  const { status, subagents, isConnecting, connectionError } = useAgySubagentsSubscription(agentId);
  const [cardOverrides, setCardOverrides] = useState<Record<string, boolean>>({});
  const [stepOverrides, setStepOverrides] = useState<Record<string, boolean>>({});

  const flattened = useMemo(() => buildIndentedSubagentList(subagents), [subagents]);
  const defaultExpandedIds = useMemo(() => pickDefaultExpandedIds(subagents), [subagents]);

  const titleFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  if (connectionError) {
    return (
      <EmptyMessage
        icon="AlertCircle"
        title="订阅连接异常"
        description={connectionError}
        theme={theme}
        compact={compact}
        tone="danger"
      />
    );
  }

  if (isConnecting) {
    return (
      <EmptyMessage
        icon="Loader"
        title="正在连接 AGY 日志监听"
        description="正在读取服务端会话绑定与本地 transcript 日志状态…"
        theme={theme}
        compact={compact}
      />
    );
  }

  if (status === "no_local_log") {
    return (
      <EmptyMessage
        icon="FileQuestion"
        title="未找到本地 AGY 日志"
        description="当前会话不是本地 Antigravity 会话，或会话持久化标识校验未通过。"
        theme={theme}
        compact={compact}
      />
    );
  }

  if (subagents.length === 0) {
    return (
      <EmptyMessage
        icon="GitBranch"
        title="当前会话暂无 AGY 子代理"
        description={
          status === "waiting_log"
            ? "会话日志目录尚未生成，后台正在低频检测中；调用 invoke_subagent 后将自动展示。"
            : "当前会话尚未检测到 invoke_subagent 调用记录。"
        }
        theme={theme}
        compact={compact}
      />
    );
  }

  const runningCount = subagents.filter((item) => item.status === "running").length;
  const errorCount = subagents.filter((item) => item.status === "error").length;
  const doneCount = subagents.filter((item) => item.status === "done").length;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: compact ? 8 : 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="GitBranch" size={14} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
            共 {subagents.length} 个子代理
          </Text>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
          {runningCount > 0 ? `运行中 ${runningCount} · ` : ""}
          {errorCount > 0 ? `异常 ${errorCount} · ` : ""}
          已完成 {doneCount}
        </Text>
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: compact ? 10 : 14,
          gap: compact ? 8 : 10,
        }}
      >
        {flattened.map(({ item, depth }) => {
          const isExpanded = cardOverrides[item.id] ?? defaultExpandedIds.has(item.id);
          const statusMeta = getStatusMeta(item.status, theme);
          const indentPx = depth * (compact ? 12 : 18);

          return (
            <View
              key={item.id}
              style={{
                marginLeft: indentPx,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setCardOverrides((prev) => ({
                    ...prev,
                    [item.id]: !isExpanded,
                  }));
                }}
                style={{
                  paddingHorizontal: compact ? 10 : 12,
                  paddingVertical: compact ? 8 : 10,
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 8,
                }}
              >
                <View style={{ marginTop: 2 }}>
                  <Icon
                    name={isExpanded ? "ChevronDown" : "ChevronRight"}
                    size={15}
                    color={theme.colors.foregroundMuted}
                  />
                </View>

                <View style={{ flex: 1, gap: 4 }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: titleFont,
                        fontWeight: "600",
                        flexShrink: 1,
                      }}
                      numberOfLines={1}
                    >
                      {item.label}
                    </Text>

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: statusMeta.color,
                      }}
                    >
                      <Icon name={statusMeta.icon} size={11} color={statusMeta.color} />
                      <Text
                        style={{
                          color: statusMeta.color,
                          fontSize: Math.max(10, smFont - 1),
                          fontWeight: "600",
                        }}
                      >
                        {statusMeta.label}
                      </Text>
                    </View>
                  </View>

                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    {item.model ? (
                      <Text
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: Math.max(10, smFont - 1),
                        }}
                      >
                        {item.model}
                      </Text>
                    ) : null}
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: Math.max(10, smFont - 1),
                      }}
                    >
                      最后日志：{formatLastLogTime(item.updatedAt ?? item.startedAt)}
                    </Text>
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: Math.max(10, smFont - 1),
                      }}
                    >
                      {item.steps.length} 步
                    </Text>
                  </View>

                  {item.currentAction ? (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: smFont,
                      }}
                      numberOfLines={1}
                    >
                      当前阶段：{item.currentAction}
                    </Text>
                  ) : null}
                </View>
              </Pressable>

              {isExpanded ? (
                <View
                  style={{
                    paddingHorizontal: compact ? 10 : 12,
                    paddingBottom: compact ? 8 : 10,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  {item.steps.length === 0 ? (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: smFont,
                        paddingVertical: 8,
                      }}
                    >
                      暂无步骤记录，等待日志写入…
                    </Text>
                  ) : (
                    item.steps.map((step) => {
                      const defaultCollapsed = shouldCollapseDetailByDefault(step);
                      const stepExpanded = stepOverrides[step.id] ?? !defaultCollapsed;
                      return (
                        <StepRow
                          key={step.id}
                          step={step}
                          expanded={stepExpanded}
                          onToggle={() => {
                            setStepOverrides((prev) => ({
                              ...prev,
                              [step.id]: !stepExpanded,
                            }));
                          }}
                          theme={theme}
                          compact={compact}
                        />
                      );
                    })
                  )}
                </View>
              ) : null}
            </View>
          );
        })}

        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: Math.max(10, smFont - 1),
            textAlign: "center",
            paddingTop: 4,
            paddingBottom: 8,
          }}
        >
          状态仅由本地 transcript 日志尾行推断，只读展示
        </Text>
      </ScrollView>
    </View>
  );
}

export function SubagentPanel({ params, theme, layout }: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const isAgy = useIsAgyAgent(agentId);

  if (!isAgy) {
    return (
      <EmptyMessage
        icon="FileQuestion"
        title="未找到本地 AGY 日志"
        description="当前会话不是 Antigravity 提供商会话，不启动本地日志监听。"
        theme={theme}
        compact={layout.compact}
      />
    );
  }

  return (
    <ActiveSubagentPanel
      key={agentId}
      agentId={agentId}
      theme={theme}
      compact={layout.compact}
    />
  );
}
