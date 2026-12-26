import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageReport } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { UsageSourceRegistry } from "../../../plugins/usage-sources/index.js";
import { ProviderSnapshotManager } from "../../provider-snapshot-manager.js";
import { AntigravityClient } from "./client.js";
import { AntigravityRpcError } from "./native-rpc.js";
import { createAntigravityUsageSource, readAntigravityUsage } from "./usage.js";

describe("antigravity usage", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each<UsageReport>([
    {
      status: "available",
      windows: [{ id: "gemini-5h", label: "5-hour", usedPct: 60, resetsAt: null }],
    },
    {
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "agy" },
    },
  ])("lists $status Hub usage through the configured provider registry", async (report) => {
    // Isolate the external account query while retaining the real client and registry wrappers.
    const fetchUsage = vi
      .spyOn(AntigravityClient.prototype, "fetchUsage")
      .mockImplementation(async function (this: AntigravityClient) {
        expect(this).toBeInstanceOf(AntigravityClient);
        return report;
      });
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      runtimeSettings: { antigravity: { command: [process.execPath] } },
    });
    try {
      const registry = new UsageSourceRegistry();
      registry.register(
        createAntigravityUsageSource(
          () => manager.getAgentManagerProviderState().clients.antigravity,
        ),
      );
      const entries = await registry.listReports();
      expect(entries).toMatchObject([
        { id: "antigravity:default", sourceId: "antigravity", report },
      ]);
      expect(fetchUsage).toHaveBeenCalledOnce();
    } finally {
      await manager.shutdown();
    }
  });

  it("does not discover usage for a disabled Antigravity provider", async () => {
    const fetchUsage = vi.spyOn(AntigravityClient.prototype, "fetchUsage");
    const manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      providerOverrides: { antigravity: { enabled: false } },
    });
    try {
      const source = createAntigravityUsageSource(
        () => manager.getAgentManagerProviderState().clients.antigravity,
      );
      expect(await source.discover({ kind: "global" })).toEqual([]);
      expect(fetchUsage).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
    }
  });

  it("maps RetrieveUserQuotaSummary groups and GetUserStatus plan into UsageReport windows", async () => {
    const rpc = {
      call: vi.fn(
        async ({
          method,
          schema,
        }: {
          method: string;
          schema: { parse: (v: unknown) => unknown };
        }) => {
          if (method === "GetUserStatus") {
            return schema.parse({
              userStatus: {
                email: "alice@example.com",
                planStatus: {
                  planInfo: { planName: "Pro", teamsTier: "TEAMS_TIER_PRO" },
                },
              },
            });
          }
          if (method === "RetrieveUserQuotaSummary") {
            return schema.parse({
              response: {
                groups: [
                  {
                    displayName: "Gemini Models",
                    buckets: [
                      {
                        bucketId: "gemini-weekly",
                        window: "weekly",
                        remainingFraction: 0.85,
                        resetTime: "2026-12-08T06:32:32Z",
                      },
                      {
                        bucketId: "gemini-5h",
                        window: "5h",
                        remainingFraction: 0.4,
                        resetTime: "2026-12-01T11:32:32Z",
                      },
                    ],
                  },
                  {
                    displayName: "Claude and GPT models",
                    buckets: [
                      {
                        bucketId: "3p-5h",
                        window: "5h",
                        remainingFraction: 1,
                      },
                      {
                        bucketId: "3p-weekly",
                        window: "weekly",
                        remainingFraction: 0.25,
                        resetTime: "2026-12-08T06:32:32Z",
                      },
                    ],
                  },
                ],
              },
            });
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      ),
    };

    const report = await readAntigravityUsage(rpc as never);
    expect(report.status).toBe("available");
    if (report.status !== "available") return;
    expect(report.planLabel).toBe("Pro");
    expect(report.details).toEqual([
      { id: "account", label: "Account", value: "alice@example.com" },
    ]);
    expect(
      report.windows.map((w) => [
        w.id,
        w.label,
        w.shortLabel,
        Math.round(w.usedPct ?? -1),
        w.summary ?? false,
        w.durationSeconds,
      ]),
    ).toEqual([
      ["gemini-5h", "Gemini Models · 5-hour", "Gemini 5h", 60, true, 18000],
      ["gemini-weekly", "Gemini Models · Weekly", "Gemini wk", 15, true, 604800],
      ["3p-5h", "Claude and GPT models · 5-hour", "Claude/GPT 5h", 0, false, 18000],
      ["3p-weekly", "Claude and GPT models · Weekly", "Claude/GPT wk", 75, false, 604800],
    ]);
    expect(report.windows[3]?.tone).toBe("warning");
  });

  it("falls back to cascadeModelConfigData model quotaInfo when summary is unavailable", async () => {
    const rpc = {
      call: vi.fn(
        async ({
          method,
          schema,
        }: {
          method: string;
          schema: { parse: (v: unknown) => unknown };
        }) => {
          if (method === "RetrieveUserQuotaSummary") {
            throw new AntigravityRpcError(method, 404, "unimplemented", "not implemented");
          }
          if (method === "GetUserStatus") {
            return schema.parse({
              userStatus: {
                planStatus: { planInfo: { teamsTier: "TEAMS_TIER_PRO_ULTIMATE" } },
                cascadeModelConfigData: {
                  clientModelConfigs: [
                    {
                      modelId: "gemini-4-neon-high",
                      label: "Gemini 4 Neon (High)",
                      quotaInfo: { remainingFraction: 0.5, resetTime: "2026-12-01T12:00:00Z" },
                    },
                    {
                      modelId: "gemini-4-neon-medium",
                      label: "Gemini 4 Neon (Medium)",
                      quotaInfo: { remainingFraction: 0.5, resetTime: "2026-12-01T12:00:00Z" },
                    },
                  ],
                },
              },
            });
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      ),
    };

    const report = await readAntigravityUsage(rpc as never);
    expect(report.status).toBe("available");
    if (report.status !== "available") return;
    expect(report.planLabel).toBe("Pro Ultimate");
    expect(report.windows).toHaveLength(1);
    expect(report.windows[0]?.usedPct).toBeCloseTo(50);
    expect(report.windows[0]?.resetsAt).toBe("2026-12-01T12:00:00Z");
  });

  it("returns unavailable rejected when the Hub reports unauthenticated", async () => {
    const rpc = {
      call: vi.fn(async ({ method }: { method: string }) => {
        throw new AntigravityRpcError(method, 401, "unauthenticated", "sign in required");
      }),
    };

    const report = await readAntigravityUsage(rpc as never);
    expect(report).toEqual({
      status: "unavailable",
      problem: {
        kind: "rejected",
        status: 401,
        refreshedBy: "AGY_ENABLE_HUB=1 agy --hub --hub-port=51524 --app_data_dir=antigravity-cli",
      },
    });
  });

  it("returns unavailable rejected when agy 1.6+ GetUserStatus embeds a not-logged-in error or GetAuthStatus omits hasValidAuth", async () => {
    const rpcWithEmbeddedError = {
      call: vi.fn(
        async ({
          method,
          schema,
        }: {
          method: string;
          schema: { parse: (v: unknown) => unknown };
        }) => {
          if (method === "GetUserStatus") {
            return schema.parse({
              userStatus: {
                cascadeModelConfigData: {
                  errorMessage: "error getting token source: You are not logged into Antigravity.",
                },
              },
            });
          }
          if (method === "RetrieveUserQuotaSummary") {
            return schema.parse({});
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      ),
    };

    expect(await readAntigravityUsage(rpcWithEmbeddedError as never)).toMatchObject({
      status: "unavailable",
      problem: { kind: "rejected", status: 401 },
    });

    const rpcWithEmptyAuthResult = {
      call: vi.fn(
        async ({
          method,
          schema,
        }: {
          method: string;
          schema: { parse: (v: unknown) => unknown };
        }) => {
          if (method === "GetUserStatus") return schema.parse({ userStatus: {} });
          if (method === "RetrieveUserQuotaSummary") return schema.parse({});
          if (method === "GetAuthStatus") return schema.parse({ authResult: {} });
          throw new Error(`Unexpected method: ${method}`);
        },
      ),
    };

    expect(await readAntigravityUsage(rpcWithEmptyAuthResult as never)).toMatchObject({
      status: "unavailable",
      problem: { kind: "rejected", status: 401 },
    });
  });

  it("prefers userTier.name over legacy planStatus.planInfo when present", async () => {
    const rpc = {
      call: vi.fn(
        async ({
          method,
          schema,
        }: {
          method: string;
          schema: { parse: (v: unknown) => unknown };
        }) => {
          if (method === "GetUserStatus") {
            return schema.parse({
              userStatus: {
                email: "ultra@example.com",
                userTier: { id: "g1-ultra-tier", name: "Google AI Ultra" },
                planStatus: { planInfo: { planName: "Pro", teamsTier: "TEAMS_TIER_PRO" } },
              },
            });
          }
          if (method === "RetrieveUserQuotaSummary") {
            return schema.parse({
              response: {
                groups: [
                  {
                    displayName: "Gemini Models",
                    buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9 }],
                  },
                ],
              },
            });
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      ),
    };

    const report = await readAntigravityUsage(rpc as never);
    expect(report.status).toBe("available");
    if (report.status !== "available") return;
    expect(report.planLabel).toBe("Google AI Ultra");
  });

  it("discovers only when Antigravity is available and matches session provider scope", async () => {
    const client = {
      isAvailable: vi.fn(async () => true),
      fetchUsage: vi.fn(async () => ({ status: "available" as const, windows: [] })),
    };
    const source = createAntigravityUsageSource(() => client);

    expect(await source.discover({ kind: "global" })).toEqual([
      {
        key: "default",
        harness: "Antigravity",
        provider: "antigravity",
        input: { transport: "hub" },
      },
    ]);
    expect(await source.discover({ kind: "session", provider: "claude", env: {} })).toEqual([]);
    expect(
      await source.discover({ kind: "session", provider: "antigravity", env: {} }),
    ).toHaveLength(1);

    client.isAvailable.mockResolvedValueOnce(false);
    expect(await source.discover({ kind: "global" })).toEqual([]);
  });
});
