import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import type { AntigravityRpc } from "./native-rpc.js";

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

/**
 * Copies the CLI OAuth token (`~/.gemini/antigravity-cli/antigravity-oauth-token`)
 * to the standalone Hub token file (`~/.gemini/jetski-standalone-oauth-token`) when
 * the CLI token is usable and differs from the standalone file.
 *
 * Returns true if the standalone token file was written.
 */
export async function bridgeCliTokenToHub(homeDir: string): Promise<boolean> {
  const geminiDir = path.join(homeDir, ".gemini");
  const cliTokenPath = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
  const hubTokenPath = path.join(geminiDir, "jetski-standalone-oauth-token");

  const cliRaw = await readFile(cliTokenPath, "utf8").catch(() => null);
  if (cliRaw === null || !hasUsableOAuthToken(cliRaw)) return false;

  const existingHubRaw = await readFile(hubTokenPath, "utf8").catch(() => null);
  if (existingHubRaw === cliRaw) return false;

  await mkdir(geminiDir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(geminiDir, `.jetski-standalone-oauth-token.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, cliRaw, { encoding: "utf8", mode: 0o600 });
    await rename(tempPath, hubTokenPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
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
  const bridged = await bridgeCliTokenToHub(homeDir).catch(() => false);
  if (!bridged) return false;
  return await isHubAuthenticated(rpc, signal);
}

export function isNotLoggedInMessage(message: string | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes("not logged into antigravity") || lower.includes("error getting token source")
  );
}
