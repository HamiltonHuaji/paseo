import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bridgeCliTokenToHub,
  ensureHubAuthenticatedFromCli,
  isNotLoggedInMessage,
} from "./auth.js";

const VALID_CLI_TOKEN = JSON.stringify({
  auth_method: "consumer",
  id_token_email: "alice@example.com",
  token: {
    access_token: "ya29.test",
    refresh_token: "1//test-refresh",
    token_type: "Bearer",
  },
});

const VALID_UNIFIED_CLI_TOKEN = JSON.stringify({
  auth_method: "consumer",
  unified: true,
  id_token_email: "alice@example.com",
  tier_display_name: "Google AI Ultra",
  token: {
    access_token: "ya29.unified-test",
    refresh_token: "1//unified-refresh",
    token_type: "Bearer",
  },
});

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

describe("antigravity hub auth bridge", () => {
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-auth-"));
  });

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });

  it("bridges ~/.gemini/antigravity-cli/antigravity-oauth-token to jetski-standalone-oauth-token when hub is unauthenticated", async () => {
    await mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      VALID_CLI_TOKEN,
      "utf8",
    );

    const hubTokenPath = path.join(homeDir, ".gemini", "jetski-standalone-oauth-token");
    const unifiedHubTokenPath = path.join(
      homeDir,
      ".gemini",
      "jetski-standalone-oauth-token-unified",
    );
    const rpc = {
      call: vi.fn(async ({ schema }: { schema: { parse: (v: unknown) => unknown } }) => {
        const present = await readFileOrNull(hubTokenPath);
        return schema.parse({ authResult: { hasValidAuth: present === VALID_CLI_TOKEN } });
      }),
    };

    expect(await ensureHubAuthenticatedFromCli(rpc as never, homeDir)).toBe(true);
    expect(await readFile(hubTokenPath, "utf8")).toBe(VALID_CLI_TOKEN);
    expect(await readFileOrNull(unifiedHubTokenPath)).toBeNull();
    expect(rpc.call).toHaveBeenCalledTimes(2);
  });

  it("bridges agy 1.6+ antigravity-oauth-token-unified to jetski-standalone-oauth-token", async () => {
    await mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
      VALID_UNIFIED_CLI_TOKEN,
      "utf8",
    );

    const hubTokenPath = path.join(homeDir, ".gemini", "jetski-standalone-oauth-token");
    const rpc = {
      call: vi.fn(async ({ schema }: { schema: { parse: (v: unknown) => unknown } }) => {
        const present = await readFileOrNull(hubTokenPath);
        return schema.parse({
          authResult: present === VALID_UNIFIED_CLI_TOKEN ? { hasValidAuth: true } : {},
        });
      }),
    };

    expect(await ensureHubAuthenticatedFromCli(rpc as never, homeDir)).toBe(true);
    expect(await readFile(hubTokenPath, "utf8")).toBe(VALID_UNIFIED_CLI_TOKEN);
    expect(rpc.call).toHaveBeenCalledTimes(2);
  });

  it("prefers the newer CLI token when both legacy and unified files exist and falls back if it is rejected", async () => {
    const cliDir = path.join(homeDir, ".gemini", "antigravity-cli");
    await mkdir(cliDir, { recursive: true });
    const legacyPath = path.join(cliDir, "antigravity-oauth-token");
    const unifiedPath = path.join(cliDir, "antigravity-oauth-token-unified");
    await writeFile(legacyPath, VALID_CLI_TOKEN, "utf8");
    await writeFile(unifiedPath, VALID_UNIFIED_CLI_TOKEN, "utf8");
    await utimes(legacyPath, new Date("2026-12-25T00:00:00Z"), new Date("2026-12-25T00:00:00Z"));
    await utimes(unifiedPath, new Date("2026-12-26T00:00:00Z"), new Date("2026-12-26T00:00:00Z"));

    const hubTokenPath = path.join(homeDir, ".gemini", "jetski-standalone-oauth-token");
    expect(await bridgeCliTokenToHub(homeDir)).toBe(true);
    expect(await readFile(hubTokenPath, "utf8")).toBe(VALID_UNIFIED_CLI_TOKEN);

    // If the newest token is rejected by the Hub, fall back to the remaining usable CLI token.
    const rpc = {
      call: vi.fn(async ({ schema }: { schema: { parse: (v: unknown) => unknown } }) => {
        const present = await readFileOrNull(hubTokenPath);
        return schema.parse({ authResult: { hasValidAuth: present === VALID_CLI_TOKEN } });
      }),
    };

    expect(await ensureHubAuthenticatedFromCli(rpc as never, homeDir)).toBe(true);
    expect(await readFile(hubTokenPath, "utf8")).toBe(VALID_CLI_TOKEN);
  });

  it("falls back to jetski-standalone-oauth-token-unified when the Hub reads the unified Hub path", async () => {
    await mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
      VALID_UNIFIED_CLI_TOKEN,
      "utf8",
    );

    const unifiedHubTokenPath = path.join(
      homeDir,
      ".gemini",
      "jetski-standalone-oauth-token-unified",
    );
    const rpc = {
      call: vi.fn(async ({ schema }: { schema: { parse: (v: unknown) => unknown } }) => {
        const present = await readFileOrNull(unifiedHubTokenPath);
        return schema.parse({
          authResult: present === VALID_UNIFIED_CLI_TOKEN ? { hasValidAuth: true } : {},
        });
      }),
    };

    expect(await ensureHubAuthenticatedFromCli(rpc as never, homeDir)).toBe(true);
    expect(await readFile(unifiedHubTokenPath, "utf8")).toBe(VALID_UNIFIED_CLI_TOKEN);
  });

  it("leaves existing hub auth untouched when GetAuthStatus is already valid", async () => {
    await mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      VALID_CLI_TOKEN,
      "utf8",
    );
    const hubTokenPath = path.join(homeDir, ".gemini", "jetski-standalone-oauth-token");
    await writeFile(hubTokenPath, '{"existing":"hub-login"}', "utf8");

    const rpc = {
      call: vi.fn(async ({ schema }: { schema: { parse: (v: unknown) => unknown } }) =>
        schema.parse({ authResult: { hasValidAuth: true } }),
      ),
    };

    expect(await ensureHubAuthenticatedFromCli(rpc as never, homeDir)).toBe(false);
    expect(await readFile(hubTokenPath, "utf8")).toBe('{"existing":"hub-login"}');
    expect(rpc.call).toHaveBeenCalledTimes(1);
  });

  it("ignores invalid or empty CLI token files", async () => {
    await mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      '{"token":{}}',
      "utf8",
    );

    expect(await bridgeCliTokenToHub(homeDir)).toBe(false);
    expect(
      isNotLoggedInMessage("error getting token source: You are not logged into Antigravity."),
    ).toBe(true);
  });
});
