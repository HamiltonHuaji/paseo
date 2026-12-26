import {
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { UsageSource } from "../../../plugins/usage-sources/index.js";
import type { AgentClient } from "../../agent-sdk-types.js";
import { isAuthRpcError, isNotLoggedInMessage } from "./auth.js";
import type { AntigravityRpc } from "./native-rpc.js";

const HUB_SIGN_IN_HINT =
  "AGY_ENABLE_HUB=1 agy --hub --hub-port=51524 --app_data_dir=antigravity-cli";

export const ANTIGRAVITY_USAGE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
  '<path transform="translate(12 12) scale(0.24) translate(-55.738 -56.945)" d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"/>' +
  "</svg>";

const QuotaBucketSchema = z
  .object({
    bucketId: z.string().optional(),
    displayName: z.string().optional(),
    description: z.string().optional(),
    window: z.string().optional(),
    remainingFraction: z.number().finite().optional(),
    resetTime: z.string().optional(),
  })
  .passthrough();

const QuotaGroupSchema = z
  .object({
    displayName: z.string().optional(),
    description: z.string().optional(),
    buckets: z.array(QuotaBucketSchema).default([]),
  })
  .passthrough();

const UserQuotaSummaryResponseSchema = z
  .object({
    response: z
      .object({
        groups: z.array(QuotaGroupSchema).default([]),
        description: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ModelQuotaConfigSchema = z
  .object({
    label: z.string().optional(),
    modelId: z.string().optional(),
    disabled: z.boolean().optional(),
    quotaInfo: z
      .object({
        remainingFraction: z.number().finite().optional(),
        resetTime: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const UserStatusResponseSchema = z
  .object({
    userStatus: z
      .object({
        email: z.string().optional(),
        userTier: z
          .object({
            id: z.string().optional(),
            name: z.string().optional(),
            description: z.string().optional(),
          })
          .passthrough()
          .optional(),
        planStatus: z
          .object({
            planInfo: z
              .object({
                planName: z.string().optional(),
                teamsTier: z.string().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        cascadeModelConfigData: z
          .object({
            errorMessage: z.string().optional(),
            clientModelConfigs: z.array(ModelQuotaConfigSchema).default([]),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const AuthStatusResponseSchema = z
  .object({
    authResult: z
      .object({
        hasValidAuth: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function parseWindowSpec(window: string | undefined): {
  label: string;
  shortUnit: string;
  durationSeconds?: number;
  order: number;
} {
  const normalized = window?.trim().toLowerCase() ?? "";
  if (normalized === "5h") {
    return { label: "5-hour", shortUnit: "5h", durationSeconds: 18_000, order: 0 };
  }
  if (normalized === "daily" || normalized === "1d" || normalized === "24h") {
    return { label: "Daily", shortUnit: "1d", durationSeconds: 86_400, order: 1 };
  }
  if (normalized === "weekly" || normalized === "7d") {
    return { label: "Weekly", shortUnit: "wk", durationSeconds: 604_800, order: 2 };
  }
  const hoursMatch = normalized.match(/^(\d+)h$/);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    return {
      label: `${hours}-hour`,
      shortUnit: `${hours}h`,
      durationSeconds: hours * 3_600,
      order: 0,
    };
  }
  const daysMatch = normalized.match(/^(\d+)d$/);
  if (daysMatch) {
    const days = Number(daysMatch[1]);
    return {
      label: `${days}-day`,
      shortUnit: `${days}d`,
      durationSeconds: days * 86_400,
      order: 1,
    };
  }
  return {
    label: window?.trim() || "Quota",
    shortUnit: window?.trim() || "",
    order: 3,
  };
}

function shortGroupLabel(displayName: string): string {
  const trimmed = displayName.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("claude") && lower.includes("gpt")) return "Claude/GPT";
  const firstWord = trimmed.split(/\s+/)[0];
  return firstWord || trimmed;
}

function formatPlanLabel(
  planInfo: { planName?: string; teamsTier?: string } | undefined,
): string | undefined {
  const planName = planInfo?.planName?.trim();
  if (planName) return planName;
  const tier = planInfo?.teamsTier?.trim();
  if (!tier) return undefined;
  const cleaned = tier
    .replace(/^TEAMS_TIER_/, "")
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return cleaned || undefined;
}

function formatShortWindowLabel(
  multipleGroups: boolean,
  shortGroup: string,
  shortUnit: string,
): string | undefined {
  if (!multipleGroups) return shortUnit || undefined;
  return shortUnit ? `${shortGroup} ${shortUnit}` : shortGroup;
}

function windowsFromQuotaSummary(
  groups: readonly z.infer<typeof QuotaGroupSchema>[],
): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const multipleGroups = groups.length > 1;
  for (const [groupIndex, group] of groups.entries()) {
    const groupName = group.displayName?.trim() || `Group ${groupIndex + 1}`;
    const shortGroup = shortGroupLabel(groupName);
    const orderedBuckets = [...group.buckets].sort(
      (a, b) => parseWindowSpec(a.window).order - parseWindowSpec(b.window).order,
    );
    for (const [bucketIndex, bucket] of orderedBuckets.entries()) {
      if (typeof bucket.remainingFraction !== "number") continue;
      const spec = parseWindowSpec(bucket.window);
      const usedPct = clampPct((1 - bucket.remainingFraction) * 100);
      const id = bucket.bucketId?.trim() || `group-${groupIndex}-${bucketIndex}`;
      const label = multipleGroups ? `${groupName} · ${spec.label}` : spec.label;
      const shortLabel = formatShortWindowLabel(multipleGroups, shortGroup, spec.shortUnit);
      windows.push(
        windowFromUsedPct({
          id,
          label,
          shortLabel,
          summary: groupIndex === 0,
          utilizationPct: usedPct,
          durationSeconds: spec.durationSeconds,
          resetsAt: bucket.resetTime ?? null,
          tone: toneFromUsedPct(usedPct),
        }),
      );
    }
  }
  return windows;
}

function windowsFromModelConfigs(
  models: readonly z.infer<typeof ModelQuotaConfigSchema>[],
): UsageWindow[] {
  const pools = new Map<
    string,
    { id: string; labels: string[]; remainingFraction: number; resetTime: string | null }
  >();
  for (const model of models) {
    if (model.disabled) continue;
    const remainingFraction = model.quotaInfo?.remainingFraction;
    if (typeof remainingFraction !== "number") continue;
    const resetTime = model.quotaInfo?.resetTime ?? null;
    const key = `${remainingFraction.toFixed(6)}|${resetTime ?? ""}`;
    const existing = pools.get(key);
    const label = model.label?.trim() || model.modelId?.trim() || "Model";
    if (existing) {
      existing.labels.push(label);
    } else {
      pools.set(key, {
        id: `pool-${model.modelId?.trim() || pools.size}`,
        labels: [label],
        remainingFraction,
        resetTime,
      });
    }
  }
  return [...pools.values()].map((pool, index) => {
    const usedPct = clampPct((1 - pool.remainingFraction) * 100);
    const label =
      pool.labels.length > 2
        ? `${pool.labels[0]} +${pool.labels.length - 1} models`
        : pool.labels.join(", ");
    return windowFromUsedPct({
      id: pool.id,
      label,
      summary: index === 0,
      utilizationPct: usedPct,
      resetsAt: pool.resetTime,
      tone: toneFromUsedPct(usedPct),
    });
  });
}

async function handleMissingQuota(
  rpc: Pick<AntigravityRpc, "call">,
  statusResult: PromiseSettledResult<z.infer<typeof UserStatusResponseSchema>>,
  summaryResult: PromiseSettledResult<z.infer<typeof UserQuotaSummaryResponseSchema>>,
  userStatus: z.infer<typeof UserStatusResponseSchema>["userStatus"],
  signal?: AbortSignal,
): Promise<UsageReport> {
  if (isNotLoggedInMessage(userStatus?.cascadeModelConfigData?.errorMessage)) {
    return unavailable({ kind: "rejected", status: 401, refreshedBy: HUB_SIGN_IN_HINT });
  }
  const authResult = await rpc
    .call({
      method: "GetAuthStatus",
      body: {},
      schema: AuthStatusResponseSchema,
      signal,
      timeoutMs: 5_000,
    })
    .catch(() => null);
  // Proto3 JSON omits false booleans, so an unauthenticated Hub returns `{"authResult":{}}`.
  if (authResult?.authResult !== undefined && authResult.authResult.hasValidAuth !== true) {
    return unavailable({ kind: "rejected", status: 401, refreshedBy: HUB_SIGN_IN_HINT });
  }
  if (!userStatus) {
    if (summaryResult.status === "rejected") throw summaryResult.reason;
    if (statusResult.status === "rejected") throw statusResult.reason;
  }
  return unavailable({
    kind: "no_quota",
    detail: "Antigravity returned no quota windows for this account.",
  });
}

function formatUserPlanLabel(
  userStatus: z.infer<typeof UserStatusResponseSchema>["userStatus"],
): string | undefined {
  return userStatus?.userTier?.name?.trim() || formatPlanLabel(userStatus?.planStatus?.planInfo);
}

function isAnyAuthRejection(...results: ReadonlyArray<PromiseSettledResult<unknown>>): boolean {
  return results.some((result) => result.status === "rejected" && isAuthRpcError(result.reason));
}

export async function readAntigravityUsage(
  rpc: Pick<AntigravityRpc, "call">,
  signal?: AbortSignal,
): Promise<UsageReport> {
  const [statusResult, summaryResult] = await Promise.allSettled([
    rpc.call({
      method: "GetUserStatus",
      body: {},
      schema: UserStatusResponseSchema,
      signal,
      timeoutMs: 15_000,
    }),
    rpc.call({
      method: "RetrieveUserQuotaSummary",
      body: {},
      schema: UserQuotaSummaryResponseSchema,
      signal,
      timeoutMs: 15_000,
    }),
  ]);

  if (isAnyAuthRejection(statusResult, summaryResult)) {
    return unavailable({ kind: "rejected", status: 401, refreshedBy: HUB_SIGN_IN_HINT });
  }

  const userStatus =
    statusResult.status === "fulfilled" ? statusResult.value.userStatus : undefined;
  const summaryGroups =
    summaryResult.status === "fulfilled" ? (summaryResult.value.response?.groups ?? []) : [];

  const summaryWindows = windowsFromQuotaSummary(summaryGroups);
  const windows =
    summaryWindows.length > 0
      ? summaryWindows
      : windowsFromModelConfigs(userStatus?.cascadeModelConfigData?.clientModelConfigs ?? []);

  if (windows.length === 0) {
    return handleMissingQuota(rpc, statusResult, summaryResult, userStatus, signal);
  }

  const email = userStatus?.email?.trim();
  const details: UsageDetail[] = email ? [{ id: "account", label: "Account", value: email }] : [];

  return {
    status: "available",
    planLabel: formatUserPlanLabel(userStatus),
    windows,
    balances: [],
    details,
  };
}

export function createAntigravityUsageSource(
  getClient: () => Pick<AgentClient, "isAvailable" | "fetchUsage"> | undefined,
): UsageSource {
  return {
    id: "antigravity",
    label: "Antigravity",
    icon: ANTIGRAVITY_USAGE_ICON_SVG,
    providers: ["antigravity"],
    async discover(scope: UsageScope) {
      if (scope.kind === "session" && scope.provider !== "antigravity") return [];
      const client = getClient();
      if (!client?.fetchUsage || !(await client.isAvailable())) return [];
      return [
        {
          key: "default",
          harness: "Antigravity",
          provider: "antigravity",
          input: { transport: "hub" },
        },
      ];
    },
    async fetch() {
      const client = getClient();
      if (!client?.fetchUsage) throw new Error("Antigravity provider is unavailable");
      return client.fetchUsage();
    },
  };
}
