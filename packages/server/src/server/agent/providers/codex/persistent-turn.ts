import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PersistentTurn } from "@getpaseo/protocol/messages";

const catalog = z.object({
  models: z.array(z.object({ slug: z.string(), model_messages: z.unknown() })),
});
const messages = z.object({
  persistent_turn_budget: z.object({
    budget_seconds: z.number().int().positive(),
    refresh_interval_seconds: z.number().int().nonnegative().nullish(),
  }),
});

// model/list exposes the effort but omits the budget. The catalog belongs to the
// executing session's CODEX_HOME, including when a provider profile overrides it.
async function readBudget(home: string, model: string | undefined) {
  if (!model) return;
  try {
    const data = catalog.parse(JSON.parse(await readFile(join(home, "models_cache.json"), "utf8")));
    const entry = data.models.find((item) => item.slug === model);
    return messages.parse(entry?.model_messages).persistent_turn_budget;
  } catch {
    // Missing or unfamiliar catalogs still support the live sleep lifecycle.
    return undefined;
  }
}

export class CodexPersistentTurn {
  private sleepId?: string;
  private budget?: PersistentTurn["budget"];
  private nativeId?: string;

  constructor(
    private readonly home: string,
    private readonly model: string | undefined,
    private readonly publish: (state: PersistentTurn) => void,
  ) {}

  async start(turnId: string, startedAtMs: number) {
    if (this.nativeId) return;
    this.nativeId = turnId;
    const limit = await readBudget(this.home, this.model);
    if (limit) {
      const durationMs = limit.budget_seconds * 1000;
      this.budget = {
        durationMs,
        estimatedDeadlineAtMs: startedAtMs + durationMs,
        ...(limit.refresh_interval_seconds
          ? { refreshIntervalMs: limit.refresh_interval_seconds * 1000 }
          : {}),
      };
    }
    this.publish({ budget: this.budget });
  }

  // Codex renews on the first model request after the interval. Usage reports are
  // evidence of model activity, not an exact server deadline. Never renew on a timer.
  observeUsage(turnId: string | null, now: number) {
    const budget = this.budget;
    if (turnId !== this.nativeId || this.sleepId || !budget?.refreshIntervalMs) return;
    const lastStart = budget.estimatedDeadlineAtMs - budget.durationMs;
    if (now < lastStart + budget.refreshIntervalMs) return;
    this.budget = { ...budget, estimatedDeadlineAtMs: now + budget.durationMs };
    this.publish({ budget: this.budget });
  }

  observeSleep(event: {
    kind: "item_started" | "item_completed";
    turnId: string | null;
    startedAtMs?: number;
    item: { id?: string; durationMs?: unknown };
  }) {
    const { id, durationMs } = event.item;
    if (!id || event.turnId !== this.nativeId) return;
    if (event.kind === "item_completed") {
      if (id !== this.sleepId) return;
      this.sleepId = undefined;
      this.publish({ budget: this.budget });
      return;
    }
    if (
      this.sleepId === id ||
      typeof durationMs !== "number" ||
      !Number.isSafeInteger(durationMs) ||
      durationMs <= 0
    )
      return;
    this.sleepId = id;
    this.publish({
      budget: this.budget,
      restingUntilMs: (event.startedAtMs ?? Date.now()) + durationMs,
    });
  }
}
