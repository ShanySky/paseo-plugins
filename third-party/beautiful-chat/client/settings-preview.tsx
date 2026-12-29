import React, { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useFrostedGlass } from "./components/frosted";
import { usePointerGlow } from "./components/glow";
import { MarkdownView } from "./components/markdown/markdown-view";
import { ReasoningTrace } from "./components/reasoning-trace";
import { useSelectionActions } from "./components/selection-actions";
import { TaskList } from "./components/task-list";
import { ToolCallout } from "./components/tool-callouts";
import { UserMessage } from "./components/user-message";
import { radius, type ExtendedThemeTokens } from "./components/theme-tokens";
import type { EnhancerPreferences } from "./preferences";
import { getSettingsCopy, type SettingsCopy } from "./settings-i18n";
import { toolCardStartsExpanded } from "./tool-collapse";
import { reasoningStartsExpanded, useHostAutoExpandReasoning } from "./reasoning-collapse";
import type { ReasoningTraceData, TaskListData, ToolCalloutData } from "../shared/contracts";

export function SettingsPreview({
  preferences,
  tokens,
  copy: providedCopy,
}: {
  preferences: EnhancerPreferences;
  tokens: ExtendedThemeTokens;
  copy?: SettingsCopy;
}) {
  useSelectionActions(tokens, preferences.selectionActions);
  usePointerGlow(preferences.pointerGlow);
  useFrostedGlass(preferences.frostedGlass);
  const hostAutoExpand = useHostAutoExpandReasoning();
  const reasoningExpanded = reasoningStartsExpanded(preferences, hostAutoExpand);
  const copy = useMemo(
    () => providedCopy ?? getSettingsCopy(preferences.language).copy,
    [providedCopy, preferences.language],
  );
  const reasoning = useMemo<ReasoningTraceData>(
    () => ({
      id: "settings-reasoning",
      agentModel: "",
      durationMs: 0,
      totalTokens: 128,
      status: "completed",
      steps: [
        {
          id: "read",
          number: 1,
          title: copy.preview.reasoningTitle,
          status: "completed",
          content: copy.preview.reasoningContent,
        },
      ],
    }),
    [copy.preview.reasoningContent, copy.preview.reasoningTitle],
  );
  const bash = useMemo<ToolCalloutData>(
    () => ({
      id: "settings-bash",
      tool: "bash",
      title: copy.preview.bashTitle,
      status: "running",
      command: "npm run typecheck",
      shell: {
        command: "npm run typecheck",
        stdout: copy.preview.bashStdout,
      },
    }),
    [copy.preview.bashStdout, copy.preview.bashTitle],
  );
  const checklist = useMemo<TaskListData>(
    () => ({
      id: "settings-checklist",
      phaseName: copy.preview.checklistPhase,
      tasks: [
        {
          id: "layout",
          title: copy.preview.taskReviewTitle,
          phase: copy.preview.taskReviewPhase,
          status: "completed",
        },
        {
          id: "types",
          title: copy.preview.taskTypesTitle,
          phase: copy.preview.taskTypesPhase,
          status: "in_progress",
        },
      ],
    }),
    [
      copy.preview.checklistPhase,
      copy.preview.taskReviewPhase,
      copy.preview.taskReviewTitle,
      copy.preview.taskTypesPhase,
      copy.preview.taskTypesTitle,
    ],
  );
  const textStyle = { color: tokens.foregroundMuted, fontFamily: tokens.fontUi };
  return (
    <View testID="settings-preview" style={[styles.panel, { borderColor: tokens.borderSubtle, backgroundColor: tokens.surface1 }]}>
      <View style={[styles.header, { borderBottomColor: tokens.borderSubtle }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground, fontFamily: tokens.fontUi }]}>
          {copy.preview.title}
        </Text>
        <Text style={[styles.description, textStyle]}>{copy.preview.description}</Text>
      </View>
      <View style={styles.conversation}>
        {preferences.enhancedUserBubble ? (
          <UserMessage
            text={copy.preview.userPrompt}
            tokens={tokens}
            foldAfterLines={preferences.promptFoldLimit}
            markdown={preferences.userMarkdown}
            variant={preferences.userBubbleVariant}
          />
        ) : (
          <Text style={[styles.note, textStyle]}>{copy.preview.hostPromptNote}</Text>
        )}
        <ReasoningTrace
          key={`reasoning-${reasoningExpanded}`}
          data={reasoning}
          tokens={tokens}
          defaultExpanded={reasoningExpanded}
        />
        <ToolCallout
          key={`tool-${preferences.expandWhileRunning}-${preferences.expandFailedTools}-${preferences.collapseTools.join(",")}-${preferences.collapseLineLimit}`}
          data={bash}
          tokens={tokens}
          defaultExpanded={toolCardStartsExpanded(bash, preferences)}
        />
        <View style={styles.reply}>
          {preferences.assistantMarkdown ? (
            <MarkdownView
              text={copy.preview.replyMarkdown}
              tokens={tokens}
              variant={preferences.markdownVariant}
              foldCodeAfter={preferences.codeFoldLimit}
            />
          ) : (
            <Text style={[styles.note, textStyle]}>{copy.preview.hostReplyNote}</Text>
          )}
        </View>
        <View>
          <Text style={[styles.label, textStyle]}>{copy.preview.checklistLabel}</Text>
          <TaskList data={checklist} tokens={tokens} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderWidth: 1, borderRadius: radius.card, overflow: "hidden", minWidth: 0 },
  header: { padding: 16, gap: 4, borderBottomWidth: 1 },
  title: { fontSize: 16, lineHeight: 24, fontWeight: "700" },
  description: { fontSize: 12, lineHeight: 20 },
  conversation: { padding: 16, gap: 8 },
  note: { fontSize: 12, lineHeight: 20, paddingVertical: 8 },
  reply: { paddingVertical: 8 },
  label: { fontSize: 10, lineHeight: 16, fontWeight: "600" },
});
