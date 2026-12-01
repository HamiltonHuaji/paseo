import path from "node:path";
import type { AgentSkillSelection, AgentSkillsRemoteSource } from "@getpaseo/protocol/messages";

import type { DaemonConfigStore } from "../daemon-config-store.js";
import {
  createSkillsController,
  type SkillsController,
  type SkillsSaveResult,
  type SkillsSnapshot,
} from "./internal/controller.js";
import type { SkillTargets } from "./internal/operations.js";
import { resolveSkillTargets } from "./internal/paths.js";
import { fetchRemoteSkillsToCache, readCachedSkillsSource } from "./internal/remote-skills.js";
import { createSkillSelectionStore } from "./internal/selection-store.js";

export interface OrchestrationSkills {
  getStatus(): Promise<SkillsSnapshot>;
  reconcile(): Promise<SkillsSnapshot>;
  refreshRemote(): Promise<SkillsSnapshot>;
  uninstall(): Promise<SkillsSnapshot>;
  saveSelection(
    selection: AgentSkillSelection,
    confirmedRemovals?: readonly string[],
  ): Promise<SkillsSaveResult>;
  importLegacySelectionIfUnset(selection: AgentSkillSelection): Promise<{
    imported: boolean;
    selection: AgentSkillSelection;
  }>;
  autoUpdate(): Promise<SkillsSnapshot>;
}

export interface OrchestrationSkillsOptions {
  paseoHome?: string;
  daemonVersion?: string;
  fetchRemoteSource?: () => Promise<AgentSkillsRemoteSource>;
}

export function createOrchestrationSkills(
  configStore: DaemonConfigStore,
  resolveTargets: () => SkillTargets = resolveSkillTargets,
  options: OrchestrationSkillsOptions = {},
): OrchestrationSkills {
  const cacheDir = options.paseoHome ? path.join(options.paseoHome, "skills-cache") : null;
  const daemonVersion = options.daemonVersion ?? "dev";

  const readRemoteSource = async (): Promise<AgentSkillsRemoteSource | undefined> => {
    if (!cacheDir) return undefined;
    const cached = await readCachedSkillsSource(cacheDir, daemonVersion);
    if (!cached) return undefined;
    return {
      repo: cached.repo,
      branch: cached.branch,
      commitSha: cached.commitSha,
      fetchedAt: cached.fetchedAt,
    };
  };

  const resolveEffectiveTargets = async (): Promise<SkillTargets> => {
    const base = resolveTargets();
    if (!cacheDir) return base;
    const cached = await readCachedSkillsSource(cacheDir, daemonVersion);
    return cached ? { ...base, sourceDir: cached.skillsDir } : base;
  };

  const refreshRemoteSource =
    options.fetchRemoteSource ??
    (cacheDir
      ? async () => {
          const cached = await fetchRemoteSkillsToCache({
            cacheDir,
            daemonVersion,
          });
          return {
            repo: cached.repo,
            branch: cached.branch,
            commitSha: cached.commitSha,
            fetchedAt: cached.fetchedAt,
          };
        }
      : undefined);

  const controller: SkillsController = createSkillsController({
    resolveTargets: resolveEffectiveTargets,
    selectionStore: createSkillSelectionStore(configStore),
    refreshRemoteSource,
    readRemoteSource,
  });
  return {
    getStatus: () => controller.status(),
    reconcile: () => controller.update(),
    refreshRemote: () => controller.refreshRemote(),
    uninstall: () => controller.uninstall(),
    saveSelection: (selection, confirmedRemovals = []) =>
      controller.save({ ...selection, confirmedRemovals }),
    importLegacySelectionIfUnset: (selection) => controller.importLegacySelectionIfUnset(selection),
    autoUpdate: () => controller.autoUpdate(),
  };
}

export type { SkillsSaveResult, SkillsSnapshot } from "./internal/controller.js";
