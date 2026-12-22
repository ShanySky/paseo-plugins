import type {
  SubagentState,
  SubagentStatus,
  SubagentStep,
} from "../shared/contracts.js";
import { isSafeConversationId } from "./conversation-id.js";
import type { TranscriptFileKind } from "./path-safety.js";

export const SUBAGENT_CREATED_MARKER = "Created the following subagent:";
export const MAX_LABEL_LENGTH = 120;
export const MAX_SUMMARY_LENGTH = 200;
export const MAX_DETAIL_LENGTH = 8000;
export const MAX_STEPS_PER_SUBAGENT = 300;
export const MAX_TIMESTAMP_LENGTH = 64;
export const MAX_MODEL_LENGTH = 128;
export const MAX_TOOL_NAME_LENGTH = 128;

const TIMESTAMP_HEADER_RE = /^(?:(?:Created At|Completed At): [^\r\n]*\r?\n)+/;
const TRUNCATED_SUFFIX = "\n…[已截断]";
const SHORT_TRUNCATED_SUFFIX = "…";
const COMPACT_TRUNCATED_ARG_SUFFIX = "…[日志已截断]";

export interface DiscoveredSubagent {
  conversationId: string;
  label: string;
  logAbsoluteUri?: string;
  timestamp?: string;
}

export interface SubagentParserOptions {
  id: string;
  parentId: string;
  label?: string;
  startedAt?: string;
  trackState: boolean;
  onSubagentDiscovered?: (info: DiscoveredSubagent) => void;
}

interface ToolSlot {
  toolName: string;
  stepId?: string;
  isInvokeSubagent: boolean;
  invokeMeta?: {
    label: string;
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= SHORT_TRUNCATED_SUFFIX.length) {
    return text.slice(0, maxLen);
  }
  return text.slice(0, maxLen - SHORT_TRUNCATED_SUFFIX.length) + SHORT_TRUNCATED_SUFFIX;
}

export function truncateDetail(text: string, maxLen: number = MAX_DETAIL_LENGTH): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= TRUNCATED_SUFFIX.length) {
    return text.slice(0, maxLen);
  }
  return text.slice(0, maxLen - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX;
}

function toSingleLineSummary(text: string, maxLen: number = MAX_SUMMARY_LENGTH): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return truncateText(collapsed, maxLen);
}

/**
 * Only accepts `Created the following subagent:` at the start of the receipt body (optionally
 * preceded by `Created At:` / `Completed At:` headers), then extracts the first balanced JSON
 * object and tolerates trailing English prose.
 */
export function extractCreatedSubagentPayload(
  content: string,
): { conversationId: string; logAbsoluteUri?: string } | null {
  const body = content.replace(TIMESTAMP_HEADER_RE, "").trimStart();
  if (!body.startsWith(SUBAGENT_CREATED_MARKER)) {
    return null;
  }

  let cursor = SUBAGENT_CREATED_MARKER.length;
  while (cursor < body.length && /\s/.test(body[cursor]!)) {
    cursor += 1;
  }
  if (cursor >= body.length || body[cursor] !== "{") {
    return null;
  }

  const start = cursor;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;

  for (let index = start; index < body.length; index += 1) {
    const ch = body[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = index + 1;
        break;
      }
    }
  }

  if (end === -1) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end));
  } catch {
    return null;
  }

  if (!isPlainRecord(parsed)) return null;
  const conversationId = parsed.conversationId;
  if (typeof conversationId !== "string" || !isSafeConversationId(conversationId)) {
    return null;
  }

  let logAbsoluteUri: string | undefined;
  if (Object.prototype.hasOwnProperty.call(parsed, "logAbsoluteUri") && parsed.logAbsoluteUri !== undefined) {
    if (typeof parsed.logAbsoluteUri !== "string" || parsed.logAbsoluteUri.trim().length === 0) {
      return null;
    }
    logAbsoluteUri = parsed.logAbsoluteUri;
  }

  return { conversationId, logAbsoluteUri };
}

