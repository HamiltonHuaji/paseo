import { describe, expect, test } from "vitest";
import {
  createOsSocketOwnerVerifier,
  findDarwinLoopbackSocketUid,
  findLinuxLoopbackSocketUid,
} from "./socket-owner.js";

describe("OS loopback socket owner verification", () => {
  test("parses Linux /proc/net/tcp for matching 127.0.0.1 client->server connection UID", () => {
    // 127.0.0.1 in little-endian hex is 0100007F.
    // clientPort = 45678 = 0xB26E, serverPort = 1080 = 0x0438
    const sample = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0438 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
      "   1: 0100007F:B26E 0100007F:0438 01 00000000:00000000 00:00000000 00000000  1001        0 12346 1 0000000000000000 20 4 30 10 -1",
      "   2: 0100007F:0438 0100007F:B26E 01 00000000:00000000 00:00000000 00000000  1000        0 12347 1 0000000000000000 20 4 30 10 -1",
    ].join("\n");

    expect(findLinuxLoopbackSocketUid(sample, 45678, 1080)).toBe(1001);
    expect(findLinuxLoopbackSocketUid(sample, 45679, 1080)).toBeNull();
  });

  test("parses macOS lsof machine-readable output for client UID", () => {
    const sample = ["p1234", "u501", "f12", "n127.0.0.1:45678->127.0.0.1:1080"].join("\n");
    expect(findDarwinLoopbackSocketUid(sample, 45678, 1080)).toBe(501);
    expect(findDarwinLoopbackSocketUid(sample, 45679, 1080)).toBeNull();
  });

  test("admits matching UID and rejects foreign UID or lookup failure on Linux", async () => {
    const procContent = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 12346",
      "   2: 0100007F:C351 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  2000        0 12347",
    ].join("\n");

    const verify = createOsSocketOwnerVerifier({
      platform: "linux",
      getCurrentUid: () => 1000,
      readFile: async () => procContent,
    });

    // 0xC350 = 50000, 0xC351 = 50001, 0x1F90 = 8080
    expect(await verify({ clientPort: 50000, serverPort: 8080 })).toBe(true);
    expect(await verify({ clientPort: 50001, serverPort: 8080 })).toBe(false);
    expect(await verify({ clientPort: 50002, serverPort: 8080 })).toBe(false);

    const failingVerify = createOsSocketOwnerVerifier({
      platform: "linux",
      getCurrentUid: () => 1000,
      readFile: async () => {
        throw new Error("EACCES");
      },
    });
    expect(await failingVerify({ clientPort: 50000, serverPort: 8080 })).toBe(false);
  });

  test("checks concurrent Windows connections against the live Electron network process", async () => {
    const commands: string[] = [];
    const networkPid = process.pid + 1;
    const rendererPid = process.pid + 2;
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      getAppMetrics: () => [
        { pid: networkPid, type: "Utility", serviceName: "network.mojom.NetworkService" },
        { pid: rendererPid, type: "Tab" },
      ],
      execFile: async (command, args) => {
        commands.push([command, ...args].join(" "));
        const stdout = [
          "  Proto  Local Address          Foreign Address        State           PID",
          `  TCP    127.0.0.1:8080         127.0.0.1:50001        ESTABLISHED     ${networkPid}`,
          `  TCP    127.0.0.1:50000        127.0.0.1:8080         ESTABLISHED     ${networkPid}`,
          `  TCP    127.0.0.1:50001        127.0.0.1:8080         ESTABLISHED     ${rendererPid}`,
          `  TCP    127.0.0.1:50002        127.0.0.1:8080         ESTABLISHED     ${process.pid + 3}`,
          `  TCP    127.0.0.1:50003        127.0.0.1:8080         ESTABLISHED     ${process.pid}`,
          `  TCP    127.0.0.1:50004        127.0.0.1:8081         ESTABLISHED     ${networkPid}`,
          `  TCP    127.0.0.1:50005        192.0.2.1:8080         ESTABLISHED     ${networkPid}`,
          `  TCP    127.0.0.1:50006        127.0.0.1:8080         ESTABLISHED     0`,
        ].join("\r\n");
        return { stdout };
      },
    });
    const result = await Promise.all(
      [50000, 50001, 50002, 50003, 50004, 50005, 50006].map((clientPort) =>
        verify({ clientPort, serverPort: 8080 }),
      ),
    );
    expect(result).toEqual([true, false, false, true, false, false, false]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/^[A-Z]:\\.*\\System32\\netstat\.exe -no -p tcp$/i);
  });

  test("a new connection during an in-flight check gets a fresh table and network process", async () => {
    const input = { clientPort: 55000, serverPort: 8000 };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const oldPid = process.pid + 1;
    let snapshot = 0;
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      getAppMetrics: () => [
        {
          pid: process.pid + snapshot,
          type: "Utility",
          serviceName: "network.mojom.NetworkService",
        },
      ],
      execFile: async () => {
        snapshot += 1;
        started.resolve();
        await release.promise;
        return { stdout: `TCP 127.0.0.1:55000 127.0.0.1:8000 ESTABLISHED ${oldPid}` };
      },
    });
    const first = verify(input);
    await started.promise;
    const reused = verify(input);
    release.resolve();
    expect(await Promise.all([first, reused])).toEqual([true, false]);
    expect(snapshot).toBe(2);
  });

  test("a failed Windows lookup cannot authorize a connection or poison the next batch", async () => {
    const input = { clientPort: 55001, serverPort: 8001 };
    let failOnce = true;
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      execFile: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("lookup timed out");
        }
        return { stdout: `TCP 127.0.0.1:55001 127.0.0.1:8001 ESTABLISHED ${process.pid}` };
      },
    });
    await expect(verify(input)).rejects.toThrow("lookup timed out");
    expect(await verify(input)).toBe(true);
    const pending = verify(input);
    verify.dispose?.();
    expect(await pending).toBe(false);
    expect(await verify(input)).toBe(false);
  });
});
