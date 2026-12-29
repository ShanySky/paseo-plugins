import assert from "node:assert/strict";
import test from "node:test";
import {
  formatChatTimestamp,
  formatFullTimestamp,
  localCalendarDaysBetween,
  localDateKey,
  msUntilNextLocalMidnight,
  parseDateLike,
} from "../shared/format-time";

// 固定基准时间：2026-12-29 周二 19:05:00（本地时区）
const NOW = new Date(2026, 11, 29, 19, 5, 0);

test("5 档自然日格式化（中文自然式）覆盖今天/昨天/周几/今年更早/往年", () => {
  // 今天（哪怕相隔 18 小时，仍属同一自然日）
  assert.equal(formatChatTimestamp(new Date(2026, 11, 29, 0, 15, 0), NOW, "natural"), "00:15");
  assert.equal(formatChatTimestamp(new Date(2026, 11, 29, 18, 54, 0), NOW, "natural"), "18:54");

  // 昨天（哪怕只隔了 20 分钟跨越午夜，也算昨天）
  const earlyMorning = new Date(2026, 11, 29, 0, 10, 0);
  const lateYesterday = new Date(2026, 11, 28, 23, 50, 0);
  assert.equal(formatChatTimestamp(lateYesterday, earlyMorning, "natural"), "昨天 23:50");
  assert.equal(formatChatTimestamp(new Date(2026, 11, 28, 9, 5, 0), NOW, "natural"), "昨天 09:05");

  // 2–6 天前：显示周几
  assert.equal(formatChatTimestamp(new Date(2026, 11, 27, 14, 30, 0), NOW, "natural"), "周日 14:30");
  assert.equal(formatChatTimestamp(new Date(2026, 11, 26, 18, 54, 0), NOW, "natural"), "周六 18:54");
  assert.equal(formatChatTimestamp(new Date(2026, 11, 23, 8, 0, 0), NOW, "natural"), "周三 08:00");

  // 7 天及以上且同年：省去今年年份
  assert.equal(formatChatTimestamp(new Date(2026, 11, 22, 18, 54, 0), NOW, "natural"), "12月22日 18:54");
  assert.equal(formatChatTimestamp(new Date(2026, 0, 3, 7, 4, 0), NOW, "natural"), "1月3日 07:04");

  // 跨年：显示完整年月日
  assert.equal(formatChatTimestamp(new Date(2025, 11, 19, 18, 54, 0), NOW, "natural"), "2025年12月19日 18:54");
});

test("紧凑数字式（compact）在 7 天以上和跨年时输出 MM-DD / YYYY-MM-DD", () => {
  assert.equal(formatChatTimestamp(new Date(2026, 11, 29, 18, 54, 0), NOW, "compact"), "18:54");
  assert.equal(formatChatTimestamp(new Date(2026, 11, 28, 18, 54, 0), NOW, "compact"), "昨天 18:54");
  assert.equal(formatChatTimestamp(new Date(2026, 11, 26, 18, 54, 0), NOW, "compact"), "周六 18:54");
  assert.equal(formatChatTimestamp(new Date(2026, 0, 3, 7, 4, 0), NOW, "compact"), "01-03 07:04");
  assert.equal(formatChatTimestamp(new Date(2025, 11, 19, 18, 54, 0), NOW, "compact"), "2025-12-19 18:54");
});

test("跨年边界上的昨天与近一周仍按自然日准确显示", () => {
  const newYearsDay = new Date(2027, 0, 1, 9, 0, 0); // 2027-01-01 周五
  const newYearsEve = new Date(2026, 11, 31, 23, 55, 0); // 2026-12-31 周四
  assert.equal(localCalendarDaysBetween(newYearsEve, newYearsDay), 1);
  assert.equal(formatChatTimestamp(newYearsEve, newYearsDay, "natural"), "昨天 23:55");

  const dec29 = new Date(2026, 11, 29, 10, 0, 0); // 周二，距 2027-01-01 为 3 天
  assert.equal(localCalendarDaysBetween(dec29, newYearsDay), 3);
  assert.equal(formatChatTimestamp(dec29, newYearsDay, "natural"), "周二 10:00");

  const dec24 = new Date(2026, 11, 24, 10, 0, 0); // 距 2027-01-01 为 8 天且跨年
  assert.equal(formatChatTimestamp(dec24, newYearsDay, "natural"), "2026年12月24日 10:00");
});

test("未来时间（时钟偏差）与非法日期安全降级", () => {
  const tomorrow = new Date(2026, 11, 30, 8, 10, 0);
  assert.equal(formatChatTimestamp(tomorrow, NOW, "natural"), "12月30日 08:10");
  assert.equal(formatChatTimestamp(tomorrow, NOW, "compact"), "12-30 08:10");

  const nextYear = new Date(2027, 0, 2, 8, 10, 0);
  assert.equal(formatChatTimestamp(nextYear, NOW, "natural"), "2027年1月2日 08:10");
  assert.equal(formatChatTimestamp(nextYear, NOW, "compact"), "2027-01-02 08:10");

  assert.equal(formatChatTimestamp(new Date(Number.NaN), NOW, "natural"), "");
  assert.equal(formatFullTimestamp(new Date(Number.NaN)), "");
});

test("悬浮完整时间、日期键、解析器与午夜倒计时计算准确", () => {
  const sample = new Date(2026, 11, 28, 18, 54, 12);
  assert.equal(formatFullTimestamp(sample), "2026-12-28 周一 18:54:12");
  assert.equal(localDateKey(sample), "2026-12-28");

  assert.ok(parseDateLike(sample) instanceof Date);
  assert.equal(parseDateLike("2026-12-28T10:54:12Z")?.getTime(), Date.parse("2026-12-28T10:54:12Z"));
  assert.equal(parseDateLike(sample.getTime())?.getTime(), sample.getTime());
  assert.equal(parseDateLike(""), null);
  assert.equal(parseDateLike(0), null);
  assert.equal(parseDateLike("not-a-date"), null);
  assert.equal(parseDateLike(null), null);

  const beforeMidnight = new Date(2026, 11, 29, 23, 59, 50, 0);
  assert.equal(msUntilNextLocalMidnight(beforeMidnight), 11_000);
});
