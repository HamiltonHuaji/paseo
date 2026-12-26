import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { AntigravityRpcError, type AntigravityRpc } from "./native-rpc.js";

const CLI_TOKEN_FILENAMES = ["antigravity-oauth-token-unified", "antigravity-oauth-token"] as const;

const HUB_TOKEN_FILENAMES = [
  "jetski-standalone-oauth-token",
  "jetski-standalone-oauth-token-unified",
] as const;

type HubTokenFilename = (typeof HUB_TOKEN_FILENAMES)[number];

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

const StoredOAuthTokenSchema = z
  .object({
    token: z
      .object({
        access_token: z.string().optional(),
        refresh_token: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export function resolveAntigravityHomeDir(runtimeSettings?: ProviderRuntimeSettings): string {
  const configuredEnv = runtimeSettings?.env;
  const candidate =
    configuredEnv?.HOME ||
    configuredEnv?.USERPROFILE ||
    process.env.HOME ||
    process.env.USERPROFILE;
  return candidate && candidate.trim().length > 0 ? candidate : homedir();
}

function hasUsableOAuthToken(raw: string): boolean {
  try {
    const parsed = StoredOAuthTokenSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return false;
    const { access_token: accessToken, refresh_token: refreshToken } = parsed.data.token;
    return Boolean(refreshToken?.trim() || accessToken?.trim());
  } catch {
    return false;
  }
}

async function readUsableCliTokens(homeDir: string): Promise<string[]> {
  const cliDir = path.join(homeDir, ".gemini", "antigravity-cli");
  const candidates: Array<{ raw: string; mtimeMs: number; priority: number }> = [];

  for (const [priority, filename] of CLI_TOKEN_FILENAMES.entries()) {
    const tokenPath = path.join(cliDir, filename);
    const raw = await readFile(tokenPath, "utf8").catch(() => null);
    if (raw === null || !hasUsableOAuthToken(raw)) continue;
    const info = await stat(tokenPath).catch(() => null);
    candidates.push({
      raw,
      mtimeMs: info?.mtimeMs ?? 0,
      priority,
    });
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.priority - b.priority);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.raw)) continue;
    seen.add(candidate.raw);
    unique.push(candidate.raw);
  }
  return unique;
}

async function writeHubTokenIfChanged(
  homeDir: string,
  filename: HubTokenFilename,
  raw: string,
): Promise<boolean> {
  const geminiDir = path.join(homeDir, ".gemini");
  const hubTokenPath = path.join(geminiDir, filename);

  const existingHubRaw = await readFile(hubTokenPath, "utf8").catch(() => null);
  if (existingHubRaw === raw) return false;

  await mkdir(geminiDir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(geminiDir, `.${filename}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, raw, { encoding: "utf8", mode: 0o600 });
    await rename(tempPath, hubTokenPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}

/**
 * Copies the newest usable CLI OAuth token (`antigravity-oauth-token-unified` in agy 1.6+,
 * or legacy `antigravity-oauth-token` in agy 1.5.x) to the standalone Hub token file
 * (`~/.gemini/jetski-standalone-oauth-token` by default) when it differs from the target file.
 *
 * Returns true if the target token file was written.
 */
export async function bridgeCliTokenToHub(
  homeDir: string,
  targetFilename: HubTokenFilename = "jetski-standalone-oauth-token",
): Promise<boolean> {
  const tokens = await readUsableCliTokens(homeDir);
  const newest = tokens[0];
  if (!newest) return false;
  return await writeHubTokenIfChanged(homeDir, targetFilename, newest);
}

export async function isHubAuthenticated(
  rpc: Pick<AntigravityRpc, "call">,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await rpc
    .call({
      method: "GetAuthStatus",
      body: {},
      schema: AuthStatusResponseSchema,
      signal,
      timeoutMs: 5_000,
    })
    .catch(() => null);
  return result?.authResult?.hasValidAuth === true;
}

/**
 * Checks whether the running Hub already has valid auth (e.g. from its own token
 * file or OS keyring). Only when the Hub is unauthenticated does it bridge the
 * CLI token file so the running Hub reloads auth live without clobbering any
 * existing Hub sign-in.
 */
export async function ensureHubAuthenticatedFromCli(
  rpc: Pick<AntigravityRpc, "call">,
  homeDir: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (await isHubAuthenticated(rpc, signal)) return false;
  const tokens = await readUsableCliTokens(homeDir).catch(() => []);
  if (tokens.length === 0) return false;

  for (const raw of tokens) {
    for (const targetFilename of HUB_TOKEN_FILENAMES) {
      const written = await writeHubTokenIfChanged(homeDir, targetFilename, raw).catch(() => false);
      if (!written) continue;
      if (await isHubAuthenticated(rpc, signal)) return true;
    }
  }
  return false;
}

export function isAuthRpcError(error: unknown): boolean {
  if (!(error instanceof AntigravityRpcError)) return false;
  if (error.status === 401 || error.status === 403) return true;
  const code = error.code.toLowerCase();
  return code.includes("unauthenticated") || code.includes("permission_denied");
}

export function isNotLoggedInMessage(message: string | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes("not logged into antigravity") ||
    lower.includes("error getting token source") ||
    lower.includes("unauthenticated")
  );
}
