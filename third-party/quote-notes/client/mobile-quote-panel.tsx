import * as pluginClient from "@getpaseo/plugin/client";
import {
  type PluginAgentPanelProps,
  type PluginClientContext,
  usePaseo,
} from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dimensions, Pressable, Text, View } from "react-native";
import type { QuoteAttachmentItem } from "../shared/mobile-rpc";
import { readTurns, startSideChat, type SideChat } from "./actions";
import type { AnnotationPreferences } from "./annotation-preferences";
import { formatQuote } from "./format";
import {
  addMobileQuoteAttachment,
  buildMobileQuoteAttachmentItem,
  buildMobileQuoteMessage,
  consumePendingMobileQuote,
  decodeMobileQuoteAttachmentForEdit,
  extractRecentAssistantParagraphs,
  hasComposerAttachmentApi,
  readAgentQuoteAttachments,
  readComposerQuoteAttachments,
  removeMobileQuoteAttachment,
  replaceMobileQuoteAttachment,
  subscribePendingMobileQuote,
  summarizeMobileQuoteAttachment,
  tryInsertIntoComposer,
  type HostComposerLike,
} from "./mobile-quote-logic";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

type UseComposersHook = (selector: { agentId: string }) => readonly HostComposerLike[];

function useLiveAgentComposerQuotes(
  client: PluginClientContext,
  agentId: string,
  revision: number,
  attachmentSourceReady: boolean,
): { attachments: QuoteAttachmentItem[]; supportsAttachments: boolean } {
  const hostUseComposers = (pluginClient as unknown as { useComposers?: UseComposersHook })
    .useComposers;
  const liveList =
    typeof hostUseComposers === "function" ? hostUseComposers({ agentId }) : undefined;

  return useMemo(() => {
    void revision;
    if (liveList && liveList.length > 0) {
      const composer = liveList[0]!;
      return {
        attachments: attachmentSourceReady ? readComposerQuoteAttachments(composer) : [],
        supportsAttachments:
          attachmentSourceReady &&
          typeof composer.addAttachment === "function" &&
          typeof composer.removeAttachment === "function",
      };
    }
    return {
      attachments: attachmentSourceReady ? readAgentQuoteAttachments(client, agentId) : [],
      supportsAttachments: attachmentSourceReady && hasComposerAttachmentApi(client, agentId),
    };
  }, [agentId, attachmentSourceReady, client, liveList, revision]);
}

export interface MobileQuotePanelProps {
  theme: PluginAgentPanelProps["theme"];
  layout: PluginAgentPanelProps["layout"];
  agentId: string;
  close?: () => void;
}

interface EditingQuoteState {
  readonly itemId: string;
  readonly rawQuote: string;
  readonly displayQuote: string;
}

