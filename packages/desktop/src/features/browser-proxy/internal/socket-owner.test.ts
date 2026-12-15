import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { describe, expect, test } from "vitest";
import {
  createOsSocketOwnerVerifier,
  findDarwinLoopbackSocketUid,
  findLinuxLoopbackSocketUid,
} from "./socket-owner.js";

interface TcpRow {
  clientPort: number;
  pid: number;
  serverPort?: number;
  clientAddress?: number;
  serverAddress?: number;
  state?: number;
}

function windowsTable(...rows: TcpRow[]): Buffer {
  const table = Buffer.alloc(4 + rows.length * 24);
  table.writeUInt32LE(rows.length);
  for (const [index, row] of rows.entries()) {
    const start = 4 + index * 24;
    table.writeUInt32LE(row.state ?? 5, start);
    table.writeUInt32BE(row.clientAddress ?? 0x7f000001, start + 4);
    table.writeUInt16BE(row.clientPort, start + 8);
    table.writeUInt32BE(row.serverAddress ?? 0x7f000001, start + 12);
    table.writeUInt16BE(row.serverPort ?? 8080, start + 16);
    table.writeUInt32LE(row.pid, start + 20);
  }
  return table;
}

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

  test("admits a real connection from a different process running as this user", async () => {
    const verify = createOsSocketOwnerVerifier();
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");

    const accepted = new Promise<Socket>((resolve) => listener.once("connection", resolve));
    const child = spawn(
      process.execPath,
      [
        "-e",
        'require("node:net").connect(Number(process.argv[1]), "127.0.0.1").resume()',
        String(address.port),
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    try {
      const client = await Promise.race([
        accepted,
        once(child, "exit").then(() => {
          throw new Error("Client exited before connecting");
        }),
      ]);
      try {
        expect(await verify({ clientPort: client.remotePort!, serverPort: address.port })).toBe(
          true,
        );
      } finally {
        client.destroy();
      }
    } finally {
      child.kill();
      listener.close();
      verify.dispose?.();
    }
  });

  test("Windows allows any process of this user and denies other or unreadable users", async () => {
    const sameUser = process.pid + 1;
    const otherUser = process.pid + 2;
    const checked: number[] = [];
    let reads = 0;
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      windows: {
        readTcpTable: async () => {
          reads++;
          return windowsTable(
            { clientPort: 50000, pid: sameUser },
            { clientPort: 50001, pid: otherUser },
            { clientPort: 50002, pid: sameUser },
            { clientPort: 50003, pid: process.pid + 3 },
            { clientPort: 50004, pid: process.pid },
            { clientPort: 50005, pid: 0 },
            { clientPort: 8080, serverPort: 50006, pid: process.pid },
            { clientPort: 50007, pid: sameUser, serverAddress: 0xc0000201 },
            { clientPort: 50008, pid: sameUser, clientAddress: 0x7f000002 },
            { clientPort: 50009, pid: sameUser, state: 11 },
            { clientPort: 50010, pid: sameUser, serverPort: 9090 },
            { clientPort: 50011, pid: process.pid + 4 },
          );
        },
        getUserSid: (pid) => {
          checked.push(pid);
          if (pid === process.pid || pid === sameUser) return Buffer.from("this account");
          if (pid === otherUser) return Buffer.from("other account");
          return null;
        },
      },
    });
    const results = await Promise.all(
      Array.from({ length: 11 }, (_, i) => verify({ clientPort: 50000 + i, serverPort: 8080 })),
    );
    expect(results).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(reads).toBe(1);
    expect(checked.filter((pid) => pid === sameUser)).toHaveLength(1);
    expect(checked).not.toContain(process.pid + 4);
  });

  test("a reused Windows port and PID need a fresh snapshot and SID even while the first check is running", async () => {
    const input = { clientPort: 55000, serverPort: 8080 };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let snapshot = 0;
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      windows: {
        readTcpTable: async () => {
          snapshot += 1;
          started.resolve();
          await release.promise;
          return windowsTable({ clientPort: input.clientPort, pid: process.pid + 1 });
        },
        getUserSid: (pid) => Buffer.from(pid === process.pid || snapshot === 1 ? "user1" : "user2"),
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
    const input = { clientPort: 55001, serverPort: 8080 };
    let snapshot = 0;
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      windows: {
        readTcpTable: async () => {
          snapshot++;
          if (snapshot === 1) throw new Error("lookup failed");
          const table = windowsTable({ clientPort: input.clientPort, pid: process.pid + 1 });
          return snapshot === 2 ? table.subarray(0, table.length - 1) : table;
        },
        getUserSid: () => (snapshot === 3 ? null : Buffer.from("same")),
      },
    });
    await expect(verify(input)).rejects.toThrow("lookup failed");
    await expect(verify(input)).rejects.toThrow(/TCP table/i);
    expect(await verify(input)).toBe(false);
    expect(await verify(input)).toBe(true);
    const pending = verify(input);
    verify.dispose?.();
    expect(await pending).toBe(false);
    expect(await verify(input)).toBe(false);
  });
});
