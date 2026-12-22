import { compareForkVersions, FORK_RELEASE_API_URL } from "./fork-release";
const FORK_RELEASE_DOWNLOAD_PATH = "/HamiltonHuaji/paseo/releases/download/";

export interface ForkAndroidRelease {
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  apkUrl: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseTrustedUrl(
  value: unknown,
  expectedHost: string,
  expectedPathPrefix: string,
): string | null {
  const text = toNonEmptyString(value);
  if (!text) return null;

  try {
    const url = new URL(text);
    if (
      url.protocol !== "https:" ||
      url.hostname !== expectedHost ||
      !url.pathname.startsWith(expectedPathPrefix)
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export async function checkForkAndroidRelease(
  currentVersion: string,
  fetcher: typeof fetch = fetch,
): Promise<ForkAndroidRelease> {
  const response = await fetcher(FORK_RELEASE_API_URL, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) {
    throw new Error(`GitHub returned ${response.status} while checking fork releases.`);
  }

  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error("GitHub returned an invalid fork release.");

  const tag = toNonEmptyString(value.tag_name);
  const latestVersion = tag?.replace(/^v/i, "") ?? null;
  const comparison = latestVersion ? compareForkVersions(latestVersion, currentVersion) : null;
  const releaseUrl = parseTrustedUrl(
    value.html_url,
    "github.com",
    "/HamiltonHuaji/paseo/releases/tag/",
  );
  if (!latestVersion || comparison === null || !releaseUrl) {
    throw new Error("GitHub returned an invalid fork release.");
  }

  const expectedAssetName = `Paseo-Fork-${latestVersion}-android.apk`;
  const asset = Array.isArray(value.assets)
    ? value.assets.find((candidate) => isRecord(candidate) && candidate.name === expectedAssetName)
    : null;
  const apkUrl = isRecord(asset)
    ? parseTrustedUrl(asset.browser_download_url, "github.com", FORK_RELEASE_DOWNLOAD_PATH)
    : null;

  return {
    latestVersion,
    hasUpdate: comparison > 0,
    releaseUrl,
    apkUrl,
  };
}