export function createMobileQuotePanel(
  client: PluginClientContext,
  preferences: AnnotationPreferences,
  options?: { isAttachmentSourceRegistered?: () => boolean },
) {
  return function MobileQuotePanel({ theme, layout, agentId, close }: MobileQuotePanelProps) {
    const paseo = usePaseo();
    const [quoteText, setQuoteText] = useState("");
    const [commentText, setCommentText] = useState("");
    const [editing, setEditing] = useState<EditingQuoteState | null>(null);
    const [localRevision, setLocalRevision] = useState(0);
    const [paragraphs, setParagraphs] = useState<string[]>([]);
    const [loadingTurns, setLoadingTurns] = useState(false);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const pendingSideChatRef = useRef<{ key: string; side: SideChat } | null>(null);
    const mountedRef = useRef(true);
    const closedRef = useRef(false);

    const attachmentSourceReady = options?.isAttachmentSourceRegistered
      ? options.isAttachmentSourceRegistered()
      : true;
    const { attachments, supportsAttachments } = useLiveAgentComposerQuotes(
      client,
      agentId,
      localRevision,
      attachmentSourceReady,
    );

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
        if (!mountedRef.current) return;
        setParagraphs(extractRecentAssistantParagraphs(turns, { maxParagraphs: 20, maxChars: 1_200 }));
      } catch (cause) {
        if (!mountedRef.current) return;
        setError(errorMessage(cause));
      } finally {
        if (mountedRef.current) setLoadingTurns(false);
      }
    }, [agentId, paseo]);

    useEffect(() => {
      const pending = consumePendingMobileQuote(agentId);
      if (pending) {
        setEditing(null);
        setQuoteText(pending);
      }
      const unsub = subscribePendingMobileQuote(agentId, (nextQuote) => {
        setEditing(null);
        setQuoteText(nextQuote);
        setStatus(null);
        setError(null);
      });
      void loadRecent();
      return unsub;
    }, [agentId, loadRecent]);

    const handleStartEdit = useCallback((item: QuoteAttachmentItem) => {
      if (busy) return;
      const decoded = decodeMobileQuoteAttachmentForEdit(item);
      if (decoded.kind !== "editable") {
        setError(decoded.reason);
        return;
      }
      setEditing({
        itemId: item.id,
        rawQuote: decoded.rawQuote,
        displayQuote: decoded.displayQuote,
      });
      setQuoteText(decoded.displayQuote);
      setCommentText(decoded.comment);
      setError(null);
      setStatus("正在编辑已挂注释（保存后会移至列表末尾）。");
    }, [busy]);

    const handleCancelEdit = useCallback(() => {
      setEditing(null);
      setQuoteText("");
      setCommentText("");
      setError(null);
      setStatus(null);
    }, []);

    const handleDeleteAttachment = useCallback(
      (itemId: string) => {
        if (busy) return;
        setBusy(true);
        setError(null);
        setStatus(null);
        try {
          const result = removeMobileQuoteAttachment(client, agentId, itemId);
          setLocalRevision((v) => v + 1);
          if (result.status === "removed") {
            if (editing?.itemId === itemId) {
              setEditing(null);
              setQuoteText("");
              setCommentText("");
            }
            setStatus("已移除该注释。");
            return;
          }
          if (result.status === "not_found") {
            setStatus("该注释已不在当前草稿中。");
            return;
          }
          setError(result.status === "error" ? result.message : "当前宿主不支持移除注释附件。");
        } finally {
          setBusy(false);
        }
      },
      [agentId, busy, editing],
    );

    const handleAttachOrSave = useCallback(async () => {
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

        if (editing) {
          const preserveRawQuote = rawQuote === editing.displayQuote.trim();
          const newItem = buildMobileQuoteAttachmentItem(rawQuote, commentText, {
            ...(preserveRawQuote ? { preservedEncodedQuote: editing.rawQuote } : {}),
          });
          const res = replaceMobileQuoteAttachment(client, agentId, editing.itemId, newItem);
          setLocalRevision((v) => v + 1);
          if (res.status === "replaced") {
            setEditing(null);
            setQuoteText("");
            setCommentText("");
            setStatus("已更新注释（条目已移至列表末尾）。");
            return;
          }
          if (res.status === "not_found") {
            setEditing(null);
            setError("原注释已不存在，未写入修改。");
            return;
          }
          if (res.status === "partial_duplicate") {
            setEditing(null);
            setError(res.message);
            return;
          }
          setError(res.status === "unavailable" ? "当前宿主不支持编辑注释附件。" : res.message);
          return;
        }

        if (supportsAttachments) {
          const newItem = buildMobileQuoteAttachmentItem(rawQuote, commentText);
          const res = addMobileQuoteAttachment(client, agentId, newItem);
          setLocalRevision((v) => v + 1);
          if (res.status === "added") {
            setQuoteText("");
            setCommentText("");
            setStatus("已挂入注释草稿（打字框保持干净）。");
            return;
          }
          if (res.status === "error") {
            setError(res.message);
            return;
          }
        }

        // Graceful fallback for older hosts without `composer.addAttachment`.
        const payload = buildMobileQuoteMessage(rawQuote, commentText);
        const inserted = tryInsertIntoComposer(client, agentId, payload);
        if (inserted.status === "inserted") {
          setStatus("当前客户端版本较旧，已按文本形式插入输入框（未发送）。");
          setQuoteText("");
          setCommentText("");
          safeClose();
          return;
        }
        if (inserted.status === "unavailable") {
          setError("当前未检测到可用输入框，请返回对话后再试。");
          return;
        }
        setError(`插入输入框失败：${inserted.message}（未发送消息）。`);
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(false);
      }
    }, [agentId, busy, commentText, editing, quoteText, safeClose, supportsAttachments]);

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
        setStatus("已直接发送单条纯文本引用。");
        setEditing(null);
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
    const windowHeight =
      typeof Dimensions?.get === "function" ? Dimensions.get("window")?.height ?? 780 : 780;
    const popoverHeight = Math.max(320, Math.min(540, Math.round(windowHeight * 0.58)));

    const styles = useMemo(() => {
      const pad = layout.compact ? 12 : 14;
      return {
        shell: isPopover
          ? {
              maxHeight: popoverHeight,
              minHeight: 0,
              backgroundColor: theme.colors.surface0,
              overflow: "hidden" as const,
            }
          : {
              flex: 1,
              minHeight: 0,
              backgroundColor: theme.colors.surface0,
            },
        topBar: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          paddingHorizontal: pad,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        topTitle: {
          color: theme.colors.foreground,
          fontSize: 15,
          lineHeight: 20,
          fontWeight: "600" as const,
        },
        closeBtn: {
          minHeight: 30,
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          alignItems: "center" as const,
          justifyContent: "center" as const,
        },
        closeBtnText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          lineHeight: 16,
          fontWeight: "600" as const,
        },
        scroll: isPopover
          ? { flexShrink: 1 as const, minHeight: 0 }
          : { flex: 1, minHeight: 0 },
        content: { padding: pad, gap: 12 },
        sectionHeader: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
        },
        label: {
          color: theme.colors.foreground,
          fontSize: 13,
          lineHeight: 18,
          fontWeight: "600" as const,
        },
        linkText: {
          color: theme.colors.accent,
          fontSize: 12,
          lineHeight: 16,
          fontWeight: "500" as const,
        },
        draftCard: {
          padding: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 6,
        },
        draftCardEditing: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        draftTop: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
        },
        draftIdx: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
          fontWeight: "600" as const,
        },
        draftActions: {
          flexDirection: "row" as const,
          gap: 6,
        },
        miniBtn: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        miniBtnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 15,
          fontWeight: "500" as const,
        },
        miniDangerText: {
          color: theme.colors.statusDanger,
          fontSize: 11.5,
          lineHeight: 15,
          fontWeight: "500" as const,
        },
        draftQuote: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
          borderLeftWidth: 2,
          borderLeftColor: theme.colors.border,
          paddingLeft: 8,
        },
        draftComment: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          lineHeight: 18,
          fontWeight: "500" as const,
        },
        input: {
          minHeight: 64,
          maxHeight: 132,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderWidth: 1,
          borderRadius: 8,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          color: theme.colors.foreground,
          fontSize: 13,
          lineHeight: 19,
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
        primaryBtnText: {
          color: theme.colors.accentForeground,
          fontSize: 13,
          lineHeight: 18,
          fontWeight: "600" as const,
        },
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
        secondaryBtnText: {
          color: theme.colors.foreground,
          fontSize: 13,
          lineHeight: 18,
          fontWeight: "600" as const,
        },
        statusText: { color: theme.colors.accent, fontSize: 12, lineHeight: 17 },
        errorText: { color: theme.colors.statusDanger, fontSize: 12, lineHeight: 17 },
        muted: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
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
    }, [theme, layout.compact, isPopover, popoverHeight]);

    const canAnnotate = Boolean(quoteText.trim()) && !busy;
    const canSideChat = Boolean(quoteText.trim()) && Boolean(commentText.trim()) && !busy;

    return (
      <View style={styles.shell}>
        {close ? (
          <View style={styles.topBar}>
            <Text selectable={false} style={styles.topTitle}>
              {attachments.length > 0 ? `已挂注释（${attachments.length} 条）` : "引用注释与追问"}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭引用面板"
              hitSlop={8}
              onPress={safeClose}
              style={styles.closeBtn}
            >
              <Text selectable={false} style={styles.closeBtnText}>
                关闭
              </Text>
            </Pressable>
          </View>
        ) : null}

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          {attachments.length > 0 ? (
            <View style={{ gap: 8 }}>
              <View style={styles.sectionHeader}>
                <Text selectable={false} style={styles.label}>
                  当前草稿已挂注释（{attachments.length}）
                </Text>
                <Text selectable={false} style={styles.muted}>
                  打字框保持干净
                </Text>
              </View>
              {attachments.map((item, idx) => {
                const summary = summarizeMobileQuoteAttachment(item);
                const isEditingItem = editing?.itemId === item.id;
                return (
                  <View
                    key={item.id}
                    style={[styles.draftCard, isEditingItem && styles.draftCardEditing]}
                  >
                    <View style={styles.draftTop}>
                      <Text selectable={false} style={styles.draftIdx}>
                        #{idx + 1} 批注
                      </Text>
                      <View style={styles.draftActions}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`编辑第 ${idx + 1} 条注释`}
                          disabled={busy}
                          onPress={() => handleStartEdit(item)}
                          style={styles.miniBtn}
                        >
                          <Text selectable={false} style={styles.miniBtnText}>
                            编辑
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`删除第 ${idx + 1} 条注释`}
                          disabled={busy}
                          onPress={() => handleDeleteAttachment(item.id)}
                          style={styles.miniBtn}
                        >
                          <Text selectable={false} style={styles.miniDangerText}>
                            删除
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                    {summary.quotePreview ? (
                      <Text
                        selectable={false}
                        numberOfLines={2}
                        ellipsizeMode="tail"
                        style={styles.draftQuote}
                      >
                        {summary.quotePreview}
                      </Text>
                    ) : null}
                    {summary.commentPreview ? (
                      <Text
                        selectable={false}
                        numberOfLines={2}
                        ellipsizeMode="tail"
                        style={styles.draftComment}
                      >
                        {summary.commentPreview}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          <View style={styles.sectionHeader}>
            <Text selectable={false} style={styles.label}>
              {editing ? "编辑注释（保存后会移至末尾）" : "引用内容（粘贴或点选下方段落）"}
            </Text>
            {editing ? (
              <Pressable onPress={handleCancelEdit} disabled={busy}>
                <Text selectable={false} style={styles.linkText}>
                  取消编辑
                </Text>
              </Pressable>
            ) : quoteText ? (
              <Pressable onPress={() => setQuoteText("")} disabled={busy}>
                <Text selectable={false} style={styles.linkText}>
                  清空
                </Text>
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

          <Text selectable={false} style={styles.label}>
            注释 / 追问内容
          </Text>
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
              onPress={() => void handleAttachOrSave()}
              style={[styles.primaryBtn, !canAnnotate && { opacity: 0.45 }]}
            >
              <Text selectable={false} style={styles.primaryBtnText}>
                {editing ? "保存修改" : supportsAttachments ? "添加注释" : "插入输入框"}
              </Text>
            </Pressable>
            {!editing ? (
              <Pressable
                accessibilityRole="button"
                disabled={!canAnnotate}
                onPress={() => void handleDirectSend()}
                style={[styles.secondaryBtn, !canAnnotate && { opacity: 0.45 }]}
              >
                <Text selectable={false} style={styles.secondaryBtnText}>
                  直接发纯文本
                </Text>
              </Pressable>
            ) : null}
            {!editing ? (
              <Pressable
                accessibilityRole="button"
                disabled={!canSideChat}
                onPress={() => void handleSideChat()}
                style={[styles.secondaryBtn, !canSideChat && { opacity: 0.45 }]}
              >
                <Text selectable={false} style={styles.secondaryBtnText}>
                  侧边栏追问
                </Text>
              </Pressable>
            ) : null}
          </View>

          {status ? <Text style={styles.statusText}>{status}</Text> : null}
          {error ? <Text style={styles.errorText}>{error}</Text> : null}

          <View style={styles.sectionHeader}>
            <Text selectable={false} style={styles.label}>
              最近助手回复段落
            </Text>
            <Pressable onPress={() => void loadRecent()} disabled={loadingTurns}>
              <Text selectable={false} style={styles.linkText}>
                {loadingTurns ? "加载中…" : "刷新"}
              </Text>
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
                <Text
                  selectable={false}
                  style={styles.chipText}
                  numberOfLines={3}
                  ellipsizeMode="tail"
                >
                  {item}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    );
  };
}
