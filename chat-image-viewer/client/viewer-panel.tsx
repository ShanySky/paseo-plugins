import {
  type PluginWorkspacePanelProps,
  usePaseo,
  useRpc,
  useSettings,
  useSubscription,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Platform,
  Pressable,
  type ScrollView as NativeScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  readImageFileRpc,
  scanWorkspaceImagesRpc,
  viewerEventsSubscription,
  type ImageItem,
} from "../shared/images";
import {
  CHAT_IMAGE_VIEWER_DEFAULTS,
  CHAT_IMAGE_VIEWER_SETTINGS,
  type ChatImageViewerPreferences,
  resolveConfiguredAccent,
} from "../shared/settings";
import {
  type ActiveImagePayload,
  type CachedBitmapMeta,
  getCachedBitmap,
  getRecordedAgent,
  getSplitSelection,
  keyForImageItem,
  markWorkspaceActive,
  recordFocusedAgent,
  setCachedBitmap,
  setCurrentPreferences,
  setCurrentTheme,
  setWorkspaceImagesCache,
  subscribeSplitSelection,
} from "./store";
import { openWebLightbox, saveImageAsset } from "./web";

interface ResolvedBitmap extends CachedBitmapMeta {
  loading: boolean;
  error: string | null;
}

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

function nextZoomStep(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    for (const step of ZOOM_STEPS) {
      if (step > current + 0.02) return step;
    }
    return ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i]! < current - 0.02) return ZOOM_STEPS[i]!;
  }
  return ZOOM_STEPS[0]!;
}

