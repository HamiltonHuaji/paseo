import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { providerFetch } from "@getpaseo/plugin/server/provider-network";
import type { AgentSkillsRemoteSource } from "@getpaseo/protocol/messages";
import { z } from "zod";

export const FORK_REMOTE_SKILLS_REPO = "HamiltonHuaji/paseo";
export const FORK_REMOTE_SKILLS_BRANCH = "overlay";
export const FORK_REMOTE_SKILLS_PATH = "skills";

const SOURCE_METADATA_FILENAME = "source.json";
const SKILLS_SUBDIR = "skills";
const MANAGED_FILES_MANIFEST = ".paseo-managed-files.json";
const MAX_DOWNLOAD_CONCURRENCY = 8;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const API_TIMEOUT_MS = 15_000;
const FILE_TIMEOUT_MS = 20_000;

const BranchResponseSchema = z.object({
  commit: z.object({
    sha: z.string().regex(/^[0-9a-f]{40}$/i, "Expected a 40-character Git commit SHA"),
  }),
});

const TreeResponseSchema = z.object({
  truncated: z.boolean().optional(),
  tree: z.array(
    z.object({
      path: z.string(),
      type: z.string(),
    }),
  ),
});

const CachedSourceMetadataSchema = z.object({
  version: z.literal(1),
  repo: z.string().min(1),
  branch: z.string().min(1),
  commitSha: z.string().regex(/^[0-9a-f]{40}$/i),
  fetchedAt: z.string().min(1),
  daemonVersion: z.string().min(1),
});

export interface CachedSkillsSource extends AgentSkillsRemoteSource {
  skillsDir: string;
}

export interface FetchRemoteSkillsOptions {
  cacheDir: string;
  daemonVersion: string;
  repo?: string;
  branch?: string;
  skillsPath?: string;
  fetchApi?: typeof fetch;
  now?: () => Date;
}

async function pathExists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  );
}

function validateRemoteSkillFilePath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\")) return false;
  const segments = relPath.split("/");
  if (segments.length < 2) return false;
  const skillName = segments[0]!;
  if (!skillName || skillName.startsWith(".")) return false;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return false;
  }
  const withinSkill = segments.slice(1).join("/");
  if (withinSkill === MANAGED_FILES_MANIFEST) return false;
  return true;
}

function encodeUrlPath(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = items[nextIndex++]!;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export async function readCachedSkillsSource(
  cacheDir: string,
  daemonVersion: string,
): Promise<CachedSkillsSource | null> {
  const metadataPath = path.join(cacheDir, SOURCE_METADATA_FILENAME);
  const skillsDir = path.join(cacheDir, SKILLS_SUBDIR);
  const [raw, skillsStat] = await Promise.all([
    readFile(metadataPath, "utf8").catch(() => null),
    stat(skillsDir).catch(() => null),
  ]);
  if (raw === null || !skillsStat?.isDirectory()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = CachedSourceMetadataSchema.safeParse(parsed);
  if (!result.success || result.data.daemonVersion !== daemonVersion) return null;
  return {
    repo: result.data.repo,
    branch: result.data.branch,
    commitSha: result.data.commitSha,
    fetchedAt: result.data.fetchedAt,
    skillsDir,
  };
}

export async function fetchRemoteSkillsToCache(
  options: FetchRemoteSkillsOptions,
): Promise<CachedSkillsSource> {
  const repo = options.repo ?? FORK_REMOTE_SKILLS_REPO;
  const branch = options.branch ?? FORK_REMOTE_SKILLS_BRANCH;
  const skillsPath = options.skillsPath ?? FORK_REMOTE_SKILLS_PATH;
  const fetchApi = options.fetchApi ?? providerFetch;
  const fetchedAt = (options.now ?? (() => new Date()))().toISOString();

  const apiHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "paseo-daemon",
  };

  const branchUrl = `https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}`;
  const branchRes = await fetchApi(branchUrl, {
    headers: apiHeaders,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!branchRes.ok) {
    throw new Error(`Failed to resolve ${repo}@${branch} (HTTP ${branchRes.status})`);
  }
  const commitSha = BranchResponseSchema.parse(await branchRes.json()).commit.sha;

  const treeRef = encodeURIComponent(`${commitSha}:${skillsPath}`);
  const treeUrl = `https://api.github.com/repos/${repo}/git/trees/${treeRef}?recursive=1`;
  const treeRes = await fetchApi(treeUrl, {
    headers: apiHeaders,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!treeRes.ok) {
    throw new Error(
      `Failed to read ${skillsPath}/ tree at ${commitSha.slice(0, 7)} (HTTP ${treeRes.status})`,
    );
  }
  const tree = TreeResponseSchema.parse(await treeRes.json());
  if (tree.truncated) {
    throw new Error(`GitHub returned a truncated ${skillsPath}/ tree for ${repo}@${branch}`);
  }

  const blobPaths = tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path);
  for (const relPath of blobPaths) {
    if (!validateRemoteSkillFilePath(relPath)) {
      throw new Error(`Invalid skill file path from remote repository: ${relPath}`);
    }
  }
  const hasSkillEntry = blobPaths.some(
    (relPath) => relPath.split("/").slice(1).join("/") === "SKILL.md",
  );
  if (!hasSkillEntry) {
    throw new Error(`Remote ${repo}@${branch}/${skillsPath} contains no SKILL.md files`);
  }

  const parentDir = path.dirname(options.cacheDir);
  await mkdir(parentDir, { recursive: true });
  const stagingDir = path.join(parentDir, `.skills-cache-staging-${randomUUID()}`);
  const stagedSkillsDir = path.join(stagingDir, SKILLS_SUBDIR);
  await mkdir(stagedSkillsDir, { recursive: true });

  let totalBytes = 0;
  try {
    await runWithConcurrency(blobPaths, MAX_DOWNLOAD_CONCURRENCY, async (relPath) => {
      const rawUrl = `https://raw.githubusercontent.com/${repo}/${commitSha}/${encodeUrlPath(skillsPath)}/${encodeUrlPath(relPath)}`;
      const res = await fetchApi(rawUrl, {
        headers: { "User-Agent": "paseo-daemon" },
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Failed to download ${relPath} (HTTP ${res.status})`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      totalBytes += bytes.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new Error(`Remote skills archive exceeds ${MAX_TOTAL_BYTES} byte safety limit`);
      }
      const destPath = path.join(stagedSkillsDir, ...relPath.split("/"));
      await mkdir(path.dirname(destPath), { recursive: true });
      await writeFile(destPath, bytes);
    });

    await writeFile(
      path.join(stagingDir, SOURCE_METADATA_FILENAME),
      `${JSON.stringify(
        {
          version: 1,
          repo,
          branch,
          commitSha,
          fetchedAt,
          daemonVersion: options.daemonVersion,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const backupDir = path.join(parentDir, `.skills-cache-old-${randomUUID()}`);
    let movedExisting = false;
    if (await pathExists(options.cacheDir)) {
      await rename(options.cacheDir, backupDir);
      movedExisting = true;
    }
    try {
      await rename(stagingDir, options.cacheDir);
    } catch (error) {
      if (movedExisting) {
        await rename(backupDir, options.cacheDir).catch(() => undefined);
      }
      throw error;
    }
    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return {
    repo,
    branch,
    commitSha,
    fetchedAt,
    skillsDir: path.join(options.cacheDir, SKILLS_SUBDIR),
  };
}
