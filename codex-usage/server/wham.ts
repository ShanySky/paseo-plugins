import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  usedPctOf,
  windowFromReportedDuration,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

const optionalNumber = z.preprocess(
  (value) =>
    typeof value === "number" || (typeof value === "string" && value.trim() !== "")
      ? value
      : undefined,
  z.coerce.number().finite().optional(),
);

const lenientNumber = optionalNumber.catch(undefined);

const windowSchema = z.object({
  used_percent: optionalNumber,
  reset_at: optionalNumber,
  limit_window_seconds: optionalNumber,
  window_minutes: optionalNumber,
});

const rateLimitSchema = z.object({
  primary_window: windowSchema.nullish(),
  secondary_window: windowSchema.nullish(),
});

const spendControlSchema = z.object({
  individual_limit: z
    .object({
      used_percent: optionalNumber,
      remaining_percent: optionalNumber,
      reset_at: optionalNumber,
      unit: z.string().nullish().catch(undefined),
      used: lenientNumber,
      limit: lenientNumber,
      remaining: lenientNumber,
    })
    .nullish(),
});

const whamResponseSchema = z.object({
  plan_type: z.string().nullish(),
  rate_limit: rateLimitSchema.nullish(),
  additional_rate_limits: z
    .array(
      z.object({
        limit_name: z.string().nullish(),
        metered_feature: z.string().nullish(),
        rate_limit: rateLimitSchema.nullish(),
      }),
    )
    .nullish(),
  code_review_rate_limit: rateLimitSchema.nullish(),
  spend_control: spendControlSchema.nullish(),
  credits: z
    .object({
      has_credits: z.boolean().nullish(),
      unlimited: z.boolean().nullish(),
      balance: lenientNumber,
    })
    .nullish(),
});

export function toIsoTimestamp(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return toIsoTimestamp(Number(trimmed));
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  return new Date(parsedMs).toISOString();
}

export function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function buildRateLimitWindows({
  rateLimit,
  scope,
  summary = false,
}: {
  rateLimit: z.infer<typeof rateLimitSchema> | null | undefined;
  scope?: { id: string; label: string };
  summary?: boolean;
}): UsageWindow[] {
  if (!rateLimit) return [];
  return (["primary_window", "secondary_window"] as const).flatMap((slot) => {
    const value = rateLimit[slot];
    if (!value || value.used_percent === undefined) return [];
    const isPrimary = slot === "primary_window";
    const durationSeconds =
      value.limit_window_seconds !== undefined && value.limit_window_seconds > 0
        ? value.limit_window_seconds
        : value.window_minutes !== undefined && value.window_minutes > 0
          ? value.window_minutes * 60
          : null;
    const usedPct = clampPct(value.used_percent);
    return [
      windowFromReportedDuration({
        durationSeconds,
        unknown: {
          id: isPrimary ? "unknown_primary" : "unknown_secondary",
          label: isPrimary ? "Primary limit" : "Secondary limit",
          shortLabel: "",
        },
        scope,
        summary,
        utilizationPct: usedPct,
        resetsAt: toIsoTimestamp(value.reset_at),
        tone: toneFromUsedPct(usedPct),
      }),
    ];
  });
}

function spendBalanceIdentity(
  unit: string | null | undefined,
): Pick<UsageBalance, "id" | "label" | "shortLabel" | "unit"> | null {
  switch (unit?.trim().toLowerCase()) {
    case "credit":
    case "credits":
      return {
        id: "individual_limit_credits",
        label: "Spend credits",
        shortLabel: "spend",
        unit: "credits",
      };
    case "usd":
      return {
        id: "individual_limit_usd",
        label: "Spend limit",
        shortLabel: "spend",
        unit: "usd",
      };
    default:
      return null;
  }
}

