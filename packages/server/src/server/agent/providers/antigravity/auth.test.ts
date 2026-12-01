import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    const rpc = {
      call: vi.fn(async ({ schema }: { schema: { parse: (v: unknown) => unknown } }) => {
        const present = await readFileOrNull(hubTokenPath);
        return schema.parse({ authResult: { hasValidAuth: present === VALID_CLI_TOKEN } });
      }),
    };

    expect(await ensureHubAuthenticatedFromCli(rpc as never, homeDir)).toBe(true);
    expect(await readFile(hubTokenPath, "utf8")).toBe(VALID_CLI_TOKEN);
    expect(rpc.call).toHaveBeenCalledTimes(2);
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
