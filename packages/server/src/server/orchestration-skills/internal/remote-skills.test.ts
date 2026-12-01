import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSkillsController } from "./controller.js";
import type { SkillSelection, SkillTargets } from "./operations.js";
import { fetchRemoteSkillsToCache, readCachedSkillsSource } from "./remote-skills.js";

const COMMIT_SHA = "a".repeat(40);

function makeMemorySelectionStore(initial: SkillSelection = { mode: "all" }) {
  let value = initial;
  let set = true;
  return {
    async get() {
      return value;
    },
    async set(next: unknown) {
      value = next as SkillSelection;
      set = true;
      return value;
    },
    async isSet() {
      return set;
    },
  };
}

describe("remote skills refresh", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "paseo-remote-skills-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("fetches skills/ from GitHub overlay, caches them, and invalidates on daemon version change", async () => {
    const cacheDir = path.join(root, "skills-cache");
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/branches/overlay")) {
        return new Response(JSON.stringify({ commit: { sha: COMMIT_SHA } }), { status: 200 });
      }
      if (url.includes(`/git/trees/${encodeURIComponent(`${COMMIT_SHA}:skills`)}?recursive=1`)) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: "paseo-works", type: "tree" },
              { path: "paseo-works/SKILL.md", type: "blob" },
              { path: "paseo-works/references/graph-and-records.md", type: "blob" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/${COMMIT_SHA}/skills/paseo-works/SKILL.md`)) {
        return new Response("# Fresh SKILL\n", { status: 200 });
      }
      if (url.endsWith(`/${COMMIT_SHA}/skills/paseo-works/references/graph-and-records.md`)) {
        return new Response("# Graph guide\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const fetched = await fetchRemoteSkillsToCache({
      cacheDir,
      daemonVersion: "0.18.1003",
      fetchApi: fetchMock,
      now: () => new Date("2026-12-01T10:00:00.000Z"),
    });

    expect(fetched.commitSha).toBe(COMMIT_SHA);
    expect(fetched.branch).toBe("overlay");
    expect(await readFile(path.join(fetched.skillsDir, "paseo-works", "SKILL.md"), "utf8")).toBe(
      "# Fresh SKILL\n",
    );
    expect(
      await readFile(
        path.join(fetched.skillsDir, "paseo-works", "references", "graph-and-records.md"),
        "utf8",
      ),
    ).toBe("# Graph guide\n");

    expect((await readCachedSkillsSource(cacheDir, "0.18.1003"))?.commitSha).toBe(COMMIT_SHA);
    expect(await readCachedSkillsSource(cacheDir, "0.18.1004")).toBeNull();
  });

  it("overwrites installed skills on explicit refreshRemote while preserving symlinked skill roots", async () => {
    const bundledDir = path.join(root, "bundled");
    const cacheDir = path.join(root, "skills-cache");
    const agentsDir = path.join(root, "home", ".agents", "skills");
    const claudeDir = path.join(root, "home", ".claude", "skills");
    const geminiDir = path.join(root, "home", ".gemini", "config", "skills");
    const codexDir = path.join(root, "home", ".codex", "skills");
    const externalRepoSkill = path.join(root, "external-repo", "paseo-works");

    await mkdir(path.join(bundledDir, "paseo-works"), { recursive: true });
    await writeFile(path.join(bundledDir, "paseo-works", "SKILL.md"), "old-bundled");
    await writeFile(path.join(bundledDir, "paseo-works", "SKILL.zh-CN.md"), "old-zh");

    await mkdir(externalRepoSkill, { recursive: true });
    await writeFile(path.join(externalRepoSkill, "SKILL.md"), "external-symlink-content");

    const targets = async (): Promise<SkillTargets> => ({
      sourceDir: (await readCachedSkillsSource(cacheDir, "0.18.1003"))?.skillsDir ?? bundledDir,
      installDirs: [agentsDir, claudeDir, geminiDir],
      codexDir,
    });

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/branches/overlay")) {
        return new Response(JSON.stringify({ commit: { sha: COMMIT_SHA } }), { status: 200 });
      }
      if (url.includes("/git/trees/")) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: "paseo-works/SKILL.md", type: "blob" },
              { path: "paseo-works/references/graph-and-records.md", type: "blob" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/paseo-works/SKILL.md")) {
        return new Response("fresh-from-overlay", { status: 200 });
      }
      if (url.endsWith("/paseo-works/references/graph-and-records.md")) {
        return new Response("graph-reference", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const controller = createSkillsController({
      resolveTargets: targets,
      selectionStore: makeMemorySelectionStore({ mode: "all" }),
      readRemoteSource: async () => {
        const cached = await readCachedSkillsSource(cacheDir, "0.18.1003");
        return cached
          ? {
              repo: cached.repo,
              branch: cached.branch,
              commitSha: cached.commitSha,
              fetchedAt: cached.fetchedAt,
            }
          : undefined;
      },
      refreshRemoteSource: async () => {
        const cached = await fetchRemoteSkillsToCache({
          cacheDir,
          daemonVersion: "0.18.1003",
          fetchApi: fetchMock,
        });
        return {
          repo: cached.repo,
          branch: cached.branch,
          commitSha: cached.commitSha,
          fetchedAt: cached.fetchedAt,
        };
      },
    });

    // Initial install from bundled dir
    await controller.install();
    // Simulate local edit in ~/.agents/skills/paseo-works and a symlink in ~/.claude/skills/paseo-works
    await writeFile(path.join(agentsDir, "paseo-works", "SKILL.md"), "agent-modified-locally");
    await rm(path.join(claudeDir, "paseo-works"), { recursive: true, force: true });
    await symlink(externalRepoSkill, path.join(claudeDir, "paseo-works"));

    // Regular update() keeps SKILL-01 protection and does NOT overwrite
    await controller.update();
    expect(await readFile(path.join(agentsDir, "paseo-works", "SKILL.md"), "utf8")).toBe(
      "agent-modified-locally",
    );

    // Explicit refreshRemote() overwrites regular dirs, prunes deleted upstream files, and skips symlinks
    const refreshed = await controller.refreshRemote();
    expect(refreshed.remoteSource?.commitSha).toBe(COMMIT_SHA);
    expect(await readFile(path.join(agentsDir, "paseo-works", "SKILL.md"), "utf8")).toBe(
      "fresh-from-overlay",
    );
    expect(
      await readFile(
        path.join(agentsDir, "paseo-works", "references", "graph-and-records.md"),
        "utf8",
      ),
    ).toBe("graph-reference");
    await expect(readFile(path.join(agentsDir, "paseo-works", "SKILL.zh-CN.md"))).rejects.toThrow();
    expect(await readFile(path.join(externalRepoSkill, "SKILL.md"), "utf8")).toBe(
      "external-symlink-content",
    );
  });
});
