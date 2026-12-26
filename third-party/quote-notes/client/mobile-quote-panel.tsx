import {
  type PluginAgentPanelProps,
  type PluginClientContext,
  usePaseo,
} from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { readTurns, startSideChat, type SideChat } from "./actions";
import type { AnnotationPreferences } from "./annotation-preferences";
import { formatQuote } from "./format";
import {
  buildMobileQuoteMessage,
  consumePendingMobileQuote,
  extractRecentAssistantParagraphs,
  subscribePendingMobileQuote,
  tryInsertIntoComposer,
} from "./mobile-quote-logic";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface MobileQuotePanelProps {
  theme: PluginAgentPanelProps["theme"];
  layout: PluginAgentPanelProps["layout"];
  agentId: string;
  close?: () => void;
}

export function createMobileQuotePanel(
  client: PluginClientContext,
  preferences: AnnotationPreferences,
) {
  return function MobileQuotePanel({ theme, layout, agentId, close }: MobileQuotePanelProps) {
    const paseo = usePaseo();
    const [quoteText, setQuoteText] = useState("");
    const [commentText, setCommentText] = useState("");
    const [paragraphs, setParagraphs] = useState<string[]>([]);
    const [loadingTurns, setLoadingTurns] = useState(false);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const pendingSideChatRef = useRef<{ key: string; side: SideChat } | null>(null);
    const mountedRef = useRef(true);
    const closedRef = useRef(false);

    useEffect(() => {
      mountedRef.current = true;
      closedRef.current = false;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const safeClose = useCallback(() => {
      if (!mountedRef.current || closedRef.current) return;
      closedRef.current = true;
      close?.();
    }, [close]);

    const loadRecent = useCallback(async () => {
      setLoadingTurns(true);
      setError(null);
      try {
        const turns = await readTurns(paseo.agents.ref(agentId), 30);
        setParagraphs(extractRecentAssistantParagraphs(turns, { maxParagraphs: 20, maxChars: 1_200 }));
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setLoadingTurns(false);
      }
    }, [agentId, paseo]);

    useEffect(() => {
      const pending = consumePendingMobileQuote(agentId);
      if (pending) setQuoteText(pending);
      const unsub = subscribePendingMobileQuote(agentId, (nextQuote) => {
        setQuoteText(nextQuote);
        setStatus(null);
        setError(null);
      });
      void loadRecent();
      return unsub;
    }, [agentId, loadRecent]);

    const handleInsertIntoComposer = useCallback(async () => {
      const rawQuote = quoteText.trim();
      if (!rawQuote || busy) return;
      setBusy(true);
      setError(null);
      setStatus(null);
      try {
        const check = await preferences.check("chat");
        if (!check.allowed) {
          setError(check.reason);
          return;
        }
        const payload = buildMobileQuoteMessage(rawQuote, commentText);
        const result = tryInsertIntoComposer(client, agentId, payload);
        if (result.status === "inserted") {
          setStatus("已将引用注释插入当前输入框（未发送）。");
          setQuoteText("");
          setCommentText("");
          safeClose();
          return;
        }
        if (result.status === "unavailable") {
          setError("当前未检测到可用输入框，请点击「直接发送」或返回对话后再试。");
          return;
        }
        setError(`插入输入框失败：${result.message}（未发送消息）。`);
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(false);
      }
    }, [agentId, busy, commentText, quoteText, safeClose]);

    const handleDirectSend = useCallback(async () => {
      const rawQuote = quoteText.trim();
      if (!rawQuote || busy) return;
      setBusy(true);
      setError(null);
      setStatus(null);
      try {
        const check = await preferences.check("chat");
        if (!check.allowed) {
          setError(check.reason);
          return;
        }
        const payload = buildMobileQuoteMessage(rawQuote, commentText);
        await paseo.agents.ref(agentId).send(payload);
        setStatus("已带引用注释发送到主对话。");
        setQuoteText("");
        setCommentText("");
        safeClose();
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(false);
      }
    }, [agentId, busy, commentText, paseo, quoteText, safeClose]);

    const handleSideChat = useCallback(async () => {
      const rawQuote = quoteText.trim();
      const question = commentText.trim();
      if (!rawQuote || !question || busy) return;
      setBusy(true);
      setError(null);
      setStatus(null);
      const dedupeKey = `${agentId}::${rawQuote}::${question}`;
      try {
        const cached = pendingSideChatRef.current;
        const side =
          cached && cached.key === dedupeKey
            ? cached.side
            : await startSideChat(paseo, {
                agentId,
                quote: formatQuote({ text: rawQuote, code: null }),
                question,
              });
        pendingSideChatRef.current = { key: dedupeKey, side };
        client.openPanel("side-chat", {
          workspaceId: side.workspaceId,
          agentId: side.agentId,
          location: "explorer",
        });
        pendingSideChatRef.current = null;
        setStatus("已开启侧边栏追问。");
        setCommentText("");
        safeClose();
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(false);
      }
    }, [agentId, busy, commentText, paseo, quoteText, safeClose]);

    const isPopover = typeof close === "function";
    const styles = useMemo(() => {
      const pad = layout.compact ? 12 : 14;
      return {
        screen: isPopover
          ? { maxHeight: layout.compact ? 480 : 540, backgroundColor: theme.colors.surface0 }
          : { flex: 1, backgroundColor: theme.colors.surface0 },
        content: { padding: pad, gap: 12 },
        topBar: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          paddingBottom: 6,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        },
        topTitle: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
        closeBtn: {
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        closeBtnText: { color: theme.colors.foreground, fontSize: 12, fontWeight: "500" as const },
        sectionHeader: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
        },
        label: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
        linkText: { color: theme.colors.accent, fontSize: 12, fontWeight: "500" as const },
        input: {
          minHeight: 68,
          maxHeight: 140,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderWidth: 1,
          borderRadius: 8,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          color: theme.colors.foreground,
          fontSize: 13,
          textAlignVertical: "top" as const,
        },
        actions: { flexDirection: "row" as const, gap: 8, flexWrap: "wrap" as const },
        primaryBtn: {
          flexGrow: 1,
          paddingVertical: 10,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
          alignItems: "center" as const,
        },
        primaryBtnText: { color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" as const },
        secondaryBtn: {
          flexGrow: 1,
          paddingVertical: 10,
          paddingHorizontal: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          alignItems: "center" as const,
        },
        secondaryBtnText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
        statusText: { color: theme.colors.accent, fontSize: 12 },
        errorText: { color: theme.colors.statusDanger, fontSize: 12 },
        muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
        chip: {
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        chipActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        chipText: { color: theme.colors.foreground, fontSize: 12, lineHeight: 18 },
      };
    }, [theme, layout.compact, isPopover]);

    const canAnnotate = Boolean(quoteText.trim()) && !busy;
    const canSideChat = Boolean(quoteText.trim()) && Boolean(commentText.trim()) && !busy;

    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        {close ? (
          <View style={styles.topBar}>
            <Text style={styles.topTitle}>引用注释与追问</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭引用面板"
              onPress={safeClose}
              style={styles.closeBtn}
            >
              <Text style={styles.closeBtnText}>关闭</Text>
            </Pressable>
          </View>
        ) : null}
        <View style={styles.sectionHeader}>
          <Text style={styles.label}>引用内容（粘贴或点选下方段落）</Text>
          {quoteText ? (
            <Pressable onPress={() => setQuoteText("")}>
              <Text style={styles.linkText}>清空</Text>
            </Pressable>
          ) : null}
        </View>
        <TextInput
          value={quoteText}
          onChangeText={setQuoteText}
          placeholder="粘贴已复制的对话片段，或点击下方最近回复段落…"
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          editable={!busy}
          style={styles.input}
        />

        <Text style={styles.label}>注释 / 追问内容</Text>
        <TextInput
          value={commentText}
          onChangeText={setCommentText}
          placeholder="输入批注说明，或输入要在侧边栏追问的问题…"
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          editable={!busy}
          style={styles.input}
        />

        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            disabled={!canAnnotate}
            onPress={() => void handleInsertIntoComposer()}
            style={[styles.primaryBtn, !canAnnotate && { opacity: 0.45 }]}
          >
            <Text style={styles.primaryBtnText}>插入输入框</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!canAnnotate}
            onPress={() => void handleDirectSend()}
            style={[styles.secondaryBtn, !canAnnotate && { opacity: 0.45 }]}
          >
            <Text style={styles.secondaryBtnText}>直接发送</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!canSideChat}
            onPress={() => void handleSideChat()}
            style={[styles.secondaryBtn, !canSideChat && { opacity: 0.45 }]}
          >
            <Text style={styles.secondaryBtnText}>侧边栏追问</Text>
          </Pressable>
        </View>

        {status ? <Text style={styles.statusText}>{status}</Text> : null}
        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <View style={styles.sectionHeader}>
          <Text style={styles.label}>最近助手回复段落</Text>
          <Pressable onPress={() => void loadRecent()} disabled={loadingTurns}>
            <Text style={styles.linkText}>{loadingTurns ? "加载中…" : "刷新"}</Text>
          </Pressable>
        </View>

        {paragraphs.length === 0 && !loadingTurns ? (
          <Text style={styles.muted}>暂无可选的助手回复段落，可直接粘贴引文使用。</Text>
        ) : null}

        {paragraphs.map((item, idx) => {
          const selected = quoteText.trim() === item;
          return (
            <Pressable
              key={`${idx}-${item.slice(0, 24)}`}
              onPress={() => {
                setQuoteText(item);
                setStatus(null);
              }}
              style={[styles.chip, selected && styles.chipActive]}
            >
              <Text style={styles.chipText} numberOfLines={3} ellipsizeMode="tail">
                {item}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    );
  };
}
