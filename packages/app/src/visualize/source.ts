import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";

type Files = Pick<DaemonClient, "readFile" | "listDirectory">;
const MAX_SOURCE = 1_000_000;
const PLUGINS = ".codex/plugins/cache/openai-curated-remote/visualize";

export async function loadFragment(client: Files, path: string, workspaceRoot?: string) {
  const target = resolveFilePreviewReadTarget({ path, workspaceRoot });
  if (!target) throw new Error("Invalid visualization path");
  const file = await client.readFile(target.cwd, target.path, undefined, MAX_SOURCE);
  if (file.kind !== "text" || file.size > MAX_SOURCE || file.bytes.length !== file.size)
    throw new Error("Invalid visualization file");
  const html = new TextDecoder().decode(file.bytes);
  if (!html.trim()) throw new Error("Empty visualization");
  return { html, revision: file.revision ?? [file.size, file.modifiedAt] };
}

export interface Kit {
  css: string;
  template: string;
  calendar: string;
  sources: string;
}

// Read the installed kit through the same authenticated host as the fragment. No local
// filesystem assumption on the phone and no copy of the proprietary plugin in the app.
export async function loadKit(client: Files): Promise<Kit | null> {
  const list = await client.listDirectory("~", PLUGINS);
  const version = list.entries
    .filter((entry) => entry.kind === "directory" && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  if (!version) return null;
  async function asset(name: string) {
    const file = await client.readFile(
      "~",
      PLUGINS + "/" + version + "/skills/visualize/assets/" + name,
      undefined,
      256 * 1024,
    );
    return new TextDecoder().decode(file.bytes);
  }
  const [css, template, calendar, sources] = await Promise.all([
    asset("visualize.css"),
    asset("visualize.html").catch(() => ""),
    asset("calendar.js").catch(() => ""),
    asset("dashboard-sources.js").catch(() => ""),
  ]);
  return { css, template, calendar, sources };
}