function buildIndividualLimitBalance(
  limit: z.infer<typeof spendControlSchema>["individual_limit"],
): UsageBalance | null {
  const identity = spendBalanceIdentity(limit?.unit);
  if (!limit || !identity) return null;
  const { used, limit: cap } = limit;
  const remaining =
    limit.remaining ??
    (used !== undefined && cap !== undefined ? Math.max(0, cap - used) : undefined);
  if (used === undefined && cap === undefined && remaining === undefined) return null;
  return {
    ...identity,
    used,
    remaining,
    limit: cap,
    tone: toneFromUsedPct(usedPctOf(used, cap)),
  };
}

export type WhamParseResult =
  | { ok: true; report: Extract<UsageReport, { status: "available" }> }
  | { ok: false; kind: "non_json" | "invalid_schema" };

export function parseWhamUsageResponse(
  rawText: string,
  observedAtIso?: string,
): WhamParseResult {
  const cleaned = rawText.replace(/^\uFEFF/, "").trim();
  if (!cleaned || cleaned.startsWith("<")) {
    return { ok: false, kind: "non_json" };
  }

  let jsonValue: unknown;
  try {
    jsonValue = JSON.parse(cleaned);
  } catch {
    return { ok: false, kind: "non_json" };
  }

  if (jsonValue === null || typeof jsonValue !== "object" || Array.isArray(jsonValue)) {
    return { ok: false, kind: "invalid_schema" };
  }

  const parsed = whamResponseSchema.safeParse(jsonValue);
  if (!parsed.success) {
    return { ok: false, kind: "invalid_schema" };
  }

  const usage = parsed.data;
  const windows: UsageWindow[] = [
    ...buildRateLimitWindows({ rateLimit: usage.rate_limit, summary: true }),
    ...(usage.additional_rate_limits ?? []).flatMap((limit) => {
      const identity = limit.metered_feature?.trim() || limit.limit_name?.trim();
      if (!identity) return [];
      return buildRateLimitWindows({
        rateLimit: limit.rate_limit,
        scope: {
          id: `limit:${encodeURIComponent(identity)}`,
          label: limit.limit_name?.trim() || identity,
        },
      });
    }),
    ...(usage.spend_control?.individual_limit
      ? (() => {
          const limit = usage.spend_control.individual_limit;
          const usedPct =
            limit.used_percent !== undefined
              ? clampPct(limit.used_percent)
              : limit.remaining_percent !== undefined
                ? clampPct(100 - limit.remaining_percent)
                : undefined;
          if (usedPct === undefined) return [];
          const remainingPct =
            limit.remaining_percent !== undefined
              ? clampPct(limit.remaining_percent)
              : Math.max(0, 100 - usedPct);
          return [
            {
              id: "individual_limit",
              label: "Individual spend limit",
              summary: true,
              usedPct,
              remainingPct,
              resetsAt: toIsoTimestamp(limit.reset_at),
              tone: toneFromUsedPct(usedPct),
            } satisfies UsageWindow,
          ];
        })()
      : []),
    ...buildRateLimitWindows({
      rateLimit: usage.code_review_rate_limit,
      scope: { id: "code_review", label: "Code review" },
    }),
  ];

  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];

  if (usage.credits?.balance !== undefined) {
    balances.push({
      id: "credits",
      label: "Credits",
      shortLabel: "cr",
      remaining: usage.credits.balance,
      unit: "credits",
      tone: balanceToneFromRemaining(usage.credits.balance),
    });
  } else if (usage.credits?.unlimited) {
    details.push({
      id: "credits-unlimited",
      label: "Credits",
      value: "Unlimited",
      tone: "ok",
    });
  }

  const spendBalance = buildIndividualLimitBalance(usage.spend_control?.individual_limit);
  if (spendBalance) {
    balances.push(spendBalance);
  }

  const planLabel = usage.plan_type?.trim() || undefined;
  return {
    ok: true,
    report: {
      status: "available",
      ...(planLabel ? { planLabel } : {}),
      ...(observedAtIso ? { observedAt: observedAtIso } : {}),
      windows,
      balances,
      details,
    },
  };
}
