import type pino from "pino";
import { readFileSync } from "node:fs";
import {
  normalizeNotificationPreferences,
  type NotificationPreferences,
  type NotificationPreferencesInput,
} from "@getpaseo/protocol/notification-preferences";

import { ensurePrivateFile, writePrivateFileAtomicSync } from "../private-files.js";

export interface PushTokenSubscription {
  token: string;
  expiresAt: number;
  preferences?: NotificationPreferences;
}

interface StoredSubscriptionEntry {
  expiresAt: number;
  preferences?: NotificationPreferences;
}

function areNotificationPreferencesEqual(
  left: NotificationPreferences | undefined,
  right: NotificationPreferences | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.enabled !== right.enabled) return false;
  if (
    left.events.agentPermission !== right.events.agentPermission ||
    left.events.agentError !== right.events.agentError ||
    left.events.agentFinished !== right.events.agentFinished ||
    left.events.terminalNeedsInput !== right.events.terminalNeedsInput ||
    left.events.terminalFinished !== right.events.terminalFinished
  ) {
    return false;
  }
  if (left.plugins.enabled !== right.plugins.enabled) return false;
  if (left.plugins.muted.length !== right.plugins.muted.length) return false;
  return left.plugins.muted.every((pluginId, index) => pluginId === right.plugins.muted[index]);
}

function parsePersistedSubscription(value: unknown): [string, StoredSubscriptionEntry] | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as {
    token?: unknown;
    expiresAt?: unknown;
    preferences?: unknown;
  };
  if (typeof candidate.token !== "string" || typeof candidate.expiresAt !== "string") {
    return null;
  }
  const token = candidate.token.trim();
  const expiresAt = Date.parse(candidate.expiresAt);
  if (!token || !Number.isFinite(expiresAt)) {
    return null;
  }
  const preferences =
    candidate.preferences && typeof candidate.preferences === "object"
      ? normalizeNotificationPreferences(candidate.preferences)
      : undefined;
  return [
    token,
    {
      expiresAt,
      ...(preferences !== undefined ? { preferences } : {}),
    },
  ];
}

/**
 * Store for Expo push tokens.
 *
 * Tokens are persisted to disk so pushes still work after daemon restarts.
 */
export class PushTokenStore {
  private readonly logger: pino.Logger;
  private subscriptions = new Map<string, StoredSubscriptionEntry>();
  private document: Record<string, unknown> = {};
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly write: typeof writePrivateFileAtomicSync;

  constructor(
    logger: pino.Logger,
    filePath: string,
    now: () => number,
    leaseMs: number,
    write: typeof writePrivateFileAtomicSync = writePrivateFileAtomicSync,
  ) {
    this.logger = logger.child({ component: "token-store" });
    this.filePath = filePath;
    this.now = now;
    this.leaseMs = leaseMs;
    this.write = write;
    this.loadFromDisk();
  }

  renewToken(token: string, preferences?: NotificationPreferencesInput): void {
    const normalized = token.trim();
    if (!normalized) return;
    const now = this.now();
    const current = this.subscriptions.get(normalized);
    const normalizedPreferences =
      preferences !== undefined ? normalizeNotificationPreferences(preferences) : undefined;
    const nextPreferences = normalizedPreferences ?? current?.preferences;
    const preferencesChanged =
      normalizedPreferences !== undefined &&
      !areNotificationPreferencesEqual(current?.preferences, normalizedPreferences);

    if (
      current !== undefined &&
      current.expiresAt - now > this.leaseMs / 2 &&
      !preferencesChanged
    ) {
      return;
    }
    const next = new Map(this.subscriptions);
    next.set(normalized, {
      expiresAt: now + this.leaseMs,
      ...(nextPreferences !== undefined ? { preferences: nextPreferences } : {}),
    });
    this.persist(next);
    this.subscriptions = next;
    this.logger.debug({ total: this.subscriptions.size }, "Renewed token");
  }

  revokeToken(token: string): void {
    const normalized = token.trim();
    if (!normalized) return;
    if (!this.subscriptions.has(normalized)) return;
    const next = new Map(this.subscriptions);
    next.delete(normalized);
    this.persist(next);
    this.subscriptions = next;
    this.logger.debug({ total: this.subscriptions.size }, "Revoked token");
  }