function unescapeTruncatedJsonStringBody(rawBody: string): string {
  let result = "";
  for (let index = 0; index < rawBody.length; index += 1) {
    const ch = rawBody[index]!;
    if (ch !== "\\") {
      result += ch;
      continue;
    }
    if (index + 1 >= rawBody.length) {
      break;
    }
    const next = rawBody[index + 1]!;
    switch (next) {
      case '"':
        result += '"';
        index += 1;
        break;
      case "\\":
        result += "\\";
        index += 1;
        break;
      case "/":
        result += "/";
        index += 1;
        break;
      case "b":
        result += "\b";
        index += 1;
        break;
      case "f":
        result += "\f";
        index += 1;
        break;
      case "n":
        result += "\n";
        index += 1;
        break;
      case "r":
        result += "\r";
        index += 1;
        break;
      case "t":
        result += "\t";
        index += 1;
        break;
      case "u": {
        const hex = rawBody.slice(index + 2, index + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          result += String.fromCharCode(parseInt(hex, 16));
          index += 5;
        } else {
          index = rawBody.length;
        }
        break;
      }
      default:
        result += next;
        index += 1;
        break;
    }
  }
  return result;
}

export function unwrapCompactToolArgs(
  args: unknown,
  fileKind: TranscriptFileKind,
  isTruncatedToolCalls: boolean,
): Record<string, unknown> {
  if (!isPlainRecord(args)) return {};
  if (fileKind !== "compact") {
    return args;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" || !value.startsWith('"')) {
      out[key] = value;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(value);
      out[key] = typeof parsed === "string" ? parsed : value;
    } catch {
      if (isTruncatedToolCalls) {
        const body = value.slice(1);
        out[key] = `${unescapeTruncatedJsonStringBody(body)}${COMPACT_TRUNCATED_ARG_SUFFIX}`;
      } else {
        out[key] = value;
      }
    }
  }
  return out;
}

export function extractSubagentLabel(args: Record<string, unknown>): string {
  const role = typeof args.Role === "string" ? args.Role.trim() : "";
  if (role.length > 0) return truncateText(role, MAX_LABEL_LENGTH);

  const typeName = typeof args.TypeName === "string" ? args.TypeName.trim() : "";
  if (typeName.length > 0) return truncateText(typeName, MAX_LABEL_LENGTH);

  const prompt = typeof args.Prompt === "string" ? args.Prompt : "";
  const firstNonEmpty = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstNonEmpty) return truncateText(firstNonEmpty, MAX_LABEL_LENGTH);

  return "子代理";
}

function formatToolArgs(args: Record<string, unknown>): string {
  if (Object.keys(args).length === 0) return "";
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function formatToolArgsSummary(toolName: string, args: Record<string, unknown>): string {
  const hint =
    (typeof args.toolSummary === "string" && args.toolSummary.trim()) ||
    (typeof args.Role === "string" && args.Role.trim()) ||
    (typeof args.CommandLine === "string" && args.CommandLine.trim()) ||
    (typeof args.Path === "string" && args.Path.trim()) ||
    "";
  if (!hint) return truncateText(toolName, MAX_SUMMARY_LENGTH);
  return toSingleLineSummary(`${toolName}: ${hint}`, MAX_SUMMARY_LENGTH);
}

function hasTruncatedToolCalls(record: Record<string, unknown>): boolean {
  const truncated = record.truncated_fields;
  return Array.isArray(truncated) && truncated.includes("tool_calls");
}

function normalizeStatus(raw: unknown): string {
  return typeof raw === "string" ? raw.toUpperCase() : "";
}

function normalizeTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TIMESTAMP_LENGTH ||
    trimmed.includes("\r") ||
    trimmed.includes("\n")
  ) {
    return undefined;
  }
  return trimmed;
}

export class SubagentTranscriptParser {
  private readonly id: string;
  private readonly parentId: string;
  private readonly initialLabel: string;
  private readonly initialStartedAt?: string;
  private readonly trackState: boolean;
  private readonly onSubagentDiscovered?: (info: DiscoveredSubagent) => void;

  private pendingSlots: ToolSlot[] = [];
  private model?: string;
  private status: SubagentStatus = "running";
  private startedAt?: string;
  private updatedAt?: string;
  private currentAction?: string = "启动中";
  private steps: SubagentStep[] = [];
  private stepById = new Map<string, SubagentStep>();
  private stepSeq = 0;
  private resetEpoch = 0;

  constructor(options: SubagentParserOptions) {
    this.id = options.id;
    this.parentId = options.parentId;
    this.initialLabel = truncateText(options.label ?? "子代理", MAX_LABEL_LENGTH);
    this.initialStartedAt = normalizeTimestamp(options.startedAt);
    this.startedAt = this.initialStartedAt;
    this.trackState = options.trackState;
    this.onSubagentDiscovered = options.onSubagentDiscovered;
  }

