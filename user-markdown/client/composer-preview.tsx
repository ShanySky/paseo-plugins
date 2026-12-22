import {
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useComposers,
} from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

function PreviewPopover({ theme, close, ...ctx }: PluginButtonContentProps) {
  const agentId = ctx.context === "agent" ? ctx.agentId : "";
  const composers = useComposers(agentId ? { agentId } : { focused: true });
  const composer = composers[0];
  const prompt = composer?.prompt ?? "";
  const hasContent = prompt.trim().length > 0;

  return (
    <View
      style={{
        width: 360,
        maxWidth: "100%",
        maxHeight: 420,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          发送前 Markdown 预览
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭预览"
          onPress={close}
          style={{ paddingHorizontal: 6, paddingVertical: 2 }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>关闭</Text>
        </Pressable>
      </View>

      <ScrollView
        style={{ maxHeight: 360 }}
        contentContainerStyle={{ padding: 14, gap: 8 }}
      >
        {hasContent ? (
          <Markdown>{prompt}</Markdown>
        ) : (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
              当前输入框为空。输入包含 Markdown 语法的内容（如标题、列表、代码块、引用、表格）后，可在此实时预览渲染效果。
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              发出的消息也将自动按 Markdown 样式渲染，且不影响引用与评论胶囊显示。
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

export interface ComposerPreviewHandle {
  setVisible(visible: boolean): void;
  dispose(): void;
}

export function installComposerPreview(
  client: PluginClientContext,
  initialVisible: boolean,
): ComposerPreviewHandle {
  let visible = initialVisible;
  let disposed = false;
  let releaseAgents: (() => void) | null = null;
  const pills = new Map<string, PluginButtonRegistration<string>>();

  const upsertPill = (agentId: string, workspaceId: string | null | undefined) => {
    if (disposed || !workspaceId || pills.has(agentId)) return;
    const reg = client.addComposerPill({
      id: "user-markdown-preview",
      workspaceId,
      agentId,
      button: {
        title: "Markdown 预览",
        label: "预览 MD",
        icon: "Eye",
        visible,
        behavior: {
          kind: "popover",
          Content: PreviewPopover,
        },
      },
    });
    pills.set(agentId, reg);
  };

  const subscribeAgents = async () => {
    try {
      const result = await client.paseo.agents.list({
        filter: { includeBackground: false },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 50 },
        subscribe: {},
      });
      if (disposed) {
        await result.subscription?.release();
        return;
      }
      for (const entry of result.entries) {
        upsertPill(entry.agent.id, entry.agent.workspaceId);
      }
      const unsub = result.subscription?.subscribe({
        snapshot(snapshot) {
          for (const entry of snapshot.entries) {
            upsertPill(entry.agent.id, entry.agent.workspaceId);
          }
        },
        update(event) {
          if (event.type === "agent_update" && event.payload.kind === "upsert") {
            upsertPill(event.payload.agent.id, event.payload.agent.workspaceId);
          }
        },
        error() {},
      });
      releaseAgents = () => {
        unsub?.();
        void result.subscription?.release().catch(() => {});
      };
    } catch {
      // 忽略暂不支持订阅的宿主场景，保证主流程不受影响
    }
  };

  void subscribeAgents();

  return {
    setVisible(next: boolean) {
      visible = next;
      for (const reg of pills.values()) {
        reg.update({ visible });
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseAgents?.();
      releaseAgents = null;
      for (const reg of pills.values()) {
        reg.remove();
      }
      pills.clear();
    },
  };
}
