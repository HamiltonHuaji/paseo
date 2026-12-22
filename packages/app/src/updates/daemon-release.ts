import { z } from "zod";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  DaemonUpdatePackageSchema,
  type DaemonUpdatePackage,
} from "@getpaseo/protocol/daemon-updates";
import { compareForkVersions, FORK_RELEASE_API_URL } from "./fork-release";

const releaseSchema = z.object({
  tag_name: z.string().regex(/^v\d+\.\d+\.\d+$/),
  assets: z.array(z.object({ name: z.string(), size: z.number(), digest: z.string().nullish() })),
});

export async function fetchDaemonRelease(
  fetcher: typeof fetch = fetch,
): Promise<DaemonUpdatePackage | null> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 30_000);
  try {
    const response = await fetcher(FORK_RELEASE_API_URL, {
      headers: { Accept: "application/vnd.github+json" },
      signal: timeout.signal,
    });
    if (!response.ok) throw new Error(`GitHub release lookup failed (${response.status})`);
    const release = releaseSchema.safeParse(await response.json());
    if (!release.success) throw new Error("GitHub returned an invalid fork release");
    const asset = release.data.assets.find((entry) => entry.name === "paseo-fork.tgz");
    // The public release can precede its independently built daemon package.
    if (!asset?.digest?.startsWith("sha256:")) return null;
    const metadata = DaemonUpdatePackageSchema.safeParse({
      version: release.data.tag_name.slice(1),
      size: asset.size,
      sha256: asset.digest.slice(7),
    });
    return metadata.success ? metadata.data : null;
  } finally {
    clearTimeout(timer);
  }
}

interface DownloadCheck {
  version: string;
  latest: DaemonUpdatePackage | null;
  client: Pick<DaemonClient, "getDaemonUpdateState" | "downloadDaemonUpdate">;
  enabled: () => boolean;
}

export async function prepareDaemonUpdate({ version, latest, client, enabled }: DownloadCheck) {
  if (!latest || !enabled()) return;
  const newer = (compareForkVersions(latest.version, version) ?? 0) > 0;
  if (!newer) return;
  const { job, downloadedPackage } = await client.getDaemonUpdateState();
  if (!enabled() || job?.status === "running" || job?.status === "cancelling") return;
  if (downloadedPackage?.sha256 === latest.sha256) return;
  if (job?.downloadOnly && job.status === "cancelled" && job.package?.sha256 === latest.sha256)
    return;
  await client.downloadDaemonUpdate(latest);
}