  reset(): void {
    this.resetEpoch += 1;
    this.pendingSlots = [];
    this.model = undefined;
    this.status = "running";
    this.startedAt = this.initialStartedAt;
    this.updatedAt = undefined;
    this.currentAction = "启动中";
    this.steps = [];
    this.stepById.clear();
    this.stepSeq = 0;
  }

  invalidatePendingBatch(): void {
    this.pendingSlots = [];
  }

  recordMalformedLine(): void {
    this.invalidatePendingBatch();
  }

  recordTruncatedLine(droppedBytes: number): void {
    // An oversize dropped line may have been a tool receipt or PLANNER_RESPONSE, so invalidate the
    // whole pending batch until the next clean PLANNER_RESPONSE to avoid slot-shift misbinding.
    this.invalidatePendingBatch();
    if (!this.trackState) return;
    this.pushStep({
      id: this.nextStepId("trunc"),
      type: "error",
      summary: toSingleLineSummary(`单行日志超长已跳过（约 ${droppedBytes} 字节）`),
      detail: `日志单行超过缓冲上限，已丢弃 ${droppedBytes} 字节并失效当前工具配对批次。`,
      timestamp: this.updatedAt,
    });
  }

  processRecord(record: Record<string, unknown>, fileKind: TranscriptFileKind): void {
    const type = typeof record.type === "string" ? record.type.toUpperCase() : "";
    const status = normalizeStatus(record.status);
    const timestamp = normalizeTimestamp(record.created_at);

    if (this.trackState && timestamp) {
      if (!this.startedAt) this.startedAt = timestamp;
      this.updatedAt = timestamp;
    }

    switch (type) {
      case "USER_INPUT":
        this.pendingSlots = [];
        break;
      case "PLANNER_RESPONSE":
        this.handlePlannerResponse(record, fileKind, status, timestamp);
        break;
      case "GENERIC":
        this.handleGeneric(record, status, timestamp);
        break;
      case "SYSTEM_MESSAGE":
        // Do not consume pendingSlots.
        if (this.trackState) {
          this.status = "running";
          this.currentAction = "收到系统/后台消息，等待响应";
        }
        break;
      case "ERROR_MESSAGE":
        // Do not consume pendingSlots and do not force-overwrite terminal state.
        if (this.trackState) {
          const message =
            (typeof record.error === "string" && record.error.trim()) ||
            (typeof record.content === "string" && record.content.trim()) ||
            "未知错误";
          this.pushStep({
            id: this.nextStepId("err"),
            type: "error",
            summary: toSingleLineSummary(message),
            detail: truncateDetail(message),
            timestamp,
          });
        }
        break;
      case "CHECKPOINT":
        // Known metadata record; does not consume pendingSlots.
        break;
      default:
        // Unknown record types could obscure batch boundaries; invalidate until next PLANNER_RESPONSE.
        this.invalidatePendingBatch();
        break;
    }
  }