export function ViewerPanel({ workspaceId, theme, layout }: PluginWorkspacePanelProps) {
  const toast = useToast();
  const paseo = usePaseo();
  const scanWorkspace = useRpc(scanWorkspaceImagesRpc);
  const readFile = useRpc(readImageFileRpc);
  const settings = useSettings(CHAT_IMAGE_VIEWER_SETTINGS);
  const readyValues = settings.status === "ready" ? settings.values : null;
  const prefs = readyValues ?? CHAT_IMAGE_VIEWER_DEFAULTS;

  useEffect(() => {
    if (readyValues) {
      setCurrentPreferences(readyValues);
    }
  }, [readyValues]);

  const focusedAgentFromLayout = useWorkspaceLayout(workspaceId, (state) => {
    const focused = state.tabs.find((tab) => tab.id === state.focusedTabId);
    if (focused?.panelId === "paseo/agent" && typeof focused.params.agentId === "string") {
      return focused.params.agentId;
    }
    return null;
  });

  const [activeAgentId, setActiveAgentId] = useState<string | null>(
    () => focusedAgentFromLayout ?? getRecordedAgent(workspaceId),
  );
  const [scopeOverride, setScopeOverride] = useState<"agent" | "workspace" | null>(null);
  const scope = scopeOverride ?? prefs.defaultSplitScope;
  const [images, setImages] = useState<ImageItem[]>([]);
  const [scanning, setScanning] = useState<boolean>(true);
  const [scanError, setScanError] = useState<string | null>(null);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [directOverride, setDirectOverride] = useState<ActiveImagePayload | null>(() =>
    getSplitSelection(workspaceId),
  );
  const [newImageKeys, setNewImageKeys] = useState<string[]>([]);
  const knownKeysRef = useRef<Set<string> | null>(null);
  const selectedKeyRef = useRef<string | null>(null);
  selectedKeyRef.current = selectedKey;
  const directOverrideRef = useRef<ActiveImagePayload | null>(null);
  directOverrideRef.current = directOverride;
  const scopeRef = useRef<"agent" | "workspace">(scope);
  scopeRef.current = scope;
  const autoJumpRef = useRef<boolean>(prefs.autoJumpOnNewImage);
  autoJumpRef.current = prefs.autoJumpOnNewImage;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef<boolean>(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  const [zoomMode, setZoomMode] = useState<"fit" | "scale">("fit");
  const [zoomFactor, setZoomFactor] = useState<number>(1);
  const [stageBox, setStageBox] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [nativeModalOpen, setNativeModalOpen] = useState<boolean>(false);

  const stripScrollRef = useRef<NativeScrollView>(null);
  const [bitmapState, setBitmapState] = useState<ResolvedBitmap>({
    uri: "",
    width: null,
    height: null,
    bytes: null,
    loading: false,
    error: null,
  });

  useEffect(() => {
    setCurrentTheme(theme);
  }, [theme]);

  useEffect(() => {
    markWorkspaceActive(workspaceId);
  }, [workspaceId]);

  useEffect(() => {
    if (focusedAgentFromLayout) {
      recordFocusedAgent(workspaceId, focusedAgentFromLayout);
      setActiveAgentId(focusedAgentFromLayout);
    }
  }, [focusedAgentFromLayout, workspaceId]);

  // Receive explicit "open in right split" updates from chat clicks / lightbox.
  useEffect(() => {
    const pending = getSplitSelection(workspaceId);
    if (pending) {
      setDirectOverride(pending);
      setSelectedKey(pending.key);
      if (pending.agentId) {
        setActiveAgentId(pending.agentId);
      }
      setZoomMode("fit");
      setZoomFactor(1);
    }
  }, [workspaceId]);

  useEffect(() => {
    return subscribeSplitSelection((targetWorkspaceId, selection) => {
      if (targetWorkspaceId !== workspaceId) return;
      setDirectOverride(selection);
      setSelectedKey(selection.key);
      if (selection.agentId) {
        setActiveAgentId(selection.agentId);
      }
      setZoomMode("fit");
      setZoomFactor(1);
    });
  }, [workspaceId]);

  const refreshImages = useCallback(
    async (isInitial = false) => {
      if (isInitial) setScanning(true);
      setScanError(null);
      try {
        const res = await scanWorkspace({ workspaceId });
        if (!mountedRef.current) return;
        setImages(res.images);
        setWorkspaceImagesCache(workspaceId, res.images);
        const incomingKeys = res.images.map(keyForImageItem);
        const scopedList =
          scopeRef.current === "agent" && activeAgentId
            ? res.images.filter((img) => img.agentId === activeAgentId)
            : res.images;

        if (knownKeysRef.current === null) {
          knownKeysRef.current = new Set(incomingKeys);
          if (!selectedKeyRef.current && !directOverrideRef.current && scopedList.length > 0) {
            const latest = scopedList[scopedList.length - 1]!;
            setSelectedKey(keyForImageItem(latest));
          }
        } else {
          const newlyAdded = incomingKeys.filter((k) => !knownKeysRef.current!.has(k));
          if (newlyAdded.length > 0) {
            for (const k of newlyAdded) knownKeysRef.current.add(k);
            const scopedNewKeys =
              scopeRef.current === "agent" && activeAgentId
                ? newlyAdded.filter((k) => k.startsWith(`${activeAgentId}::`))
                : newlyAdded;
            const effectiveNewKeys = scopedNewKeys.length > 0 ? scopedNewKeys : [];
            const hasActiveImage = Boolean(selectedKeyRef.current || directOverrideRef.current);
            if ((!hasActiveImage || (autoJumpRef.current && effectiveNewKeys.length > 0)) && scopedList.length > 0) {
              const latestScoped = scopedList[scopedList.length - 1]!;
              setDirectOverride(null);
              setSelectedKey(keyForImageItem(latestScoped));
              setNewImageKeys([]);
              setZoomMode("fit");
              setZoomFactor(1);
            } else if (effectiveNewKeys.length > 0) {
              // Keep manual selection locked; only notify in top banner.
              setNewImageKeys((prev) => [...new Set([...prev, ...effectiveNewKeys])]);
            }
          } else if (!selectedKeyRef.current && !directOverrideRef.current && scopedList.length > 0) {
            const latest = scopedList[scopedList.length - 1]!;
            setSelectedKey(keyForImageItem(latest));
          }
        }
      } catch (error) {
        if (!mountedRef.current) return;
        setScanError(error instanceof Error ? error.message : "扫描工作区图片失败");
      } finally {
        if (mountedRef.current) setScanning(false);
      }
    },
    [activeAgentId, scanWorkspace, workspaceId],
  );

  const scheduleRefresh = useCallback(
    (delayMs = 150) => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void refreshImages(false);
      }, delayMs);
    },
    [refreshImages],
  );

  useEffect(() => {
    knownKeysRef.current = null;
    void refreshImages(true);
  }, [workspaceId]);

  useSubscription(viewerEventsSubscription, {}, (event) => {
    if ((event.type === "turn_before" || event.type === "turn_after") && event.workspaceId === workspaceId) {
      scheduleRefresh(event.type === "turn_before" ? 160 : 60);
    }
  });

  useEffect(() => {
    if (!activeAgentId) return;
    const sub = paseo.agents.ref(activeAgentId).timeline.subscribe((msg) => {
      const evType = msg.event.type;
      if (evType === "timeline") {
        const itemType = msg.event.item.type;
        if (itemType === "user_message" || itemType === "assistant_message" || itemType === "tool_call") {
          scheduleRefresh(itemType === "user_message" ? 80 : 240);
        }
      } else if (evType === "replacement" || evType === "rewind" || evType === "subscription_restored") {
        scheduleRefresh(150);
      }
    });
    return () => {
      sub();
    };
  }, [activeAgentId, paseo, scheduleRefresh]);

  const visibleImages = useMemo(() => {
    if (scope === "agent" && activeAgentId) {
      return images.filter((img) => img.agentId === activeAgentId);
    }
    return images;
  }, [activeAgentId, images, scope]);

  useEffect(() => {
    if (directOverride && (!activeAgentId || scope === "workspace" || directOverride.agentId === activeAgentId)) {
      return;
    }
    if (selectedKey && visibleImages.some((img) => keyForImageItem(img) === selectedKey)) {
      return;
    }
    const latest = visibleImages[visibleImages.length - 1];
    setDirectOverride(null);
    setSelectedKey(latest ? keyForImageItem(latest) : null);
    setNewImageKeys([]);
  }, [activeAgentId, directOverride, scope, selectedKey, visibleImages]);

  const activeItem = useMemo(() => {
    const pool = scope === "agent" && activeAgentId ? visibleImages : images;
    if (!selectedKey) return pool[pool.length - 1] ?? null;
    const directMatch =
      pool.find((img) => keyForImageItem(img) === selectedKey) ??
      pool.find((img) => img.src === selectedKey);
    if (directMatch) return directMatch;

    if (directOverride) {
      const byCachedUri = pool.find((img) => {
        if (img.kind !== "file") return img.src === directOverride.uri;
        const cached = getCachedBitmap(img.filePath ?? img.src);
        return Boolean(cached && cached.uri === directOverride.uri);
      });
      if (byCachedUri) return byCachedUri;
    }
    return null;
  }, [activeAgentId, directOverride, images, scope, selectedKey, visibleImages]);

  const activeStripIndex = useMemo(() => {
    if (!activeItem) return -1;
    const key = keyForImageItem(activeItem);
    return visibleImages.findIndex((img) => keyForImageItem(img) === key);
  }, [activeItem, visibleImages]);

  const thumbPx = prefs.stripThumbSize === "compact" ? 42 : 56;
  const thumbStep = thumbPx + 8;

  useEffect(() => {
    if (activeStripIndex < 0) return;
    stripScrollRef.current?.scrollTo({
      x: Math.max(0, activeStripIndex * thumbStep - 80),
      animated: true,
    });
  }, [activeStripIndex, thumbStep, visibleImages.length]);

  const targetUriOrFile = useMemo(() => {
    if (directOverride && (!activeItem || selectedKey === directOverride.key)) {
      return {
        key: directOverride.key,
        kind: directOverride.kind,
        src: directOverride.uri,
        filePath: directOverride.filePath,
        cwd: directOverride.cwd,
        label: directOverride.label,
      };
    }
    if (activeItem) {
      return {
        key: keyForImageItem(activeItem),
        kind: activeItem.kind,
        src: activeItem.src,
        filePath: activeItem.filePath,
        cwd: activeItem.cwd,
        label: activeItem.label,
      };
    }
    return null;
  }, [activeItem, directOverride, selectedKey]);

  useEffect(() => {
    if (!targetUriOrFile) {
      setBitmapState({ uri: "", width: null, height: null, bytes: null, loading: false, error: null });
      return;
    }

    let cancelled = false;
    const { kind, src, filePath, cwd } = targetUriOrFile;

    if (kind !== "file" || /^data:image\/|^https?:\/\/|^blob:/i.test(src)) {
      setBitmapState({
        uri: src,
        width: null,
        height: null,
        bytes: null,
        loading: false,
        error: null,
      });
      Image.getSize(
        src,
        (w, h) => {
          if (!cancelled) {
            setBitmapState((prev) => (prev.uri === src ? { ...prev, width: w, height: h } : prev));
          }
        },
        () => {},
      );
      return () => {
        cancelled = true;
      };
    }

    const pathToRead = filePath ?? src;
    const cached = getCachedBitmap(pathToRead);
    if (cached) {
      setBitmapState({ ...cached, loading: false, error: null });
      return;
    }

    setBitmapState({ uri: "", width: null, height: null, bytes: null, loading: true, error: null });
    void readFile({ path: pathToRead, cwd })
      .then((res) => {
        if (cancelled) return;
        const meta: CachedBitmapMeta = {
          uri: res.dataUri,
          width: res.width,
          height: res.height,
          bytes: res.bytes,
        };
        setCachedBitmap(pathToRead, meta);
        setBitmapState({ ...meta, loading: false, error: null });
      })
      .catch((error) => {
        if (cancelled) return;
        setBitmapState({
          uri: "",
          width: null,
          height: null,
          bytes: null,
          loading: false,
          error: error instanceof Error ? error.message : "图片加载失败",
        });
      });

    return () => {
      cancelled = true;
    };
  }, [readFile, targetUriOrFile]);

  const handleSelectItem = (item: ImageItem) => {
    const key = keyForImageItem(item);
    setDirectOverride(null);
    setSelectedKey(key);
    setNewImageKeys((prev) => prev.filter((k) => k !== key));
    setZoomMode("fit");
    setZoomFactor(1);
  };

  const handleJumpToNewest = () => {
    const targetKey = newImageKeys[newImageKeys.length - 1];
    const target =
      (targetKey ? visibleImages.find((img) => keyForImageItem(img) === targetKey) : null) ??
      visibleImages[visibleImages.length - 1] ??
      (targetKey ? images.find((img) => keyForImageItem(img) === targetKey) : null) ??
      images[images.length - 1];
    if (target) {
      handleSelectItem(target);
    }
    setNewImageKeys([]);
  };

  const handleOpenFullscreen = () => {
    if (!bitmapState.uri || !targetUriOrFile) return;
    if (Platform.OS === "web") {
      openWebLightbox({
        uri: bitmapState.uri,
        label: targetUriOrFile.label,
        rawSrc: targetUriOrFile.src,
        kind: targetUriOrFile.kind,
        filePath: targetUriOrFile.filePath,
        cwd: targetUriOrFile.cwd,
        agentId: activeAgentId,
        workspaceId,
        galleryItems: visibleImages.length > 0 ? visibleImages : undefined,
        initialIndex: activeStripIndex >= 0 ? activeStripIndex : undefined,
      });
      return;
    }
    setNativeModalOpen(true);
  };

  const handleSave = async () => {
    if (!bitmapState.uri || !targetUriOrFile) return;
    try {
      const saved = await saveImageAsset(bitmapState.uri, targetUriOrFile.label);
      if (saved) toast.show("已保存图片", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败");
    }
  };

  const natural =
    bitmapState.width && bitmapState.height && bitmapState.width > 0 && bitmapState.height > 0
      ? { width: bitmapState.width, height: bitmapState.height }
      : null;

  const fitSize = useMemo(() => {
    if (!natural || stageBox.width <= 0 || stageBox.height <= 0) return null;
    const scale = Math.min(stageBox.width / natural.width, stageBox.height / natural.height, 1);
    return {
      width: Math.max(1, Math.floor(natural.width * scale)),
      height: Math.max(1, Math.floor(natural.height * scale)),
      scale,
    };
  }, [natural, stageBox.height, stageBox.width]);

  const effectiveScale = zoomMode === "fit" ? (fitSize?.scale ?? 1) : zoomFactor;
  const scaledDims = useMemo(() => {
    if (!natural) {
      return {
        width: Math.max(240, Math.floor(stageBox.width * zoomFactor)),
        height: Math.max(200, Math.floor(stageBox.height * zoomFactor)),
      };
    }
    return {
      width: Math.max(1, Math.round(natural.width * effectiveScale)),
      height: Math.max(1, Math.round(natural.height * effectiveScale)),
    };
  }, [effectiveScale, natural, stageBox.height, stageBox.width, zoomFactor]);

  const resolvedAccent = useMemo(
    () => resolveConfiguredAccent(prefs, theme.colors.accent, theme.colors.accentForeground),
    [prefs, theme.colors.accent, theme.colors.accentForeground],
  );
  const styles = useMemo(
    () => createStyles(theme, layout.compact, prefs, resolvedAccent),
    [theme, layout.compact, prefs, resolvedAccent],
  );
  const scaleBadge = zoomMode === "fit" ? "Fit" : `${Math.round(zoomFactor * 100)}%`;

  return (
    <View testID="civ-panel" style={styles.root}>
      <View style={styles.toolbar}>
        <View style={styles.titleRow}>
          <Icon name="Image" size={16} color={theme.colors.foreground} />
          <Text style={styles.title} numberOfLines={1}>
            {targetUriOrFile?.label ?? "看图分屏"}
          </Text>
          {natural ? (
            <Text style={styles.meta}>
              {natural.width} × {natural.height}
            </Text>
          ) : null}
        </View>

        <View style={styles.controls}>
          {activeAgentId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setScopeOverride((scope === "agent" ? "workspace" : "agent"))}
              style={[styles.btn, scope === "workspace" ? styles.btnActive : null]}
            >
              <Text style={[styles.btnText, scope === "workspace" ? styles.btnTextActive : null]}>
                {scope === "agent" ? "当前会话" : "全工作区"}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={!bitmapState.uri}
            onPress={() => {
              setZoomMode("scale");
              setZoomFactor(nextZoomStep(effectiveScale, -1));
            }}
            style={styles.btn}
          >
            <Text style={styles.btnText}>−</Text>
          </Pressable>
          <Text style={styles.scaleLabel}>{scaleBadge}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={!bitmapState.uri}
            onPress={() => {
              setZoomMode("scale");
              setZoomFactor(nextZoomStep(effectiveScale, 1));
            }}
            style={styles.btn}
          >
            <Text style={styles.btnText}>+</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!bitmapState.uri}
            onPress={() => {
              setZoomMode("fit");
              setZoomFactor(1);
            }}
            style={[styles.btn, zoomMode === "fit" ? styles.btnActive : null]}
          >
            <Text style={[styles.btnText, zoomMode === "fit" ? styles.btnTextActive : null]}>Fit</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!bitmapState.uri}
            onPress={() => {
              setZoomMode("scale");
              setZoomFactor(1);
            }}
            style={[
              styles.btn,
              zoomMode === "scale" && Math.abs(zoomFactor - 1) < 0.02 ? styles.btnActive : null,
            ]}
          >
            <Text
              style={[
                styles.btnText,
                zoomMode === "scale" && Math.abs(zoomFactor - 1) < 0.02 ? styles.btnTextActive : null,
              ]}
            >
              100%
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!bitmapState.uri}
            onPress={() => void handleSave()}
            style={styles.btn}
          >
            <Text style={styles.btnText}>保存</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!bitmapState.uri}
            onPress={handleOpenFullscreen}
            style={styles.btn}
          >
            <Text style={styles.btnText}>全屏</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => void refreshImages(false)}
            style={styles.btn}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
          </Pressable>
        </View>
      </View>

      {newImageKeys.length > 0 ? (
        <View style={styles.banner}>
          <Pressable accessibilityRole="button" onPress={handleJumpToNewest} style={styles.bannerMain}>
            <Icon name="Sparkles" size={14} color={resolvedAccent.accentForeground} />
            <Text style={styles.bannerText}>
              发现 {newImageKeys.length} 张新图片 · 点击切换到最新
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="忽略提示"
            onPress={() => setNewImageKeys([])}
            style={styles.bannerClose}
          >
            <Icon name="X" size={14} color={resolvedAccent.accentForeground} />
          </Pressable>
        </View>
      ) : null}

      <View
        style={styles.stage}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          setStageBox({ width: Math.max(0, width - 16), height: Math.max(0, height - 16) });
        }}
      >
        {scanning && images.length === 0 && !directOverride ? (
          <Loading />
        ) : scanError ? (
          <Text style={styles.errorText}>{scanError}</Text>
        ) : bitmapState.loading ? (
          <Loading />
        ) : bitmapState.error ? (
          <Text style={styles.errorText}>{bitmapState.error}</Text>
        ) : !bitmapState.uri ? (
          <View style={styles.emptyState}>
            <Icon name="Image" size={32} color={theme.colors.foregroundMuted} />
            <Text style={styles.emptyText}>当前对话暂无图片</Text>
            <Text style={styles.emptyHint}>
              在对话中直接点击图片可弹出全屏灯箱（支持 ←/→ 切换），或点“在右侧分屏打开”送来这里边聊边看
            </Text>
            {scope === "agent" && images.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setScopeOverride("workspace")}
                style={[styles.btn, styles.btnActive, { marginTop: 6 }]}
              >
                <Text style={[styles.btnText, styles.btnTextActive]}>
                  查看全工作区图片 ({images.length})
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : zoomMode === "fit" ? (
          <Pressable accessibilityRole="button" onPress={handleOpenFullscreen} style={styles.fitPress}>
            <Image
              source={{ uri: bitmapState.uri }}
              resizeMode="contain"
              onLoad={(e) => {
                const w = e.nativeEvent.source?.width;
                const h = e.nativeEvent.source?.height;
                if (w && h) {
                  setBitmapState((prev) =>
                    prev.width === w && prev.height === h ? prev : { ...prev, width: w, height: h },
                  );
                }
              }}
              style={
                fitSize
                  ? { width: fitSize.width, height: fitSize.height }
                  : { width: "100%", height: "100%" }
              }
            />
          </Pressable>
        ) : (
          <ScrollView style={styles.scrollFill} contentContainerStyle={styles.scrollCenter}>
            <ScrollView horizontal contentContainerStyle={styles.scrollCenter}>
              <Pressable accessibilityRole="button" onPress={handleOpenFullscreen}>
                <Image
                  source={{ uri: bitmapState.uri }}
                  resizeMode="contain"
                  style={{ width: scaledDims.width, height: scaledDims.height }}
                />
              </Pressable>
            </ScrollView>
          </ScrollView>
        )}
      </View>

      {visibleImages.length > 0 ? (
        <View style={styles.strip}>
          <ScrollView
            ref={stripScrollRef}
            horizontal
            contentContainerStyle={styles.stripContent}
          >
            {visibleImages.map((item, idx) => {
              const key = keyForImageItem(item);
              const selected = idx === activeStripIndex;
              return (
                <ThumbnailChip
                  key={key}
                  item={item}
                  selected={selected}
                  size={thumbPx}
                  accentColor={resolvedAccent.accent}
                  theme={theme}
                  readFile={readFile}
                  onPress={() => handleSelectItem(item)}
                />
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {Platform.OS !== "web" && nativeModalOpen && bitmapState.uri ? (
        <Modal
          title={targetUriOrFile?.label ?? "图片预览"}
          open={nativeModalOpen}
          onOpenChange={setNativeModalOpen}
        >
          <Modal.Content scrollable={false}>
            <View style={{ flex: 1, minHeight: 260, justifyContent: "center", alignItems: "center" }}>
              <Image
                source={{ uri: bitmapState.uri }}
                resizeMode="contain"
                style={{ width: "100%", height: "100%" }}
              />
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function ThumbnailChip({
  item,
  selected,
  size,
  accentColor,
  theme,
  readFile,
  onPress,
}: {
  item: ImageItem;
  selected: boolean;
  size: number;
  accentColor: string;
  theme: PluginWorkspacePanelProps["theme"];
  readFile: (input: { path: string; cwd: string }) => Promise<{
    dataUri: string;
    mime: string;
    width: number | null;
    height: number | null;
    bytes: number;
  }>;
  onPress: () => void;
}) {
  const [thumbUri, setThumbUri] = useState<string>(() => {
    if (item.kind !== "file") return item.src;
    return getCachedBitmap(item.filePath ?? item.src)?.uri ?? "";
  });

  useEffect(() => {
    if (item.kind !== "file") {
      setThumbUri(item.src);
      return;
    }
    const targetPath = item.filePath ?? item.src;
    const cached = getCachedBitmap(targetPath);
    if (cached) {
      setThumbUri(cached.uri);
      return;
    }
    let cancelled = false;
    void readFile({ path: targetPath, cwd: item.cwd })
      .then((res) => {
        if (cancelled) return;
        setCachedBitmap(targetPath, {
          uri: res.dataUri,
          width: res.width,
          height: res.height,
          bytes: res.bytes,
        });
        setThumbUri(res.dataUri);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [item, readFile]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      onPress={onPress}
      style={{
        width: size,
        height: size,
        borderRadius: 8,
        overflow: "hidden",
        borderWidth: 2,
        borderColor: selected ? accentColor : theme.colors.border,
        backgroundColor: theme.colors.surface2,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {thumbUri ? (
        <Image source={{ uri: thumbUri }} resizeMode="cover" style={{ width: "100%", height: "100%" }} />
      ) : (
        <Icon name="Image" size={18} color={theme.colors.foregroundMuted} />
      )}
    </Pressable>
  );
}

function createStyles(
  theme: PluginWorkspacePanelProps["theme"],
  compact: boolean,
  prefs: ChatImageViewerPreferences,
  resolvedAccent: { accent: string; accentForeground: string },
) {
  const btnRadius =
    prefs.uiStyle === "pill" ? 999 : prefs.uiStyle === "minimal" ? 4 : prefs.uiStyle === "glass" ? 8 : 6;
  const btnBg =
    prefs.buttonTone === "ghost"
      ? "transparent"
      : prefs.uiStyle === "glass"
        ? "rgba(128,136,156,0.16)"
        : theme.colors.surface2;
  const btnBorderWidth = prefs.buttonTone === "ghost" || prefs.uiStyle === "minimal" || prefs.uiStyle === "glass" ? 1 : 0;

  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: theme.colors.surface0,
    },
    toolbar: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      paddingHorizontal: compact ? 10 : 12,
      paddingVertical: 8,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    titleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      flexShrink: 1,
      minWidth: 100,
    },
    title: {
      color: theme.colors.foreground,
      fontSize: 13,
      fontWeight: "600",
      flexShrink: 1,
    },
    meta: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
    },
    controls: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 6,
    },
    btn: {
      minHeight: 28,
      paddingHorizontal: 8,
      borderRadius: btnRadius,
      borderWidth: btnBorderWidth,
      borderColor: theme.colors.border,
      backgroundColor: btnBg,
      alignItems: "center",
      justifyContent: "center",
    },
    btnActive: {
      backgroundColor: resolvedAccent.accent,
      borderColor: resolvedAccent.accent,
    },
    btnText: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "600",
    },
    btnTextActive: {
      color: resolvedAccent.accentForeground,
    },
    scaleLabel: {
      minWidth: 38,
      textAlign: "center",
      color: theme.colors.foreground,
      fontSize: 12,
    },
    banner: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: resolvedAccent.accent,
      paddingHorizontal: 12,
      paddingVertical: 6,
      gap: 8,
    },
    bannerMain: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    bannerText: {
      color: resolvedAccent.accentForeground,
      fontSize: 12,
      fontWeight: "600",
    },
    bannerClose: {
      padding: 4,
    },
    stage: {
      flex: 1,
      minHeight: 0,
      padding: 8,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: theme.colors.surface0,
    },
    fitPress: {
      flex: 1,
      width: "100%",
      alignItems: "center",
      justifyContent: "center",
    },
    scrollFill: {
      flex: 1,
      width: "100%",
    },
    scrollCenter: {
      flexGrow: 1,
      alignItems: "center",
      justifyContent: "center",
    },
    emptyState: {
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
      gap: 8,
    },
    emptyText: {
      color: theme.colors.foreground,
      fontSize: 14,
      fontWeight: "600",
    },
    emptyHint: {
      color: theme.colors.foregroundMuted,
      fontSize: 12,
      textAlign: "center",
      maxWidth: 280,
    },
    errorText: {
      color: theme.colors.statusDanger,
      fontSize: 13,
      padding: 16,
      textAlign: "center",
    },
    strip: {
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      paddingVertical: 8,
      paddingHorizontal: 10,
    },
    stripContent: {
      flexDirection: "row",
      gap: 8,
      alignItems: "center",
    },
  });
}
