import type { DateFormatStyle } from "./settings";

const MS_PER_DAY = 86_400_000;
const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * 将宿主组件传入的 Date / ISO 字符串 / 毫秒时间戳解析为有效 Date。
 */
export function parseDateLike(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    const parsed = new Date(ms);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  return null;
}

/**
 * 按本地自然日计算两个日期相差的天数（date 距 now 过去了几天），
 * 通过 UTC 午夜差规避夏令时 23h/25h 误差。
 */
export function localCalendarDaysBetween(date: Date, now: Date): number {
  const utcDate = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const utcNow = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((utcNow - utcDate) / MS_PER_DAY);
}

/**
 * 返回本地日期键（YYYY-MM-DD），用于检测跨日唤醒。
 */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * 按主流聊天软件 5 档自然日规则格式化消息时间：
 * - 今天：HH:mm
 * - 昨天：昨天 HH:mm
 * - 2–6 天前：周X HH:mm
 * - 今年更早（≥7 天）：M月D日 HH:mm（natural）或 MM-DD HH:mm（compact）
 * - 跨年：YYYY年M月D日 HH:mm（natural）或 YYYY-MM-DD HH:mm（compact）
 * - 未来时间（时钟偏差）：同年显示月日+时分，跨年显示年月日+时分
 */
export function formatChatTimestamp(
  date: Date,
  now: Date = new Date(),
  style: DateFormatStyle = "natural",
): string {
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(now.getTime())) {
    return "";
  }

  const timeStr = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const diffDays = localCalendarDaysBetween(date, now);

  if (diffDays === 0) {
    return timeStr;
  }
  if (diffDays === 1) {
    return `昨天 ${timeStr}`;
  }
  if (diffDays >= 2 && diffDays <= 6) {
    return `${ZH_WEEKDAYS[date.getDay()]} ${timeStr}`;
  }

  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const sameYear = year === now.getFullYear();

  if (sameYear) {
    return style === "compact"
      ? `${pad2(month)}-${pad2(day)} ${timeStr}`
      : `${month}月${day}日 ${timeStr}`;
  }

  return style === "compact"
    ? `${year}-${pad2(month)}-${pad2(day)} ${timeStr}`
    : `${year}年${month}月${day}日 ${timeStr}`;
}

/**
 * 悬浮提示使用的完整精确时间：YYYY-MM-DD 周X HH:mm:ss。
 */
export function formatFullTimestamp(date: Date): string {
  if (!Number.isFinite(date.getTime())) {
    return "";
  }
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const weekday = ZH_WEEKDAYS[date.getDay()];
  const hh = pad2(date.getHours());
  const mm = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  return `${year}-${month}-${day} ${weekday} ${hh}:${mm}:${ss}`;
}

/**
 * 计算距离下一个本地午夜（00:00:01）的毫秒数，用于跨天自动刷新。
 */
export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    1,
    0,
  );
  const delta = nextMidnight.getTime() - now.getTime();
  return Math.max(1000, delta);
}