  getState(): SubagentState {
    return {
      id: this.id,
      parentId: this.parentId,
      label: this.initialLabel,
      ...(this.model ? { model: this.model } : {}),
      status: this.status,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.updatedAt ? { updatedAt: this.updatedAt } : {}),
      ...(this.currentAction ? { currentAction: this.currentAction } : {}),
      steps: this.steps.map((step) => ({ ...step })),
    };
  }

  private handlePlannerResponse(
    record: Record<string, unknown>,
    fileKind: TranscriptFileKind,
    status: string,
    timestamp: string | undefined,
  ): void {
    // Always end the previous batch of tool slots on every PLANNER_RESPONSE.
    this.pendingSlots = [];

    if (this.trackState && typeof record.model === "string" && record.model.trim().length > 0) {
      this.model = truncateText(record.model.trim(), MAX_MODEL_LENGTH);
    }

    if (this.trackState && typeof record.thinking === "string" && record.thinking.trim().length > 0) {
      const thinking = record.thinking.trim();
      this.pushStep({
        id: this.nextStepId("think"),
        type: "thinking",
        summary: toSingleLineSummary(`思考：${thinking}`),
        detail: truncateDetail(thinking),
        timestamp,
      });
    }

    if (this.trackState && typeof record.content === "string" && record.content.trim().length > 0) {
      const content = record.content.trim();
      this.pushStep({
        id: this.nextStepId("text"),
        type: "text",
        summary: toSingleLineSummary(content),
        detail: truncateDetail(content),
        timestamp,
      });
    }

    const rawToolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    const hasMalformedToolCall = rawToolCalls.some((item) => !isPlainRecord(item));
    const truncatedToolCalls = hasTruncatedToolCalls(record);
    let lastToolName: string | undefined;

    for (const rawCall of rawToolCalls) {
      if (!isPlainRecord(rawCall)) continue;
      const rawName =
        typeof rawCall.name === "string" && rawCall.name.trim().length > 0
          ? rawCall.name.trim()
          : "unknown_tool";
      const toolName = truncateText(rawName, MAX_TOOL_NAME_LENGTH);
      const unwrappedArgs = unwrapCompactToolArgs(rawCall.args, fileKind, truncatedToolCalls);
      lastToolName = toolName;

      let stepId: string | undefined;
      if (this.trackState) {
        stepId = this.nextStepId("tool");
        const formattedArgs = formatToolArgs(unwrappedArgs);
        this.pushStep({
          id: stepId,
          type: "tool",
          name: toolName,
          summary: formatToolArgsSummary(toolName, unwrappedArgs),
          ...(formattedArgs ? { detail: truncateDetail(`输入：\n${formattedArgs}`) } : {}),
          timestamp,
        });
      }

      if (status !== "CANCELED" && !hasMalformedToolCall) {
        const isInvokeSubagent = rawName === "invoke_subagent";
        this.pendingSlots.push({
          toolName,
          stepId,
          isInvokeSubagent,
          ...(isInvokeSubagent ? { invokeMeta: { label: extractSubagentLabel(unwrappedArgs) } } : {}),
        });
      }
    }

    if (!this.trackState) return;

    if (status === "ERROR" || status === "CANCELED") {
      this.status = "error";
      this.currentAction = undefined;
    } else if (status === "DONE" && rawToolCalls.length === 0) {
      this.status = "done";
      this.currentAction = undefined;
    } else {
      this.status = "running";
      if (lastToolName) {
        this.currentAction = truncateText(`调用 ${lastToolName}`, MAX_SUMMARY_LENGTH);
      }
    }
  }

  private handleGeneric(
    record: Record<string, unknown>,
    status: string,
    timestamp: string | undefined,
  ): void {
    const slot = this.pendingSlots.shift();
    const content = typeof record.content === "string" ? record.content : "";
    const isFailure = status === "ERROR" || status === "CANCELED";

    if (slot?.isInvokeSubagent && !isFailure) {
      const payload = extractCreatedSubagentPayload(content);
      if (payload) {
        this.onSubagentDiscovered?.({
          conversationId: payload.conversationId,
          label: slot.invokeMeta?.label ?? "子代理",
          logAbsoluteUri: payload.logAbsoluteUri,
          timestamp,
        });
      }
    }

    if (this.trackState) {
      if (slot?.stepId) {
        const step = this.stepById.get(slot.stepId);
        if (step) {
          if (content.trim().length > 0) {
            const outputSection = `输出：\n${content.trim()}`;
            const combined = step.detail ? `${step.detail}\n\n${outputSection}` : outputSection;
            step.detail = truncateDetail(combined, MAX_DETAIL_LENGTH);
          }
          if (isFailure) {
            step.type = "error";
            step.summary = toSingleLineSummary(
              `${slot.toolName} (${status}): ${content.trim() || "执行失败"}`,
            );
          }
          if (timestamp) {
            step.timestamp = timestamp;
          }
        }
      } else if (isFailure) {
        const failureText = content.trim() || `工具执行状态：${status}`;
        this.pushStep({
          id: this.nextStepId("err"),
          type: "error",
          summary: toSingleLineSummary(failureText),
          detail: truncateDetail(failureText),
          timestamp,
        });
      }

      if (isFailure) {
        this.status = "error";
        this.currentAction = undefined;
      } else {
        this.status = "running";
        if (slot?.toolName) {
          this.currentAction = truncateText(
            status === "RUNNING" ? `等待 ${slot.toolName} 运行` : `已返回 ${slot.toolName}`,
            MAX_SUMMARY_LENGTH,
          );
        }
      }
    }
  }

  private nextStepId(prefix: string): string {
    this.stepSeq += 1;
    return `${this.id}:g${this.resetEpoch}:${prefix}:${this.stepSeq}`;
  }

  private pushStep(step: SubagentStep): void {
    this.steps.push(step);
    this.stepById.set(step.id, step);
    if (this.steps.length > MAX_STEPS_PER_SUBAGENT) {
      const removed = this.steps.shift();
      if (removed) {
        this.stepById.delete(removed.id);
      }
    }
  }
}
