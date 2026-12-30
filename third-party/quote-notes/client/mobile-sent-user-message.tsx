import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Image, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { splitSentAnnotation, summarizeInlineText } from "./format";
import {
  banCandidateKey,
  fetchMobileImagePreview,
  getCachedMobileImage,
  resolveVerifiedSentRecord,
  subscribeMobileSentRecords,
  type MobileSentCandidatePayload,
  type MobileSentImageRef,
  type MobileSentRecord,
} from "./mobile-sent-feed";

type MobileTheme = PluginAgentPanelProps["theme"];

export type MobileSentRendererProps = PluginTimelineItemProps<MobileSentCandidatePayload>;

function formatClock(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatByteLabel(bytes: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function tryWriteClipboard(text: string): Promise<boolean> {
  try {
    const nav = globalThis.navigator as { clipboard?: { writeText?: (value: string) => Promise<void> } } | undefined;
    if (typeof nav?.clipboard?.writeText === "function") {
      await nav.clipboard.writeText(text);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function ImageThumbTile({
  rpc,
  agentId,
  candidateKey,
  messageId,
  clientMessageId,
  image,
  theme,
  onOpenFull,
}: {
  rpc: PluginClientContext["rpc"];
  agentId: string;
  candidateKey: string;
  messageId?: string;
  clientMessageId?: string;
  image: MobileSentImageRef;
  theme: MobileTheme;
  onOpenFull: (image: MobileSentImageRef) => void;
}) {
  const initial = getCachedMobileImage(agentId, candidateKey, image, "thumb");
  const [uri, setUri] = useState<string | null>(initial.status === "hit" ? initial.dataUri : null);
  const [placeholderText, setPlaceholderText] = useState<string | null>(
    initial.status === "negative"
      ? initial.reason === "too_large" || initial.reason === "too_many_pixels"
        ? formatByteLabel(initial.bytes) || "点开看图"
        : "点开看图"
      : null,
  );
  const [loading, setLoading] = useState(initial.status === "miss");

  useEffect(() => {
    let active = true;
    const cached = getCachedMobileImage(agentId, candidateKey, image, "thumb");
    if (cached.status === "hit") {
      setUri(cached.dataUri);
      setPlaceholderText(null);
      setLoading(false);
      return;
    }
    if (cached.status === "negative") {
      setUri(null);
      setPlaceholderText(
        cached.reason === "too_large" || cached.reason === "too_many_pixels"
          ? formatByteLabel(cached.bytes) || "点开看图"
          : "点开看图",
      );
      setLoading(false);
      return;
    }

    setLoading(true);
    void fetchMobileImagePreview(rpc, {
      agentId,
      candidateKey,
      messageId,
      clientMessageId,
      image,
      mode: "thumb",
    }).then((result) => {
      if (!active) return;
      setLoading(false);
      if (result.reason === "ok" && result.dataUri) {
        setUri(result.dataUri);
        setPlaceholderText(null);
        return;
      }
      setUri(null);
      setPlaceholderText(
        result.reason === "too_large" || result.reason === "too_many_pixels"
          ? formatByteLabel(result.bytes) || "点开看图"
          : "查看图片",
      );
    });

    return () => {
      active = false;
    };
  }, [agentId, candidateKey, clientMessageId, image, messageId, rpc]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`查看图片 ${image.fileName}`}
      onPress={() => onOpenFull(image)}
      style={{
        width: 76,
        height: 76,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {uri ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          style={{ width: 76, height: 76 }}
        />
      ) : (
        <View style={{ padding: 6, alignItems: "center", gap: 2 }}>
          <Text
            selectable={false}
            numberOfLines={2}
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              lineHeight: 14,
              textAlign: "center",
            }}
          >
            {loading ? "加载中…" : placeholderText ?? image.fileName}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

function FullImageModal({
  rpc,
  agentId,
  candidateKey,
  messageId,
  clientMessageId,
  image,
  theme,
  onClose,
}: {
  rpc: PluginClientContext["rpc"];
  agentId: string;
  candidateKey: string;
  messageId?: string;
  clientMessageId?: string;
  image: MobileSentImageRef | null;
  theme: MobileTheme;
  onClose: () => void;
}) {
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!image) {
      setUri(null);
      setError(null);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    setUri(null);
    void fetchMobileImagePreview(rpc, {
      agentId,
      candidateKey,
      messageId,
      clientMessageId,
      image,
      mode: "full",
    }).then((result) => {
      if (!active) return;
      setLoading(false);
      if (result.reason === "ok" && result.dataUri) {
        setUri(result.dataUri);
      } else {
        setError(result.error ?? "暂时无法加载原图。");
      }
    });
    return () => {
      active = false;
      setUri(null);
    };
  }, [agentId, candidateKey, clientMessageId, image, messageId, rpc]);

  if (!image) return null;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.84)",
          justifyContent: "space-between",
          paddingVertical: 36,
          paddingHorizontal: 16,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <Text
            selectable={false}
            numberOfLines={1}
            style={{
              flex: 1,
              color: "#ffffff",
              fontSize: 14,
              lineHeight: 20,
              fontWeight: "600",
            }}
          >
            {image.fileName}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭图片预览"
            hitSlop={10}
            onPress={onClose}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 7,
              borderRadius: 999,
              backgroundColor: "rgba(255,255,255,0.18)",
            }}
          >
            <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>关闭</Text>
          </Pressable>
        </View>

        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 16 }}>
          {loading ? (
            <Text style={{ color: "#ffffff", fontSize: 13 }}>正在加载图片…</Text>
          ) : uri ? (
            <Image
              source={{ uri }}
              resizeMode="contain"
              style={{ width: "100%", height: "100%" }}
            />
          ) : (
            <Text style={{ color: "#fca5a5", fontSize: 13, textAlign: "center" }}>
              {error ?? "图片不可用"}
            </Text>
          )}
        </View>

        <View style={{ alignItems: "center" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭原图弹窗"
            hitSlop={10}
            onPress={onClose}
            style={{
              paddingHorizontal: 20,
              paddingVertical: 8,
              borderRadius: 999,
              backgroundColor: "rgba(255,255,255,0.16)",
            }}
          >
            <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>关闭</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

export function createMobileSentUserMessageRenderer(client: PluginClientContext) {
  return function MobileSentUserMessageRenderer({
    agentId,
    item,
    theme,
    timestamp,
  }: MobileSentRendererProps) {
    const [expanded, setExpanded] = useState(false);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [manualCopyEntry, setManualCopyEntry] = useState<{ id: string; text: string } | null>(null);
    const [activeImage, setActiveImage] = useState<MobileSentImageRef | null>(null);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const snapshotKey = useSyncExternalStore(
      subscribeMobileSentRecords,
      () => {
        const res = resolveVerifiedSentRecord(agentId, item.data);
        return res.status === "ok" ? res.record.fingerprint : res.status;
      },
      () => "ssr",
    );

    const verified = useMemo(
      () => resolveVerifiedSentRecord(agentId, item.data),
      [agentId, item.data, snapshotKey],
    );

    useEffect(() => {
      if (verified.status === "mismatch") {
        banCandidateKey(item.data.candidateKey);
      }
    }, [item.data.candidateKey, verified.status]);

    useEffect(() => {
      return () => {
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      };
    }, []);

    const record: MobileSentRecord | null = verified.status === "ok" ? verified.record : null;
    const baseFontSize = (theme as MobileTheme & { fontSize?: { base?: number; sm?: number } }).fontSize?.base ?? 14;
    const smFontSize = (theme as MobileTheme & { fontSize?: { sm?: number } }).fontSize?.sm ?? 12;

    const styles = useMemo(
      () => ({
        root: {
          width: "100%" as const,
          alignItems: "flex-end" as const,
          gap: 6,
          paddingVertical: 2,
        },
        imageRow: {
          flexDirection: "row" as const,
          flexWrap: "wrap" as const,
          justifyContent: "flex-end" as const,
          gap: 8,
          maxWidth: "92%" as const,
        },
        quoteCard: {
          width: "92%" as const,
          maxWidth: 340,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: 12,
          paddingVertical: 9,
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 10,
        },
        quoteCardMain: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        quoteHead: {
          color: theme.colors.foreground,
          fontSize: Math.max(13, baseFontSize - 1),
          lineHeight: Math.round(Math.max(13, baseFontSize - 1) * 1.4),
          fontWeight: "600" as const,
        },
        quoteSub: {
          color: theme.colors.foregroundMuted,
          fontSize: smFontSize,
          lineHeight: Math.round(smFontSize * 1.4),
        },
        countBadge: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        countBadgeText: {
          color: theme.colors.accent,
          fontSize: 12,
          lineHeight: 16,
          fontWeight: "700" as const,
        },
        expandedCard: {
          width: "96%" as const,
          maxWidth: 380,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          overflow: "hidden" as const,
        },
        entry: {
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 6,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        },
        entryHeader: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
        },
        entryIndex: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
          fontWeight: "600" as const,
        },
        copyBtn: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
        },
        copyBtnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 15,
          fontWeight: "500" as const,
        },
        quoteBlock: {
          borderLeftWidth: 2.5,
          borderLeftColor: theme.colors.border,
          paddingLeft: 8,
        },
        quoteText: {
          color: theme.colors.foregroundMuted,
          fontSize: smFontSize,
          lineHeight: Math.round(smFontSize * 1.48),
        },
        commentText: {
          color: theme.colors.foreground,
          fontSize: Math.max(13, baseFontSize - 0.5),
          lineHeight: Math.round(Math.max(13, baseFontSize - 0.5) * 1.48),
        },
        manualCopyBox: {
          marginTop: 4,
          padding: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          gap: 4,
        },
        manualCopyHint: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 15,
        },
        manualCopyInput: {
          color: theme.colors.foreground,
          fontSize: 12,
          lineHeight: 17,
          maxHeight: 110,
          padding: 0,
        },
        collapseBar: {
          paddingVertical: 8,
          paddingHorizontal: 12,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          backgroundColor: theme.colors.surface0,
        },
        collapsePill: {
          minHeight: 30,
          paddingHorizontal: 14,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center" as const,
          justifyContent: "center" as const,
        },
        collapseText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 16,
          fontWeight: "600" as const,
        },
        bubble: {
          maxWidth: "88%" as const,
          paddingHorizontal: 13,
          paddingVertical: 9,
          borderRadius: 16,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        bubbleText: {
          color: theme.colors.foreground,
          fontSize: baseFontSize,
          lineHeight: Math.round(baseFontSize * 1.48),
        },
        clock: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 14,
        },
      }),
      [baseFontSize, smFontSize, theme],
    );

    // Safe fallback if verified record was invalidated/mismatched while host re-projects.
    if (!record) {
      if (!item.data.text.trim()) return null;
      return (
        <View style={styles.root}>
          <View style={styles.bubble}>
            <Text selectable style={styles.bubbleText}>
              {item.data.text}
            </Text>
          </View>
        </View>
      );
    }

    const first = record.quotes[0]!;
    const firstSplit = splitSentAnnotation(first.text);
    const headline = summarizeInlineText(firstSplit.comment || firstSplit.quote || first.title, 80);
    const subline = firstSplit.comment
      ? summarizeInlineText(firstSplit.quote || first.title, 90)
      : summarizeInlineText(first.title, 90);
    const clock = formatClock(timestamp);

    const handleCopy = async (id: string, fullText: string) => {
      const ok = await tryWriteClipboard(fullText);
      if (ok) {
        setManualCopyEntry(null);
        setCopiedId(id);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedId((cur) => (cur === id ? null : cur));
        }, 1_600);
        return;
      }
      setManualCopyEntry({ id, text: fullText });
    };

    return (
      <View style={styles.root}>
        {record.images.length > 0 ? (
          <View style={styles.imageRow}>
            {record.images.map((img) => (
              <ImageThumbTile
                key={img.key}
                rpc={client.rpc}
                agentId={agentId}
                candidateKey={item.data.candidateKey}
                messageId={record.messageId}
                clientMessageId={record.clientMessageId}
                image={img}
                theme={theme}
                onOpenFull={setActiveImage}
              />
            ))}
          </View>
        ) : null}

        {!expanded ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="展开已发送注释"
            accessibilityState={{ expanded: false }}
            onPress={() => setExpanded(true)}
            style={styles.quoteCard}
          >
            <View style={styles.quoteCardMain}>
              <Text selectable={false} numberOfLines={1} ellipsizeMode="tail" style={styles.quoteHead}>
                ❝ {headline}
              </Text>
              {subline && subline !== headline ? (
                <Text selectable={false} numberOfLines={1} ellipsizeMode="tail" style={styles.quoteSub}>
                  {subline}
                </Text>
              ) : null}
            </View>
            {record.quotes.length > 1 ? (
              <View style={styles.countBadge}>
                <Text selectable={false} style={styles.countBadgeText}>
                  +{record.quotes.length}
                </Text>
              </View>
            ) : null}
          </Pressable>
        ) : (
          <View style={styles.expandedCard}>
            {record.quotes.map((quote, idx) => {
              const split = splitSentAnnotation(quote.text);
              const isManualOpen = manualCopyEntry?.id === quote.id;
              return (
                <View key={quote.id} style={styles.entry}>
                  <View style={styles.entryHeader}>
                    <Text selectable={false} style={styles.entryIndex}>
                      #{idx + 1} 引文与批注
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`复制注释 ${idx + 1}`}
                      hitSlop={8}
                      onPress={() => void handleCopy(quote.id, quote.text)}
                      style={styles.copyBtn}
                    >
                      <Text selectable={false} style={styles.copyBtnText}>
                        {copiedId === quote.id ? "已复制" : "复制"}
                      </Text>
                    </Pressable>
                  </View>
                  {split.quote ? (
                    <View style={styles.quoteBlock}>
                      <Text selectable style={styles.quoteText}>
                        {split.quote}
                      </Text>
                    </View>
                  ) : null}
                  {split.comment ? (
                    <Text selectable style={styles.commentText}>
                      {split.comment}
                    </Text>
                  ) : null}
                  {isManualOpen ? (
                    <View style={styles.manualCopyBox}>
                      <Text selectable={false} style={styles.manualCopyHint}>
                        当前环境无法自动写入剪贴板，请长按下方文本手动复制：
                      </Text>
                      <ScrollView nestedScrollEnabled style={{ maxHeight: 110 }}>
                        <TextInput
                          value={manualCopyEntry.text}
                          editable={false}
                          multiline
                          selectTextOnFocus
                          style={styles.manualCopyInput}
                        />
                      </ScrollView>
                    </View>
                  ) : null}
                </View>
              );
            })}
            <View style={styles.collapseBar}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="收起注释"
                accessibilityState={{ expanded: true }}
                hitSlop={8}
                onPress={() => {
                  setExpanded(false);
                  setManualCopyEntry(null);
                }}
                style={styles.collapsePill}
              >
                <Text selectable={false} style={styles.collapseText}>
                  ▲ 收起注释
                </Text>
              </Pressable>
            </View>
          </View>
        )}

        {record.text.trim().length > 0 ? (
          <View style={styles.bubble}>
            <Text selectable style={styles.bubbleText}>
              {record.text}
            </Text>
          </View>
        ) : null}

        {clock ? (
          <Text selectable={false} style={styles.clock}>
            {clock}
          </Text>
        ) : null}

        <FullImageModal
          rpc={client.rpc}
          agentId={agentId}
          candidateKey={item.data.candidateKey}
          messageId={record.messageId}
          clientMessageId={record.clientMessageId}
          image={activeImage}
          theme={theme}
          onClose={() => setActiveImage(null)}
        />
      </View>
    );
  };
}
