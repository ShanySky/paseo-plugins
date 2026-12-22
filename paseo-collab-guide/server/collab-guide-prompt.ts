import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Marker prefix used to avoid appending the collaboration guidance block twice in one open request.
 */
export const COLLAB_GUIDE_MARKER = "[paseo-collab-guide]";

/**
 * Label key attached to read-only advisor/committee child agents so they do not recursively spawn more advisors.
 */
export const COLLAB_ROLE_LABEL_KEY = "paseo_collab_role";

function resolveReferenceDocPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const directCandidate = path.resolve(currentDir, "..", "REFERENCE.md");
  if (existsSync(directCandidate)) {
    return directCandidate;
  }
  const parentCandidate = path.resolve(currentDir, "..", "..", "REFERENCE.md");
  if (existsSync(parentCandidate)) {
    return parentCandidate;
  }
  return directCandidate;
}

/**
 * Authoritative on-demand reference document path deployed alongside the plugin.
 */
export const COLLAB_GUIDE_REFERENCE_PATH = resolveReferenceDocPath();

/**
 * Compact prompt when autonomous read-only triggers are enabled. Detailed rules live in `REFERENCE.md`.
 */
export const COLLAB_GUIDE_AUTO_PROMPT = `${COLLAB_GUIDE_MARKER} 跨模型协作路由：
1. 满足有效授权且无禁派时，查 \`list_profiles\`（看 \`windows\` 与 \`balances\`/\`credits\`，点数充裕照常可用）按需触发：\`paseo-committee\`（2 轮未解/高分歧）、\`paseo-advisor\`（边界/高风险挑刺）、\`paseo-handoff\`（阶段切换/长会话交接）。
2. 交权后旧会话立即停写；只读顾问/会诊带 \`labels.${COLLAB_ROLE_LABEL_KEY}\` 且禁递归。
3. 项目有更具体审核/交接规则时以项目规则为准。
细则 \`read_file\`：\`${COLLAB_GUIDE_REFERENCE_PATH}\``;

/**
 * Compact manual-only prompt when `allowAutoReadOnlyTriggers` is disabled.
 */
export const COLLAB_GUIDE_MANUAL_ONLY_PROMPT = `${COLLAB_GUIDE_MARKER} 跨模型协作路由（仅显式调用模式）：
1. 已关只读自主触发，仅用户显式要求且有授权/无禁派时，查 \`list_profiles\`（看 \`windows\` 与 \`balances\`/\`credits\`）调用 \`paseo-committee\`/\`paseo-advisor\`/\`paseo-handoff\`。
2. 交权后旧会话立即停写；只读顾问/会诊带 \`labels.${COLLAB_ROLE_LABEL_KEY}\` 且禁递归。
3. 项目有更具体审核/交接规则时以项目规则为准。
细则 \`read_file\`：\`${COLLAB_GUIDE_REFERENCE_PATH}\``;