  getActiveSubscriptions(): PushTokenSubscription[] {
    const now = this.now();
    const active = new Map(this.subscriptions);
    for (const [token, entry] of this.subscriptions) {
      if (entry.expiresAt <= now) {
        active.delete(token);
      }
    }
    if (active.size !== this.subscriptions.size) {
      try {
        this.persist(active);
        this.subscriptions = active;
      } catch {
        // Keep the previous state so a later send retries pruning. Expired tokens
        // are still excluded from this delivery.
      }
    }
    return Array.from(active, ([token, entry]) => ({
      token,
      expiresAt: entry.expiresAt,
      ...(entry.preferences !== undefined ? { preferences: entry.preferences } : {}),
    }));
  }

  getActiveTokens(): string[] {
    return this.getActiveSubscriptions().map((entry) => entry.token);
  }

  private loadFromDisk(): void {
    let raw: string;
    try {
      ensurePrivateFile(this.filePath);
      raw = readFileSync(this.filePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      !isTokenObject(parsed) ||
      (parsed.subscriptions !== undefined && !Array.isArray(parsed.subscriptions)) ||
      (parsed.tokens !== undefined && !Array.isArray(parsed.tokens))
    ) {
      throw new Error(`Invalid push token store: ${this.filePath}`);
    }
    this.document = parsed;
    const loaded = new Map<string, StoredSubscriptionEntry>();
    for (const value of Array.isArray(parsed.subscriptions) ? parsed.subscriptions : []) {
      const subscription = parsePersistedSubscription(value);
      if (subscription) loaded.set(subscription[0], subscription[1]);
    }
    this.subscriptions = loaded;

    const legacyTokens = Array.isArray(parsed.tokens)
      ? parsed.tokens.filter((token): token is string => typeof token === "string")
      : [];
    if (legacyTokens.length > 0) {
      const migrated = new Map(loaded);
      const expiresAt = this.now() + this.leaseMs;
      for (const token of legacyTokens) {
        const normalized = token.trim();
        if (normalized) migrated.set(normalized, { ...migrated.get(normalized), expiresAt });
      }
      this.persist(migrated);
      this.subscriptions = migrated;
    }
    this.logger.info({ total: this.subscriptions.size }, "Loaded push tokens");
  }

  private persist(subscriptions: ReadonlyMap<string, StoredSubscriptionEntry>): void {
    try {
      const remaining = new Map(subscriptions);
      const entries: unknown[] = [];
      for (const value of Array.isArray(this.document.subscriptions)
        ? this.document.subscriptions
        : []) {
        const previous = parsePersistedSubscription(value);
        if (!previous || !isTokenObject(value)) {
          entries.push(value);
          continue;
        }
        const entry = subscriptions.get(previous[0]);
        if (entry === undefined) continue;
        entries.push(
          entry.expiresAt === previous[1].expiresAt &&
            areNotificationPreferencesEqual(entry.preferences, previous[1].preferences)
            ? value
            : {
                ...value,
                expiresAt: new Date(entry.expiresAt).toISOString(),
                ...(entry.preferences
                  ? {
                      preferences: {
                        ...(isTokenObject(value.preferences) ? value.preferences : {}),
                        ...entry.preferences,
                      },
                    }
                  : {}),
              },
        );
        remaining.delete(previous[0]);
      }
      for (const [token, entry] of remaining) {
        entries.push({
          token,
          expiresAt: new Date(entry.expiresAt).toISOString(),
          ...(entry.preferences ? { preferences: entry.preferences } : {}),
        });
      }
      const document: Record<string, unknown> = { ...this.document, subscriptions: entries };
      if (Array.isArray(document.tokens)) {
        // Migrate understood legacy strings once; keep unrecognized entries in
        // the same file so a newer daemon can still read them.
        const opaqueTokens = document.tokens.filter((token) => typeof token !== "string");
        if (opaqueTokens.length > 0) document.tokens = opaqueTokens;
        else delete document.tokens;
      }
      const payload = JSON.stringify(document, null, 2) + "\n";
      this.write(this.filePath, payload);
      this.document = document;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to persist push tokens");
      throw err;
    }
  }
}

function isTokenObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
