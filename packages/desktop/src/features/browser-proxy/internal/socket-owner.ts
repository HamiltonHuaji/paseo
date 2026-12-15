import { execFile as nodeExecFile } from "node:child_process";
import { readFile as nodeReadFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(nodeExecFile);

export interface SocketOwnerCheckInput {
  clientPort: number;
  serverPort: number;
}

export interface SocketOwnerVerifier {
  (input: SocketOwnerCheckInput): Promise<boolean>;
  dispose?: () => void;
}

interface WindowsSocketApi {
  readTcpTable(): Promise<Buffer>;
  getUserSid(pid: number): Buffer | null;
}

export interface OsSocketOwnerVerifierDeps {
  platform?: NodeJS.Platform;
  getCurrentUid?: () => number | null;
  readFile?: (filePath: string, encoding: "utf8") => Promise<string>;
  execFile?: (
    command: string,
    args: string[],
    options?: { timeout?: number; windowsHide?: boolean },
  ) => Promise<{ stdout: string }>;
  windows?: WindowsSocketApi;
}

const LINUX_LOOPBACK_IPV4_HEX = "0100007F";
const LINUX_LOOPBACK_IPV4_MAPPED_IPV6_HEX = "0000000000000000FFFF00000100007F";
const LOOKUP_TIMEOUT_MS = 3_000;

function formatHexPort(port: number): string {
  return port.toString(16).toUpperCase().padStart(4, "0");
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function findLinuxLoopbackSocketUid(
  procNetTcpContent: string,
  clientPort: number,
  serverPort: number,
): number | null {
  if (!isValidPort(clientPort) || !isValidPort(serverPort)) {
    return null;
  }
  const clientHexPort = formatHexPort(clientPort);
  const serverHexPort = formatHexPort(serverPort);
  const targetLocalV4 = `${LINUX_LOOPBACK_IPV4_HEX}:${clientHexPort}`;
  const targetRemoteV4 = `${LINUX_LOOPBACK_IPV4_HEX}:${serverHexPort}`;
  const targetLocalV6 = `${LINUX_LOOPBACK_IPV4_MAPPED_IPV6_HEX}:${clientHexPort}`;
  const targetRemoteV6 = `${LINUX_LOOPBACK_IPV4_MAPPED_IPV6_HEX}:${serverHexPort}`;

  const lines = procNetTcpContent.split(/\r?\n/u);
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/u);
    if (fields.length < 8) continue;
    const localAddr = fields[1]?.toUpperCase();
    const remoteAddr = fields[2]?.toUpperCase();
    if (
      (localAddr === targetLocalV4 && remoteAddr === targetRemoteV4) ||
      (localAddr === targetLocalV6 && remoteAddr === targetRemoteV6)
    ) {
      const uid = Number.parseInt(fields[7] ?? "", 10);
      return Number.isInteger(uid) && uid >= 0 ? uid : null;
    }
  }
  return null;
}

export function findDarwinLoopbackSocketUid(
  lsofOutput: string,
  clientPort: number,
  serverPort: number,
): number | null {
  if (!isValidPort(clientPort) || !isValidPort(serverPort)) {
    return null;
  }
  const expectedName = `127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`;
  let currentUid: number | null = null;
  for (const rawLine of lsofOutput.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const prefix = line[0];
    const value = line.slice(1);
    if (prefix === "p") {
      currentUid = null;
    } else if (prefix === "u") {
      const parsed = Number.parseInt(value, 10);
      currentUid = Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
    } else if (prefix === "n" && value === expectedName) {
      return currentUid;
    }
  }
  return null;
}

interface WindowsLookup {
  key: string;
  resolve: (allowed: boolean) => void;
  reject: (err: unknown) => void;
}

function windowsUserConnections(
  table: Buffer,
  batch: readonly WindowsLookup[],
  api: WindowsSocketApi,
): Set<string> {
  // MIB_TCPTABLE_OWNER_PID has a DWORD count and six DWORDs per IPv4 row.
  // Addresses and the low 16 bits of each port use network byte order.
  const rowSize = 24;
  if (table.length < 4 || table.readUInt32LE(0) * rowSize + 4 > table.length) {
    throw new Error("Truncated Windows TCP table");
  }
  const requested = new Set(batch.map((lookup) => lookup.key));
  const allowed = new Set<string>();
  const currentSid = api.getUserSid(process.pid);
  if (!currentSid) return allowed;
  const sameUser = new Map<number, boolean>([[process.pid, true]]);
  const loopback = 0x7f000001;
  const established = 5; // MIB_TCP_STATE_ESTAB
  const count = table.readUInt32LE(0);
  for (let index = 0; index < count; index++) {
    const start = 4 + index * rowSize;
    if (
      table.readUInt32LE(start) !== established ||
      table.readUInt32BE(start + 4) !== loopback ||
      table.readUInt32BE(start + 12) !== loopback
    )
      continue;
    const key = `${table.readUInt16BE(start + 8)}:${table.readUInt16BE(start + 16)}`;
    if (!requested.has(key)) continue;
    const pid = table.readUInt32LE(start + 20);
    if (!pid) continue;
    if (!sameUser.has(pid)) {
      sameUser.set(pid, api.getUserSid(pid)?.equals(currentSid) ?? false);
    }
    if (sameUser.get(pid)) allowed.add(key);
  }
  return allowed;
}

function createWindowsVerifier(windows?: WindowsSocketApi): SocketOwnerVerifier {
  let disposed = false;
  const pending: WindowsLookup[] = [];
  let running = false;

  // A single numeric TCP table covers a burst of Chromium connections. Requests arriving
  // after the snapshot starts need a fresh table, even when a port or PID was reused.
  async function flush() {
    if (disposed) return;
    const batch = pending.splice(0);
    try {
      const api = windows ?? (await import("./windows-socket-owner.js"));
      const table = await api.readTcpTable();
      const allowed = disposed ? new Set<string>() : windowsUserConnections(table, batch, api);
      for (const lookup of batch) lookup.resolve(allowed.has(lookup.key));
    } catch (error) {
      for (const lookup of batch) lookup.reject(error);
    } finally {
      running = pending.length > 0;
      if (running) setImmediate(flush);
    }
  }

  const verify: SocketOwnerVerifier = ({ clientPort, serverPort }) => {
    if (disposed || !isValidPort(clientPort) || !isValidPort(serverPort)) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve, reject) => {
      pending.push({ key: `${clientPort}:${serverPort}`, resolve, reject });
      if (!running) {
        running = true;
        setImmediate(flush);
      }
    });
  };

  verify.dispose = () => {
    disposed = true;
    for (const lookup of pending.splice(0)) lookup.resolve(false);
  };
  return verify;
}

export function createOsSocketOwnerVerifier(
  deps: OsSocketOwnerVerifierDeps = {},
): SocketOwnerVerifier {
  const platform = deps.platform ?? process.platform;
  const getCurrentUid =
    deps.getCurrentUid ?? (() => (typeof process.getuid === "function" ? process.getuid() : null));
  const readFile = deps.readFile ?? ((filePath, encoding) => nodeReadFile(filePath, encoding));
  const execFile =
    deps.execFile ??
    (async (command, args, options) => {
      const result = await execFileAsync(command, args, {
        encoding: "utf8",
        ...options,
      });
      return { stdout: result.stdout };
    });

  if (platform === "win32") {
    return createWindowsVerifier(deps.windows);
  }

  return async ({ clientPort, serverPort }) => {
    if (!isValidPort(clientPort) || !isValidPort(serverPort)) {
      return false;
    }

    if (platform === "linux") {
      const expectedUid = getCurrentUid();
      if (expectedUid === null) return false;
      try {
        const tcpContent = await readFile("/proc/net/tcp", "utf8");
        const uid = findLinuxLoopbackSocketUid(tcpContent, clientPort, serverPort);
        if (uid !== null) {
          return uid === expectedUid;
        }
        const tcp6Content = await readFile("/proc/net/tcp6", "utf8").catch(() => "");
        const uid6 = findLinuxLoopbackSocketUid(tcp6Content, clientPort, serverPort);
        return uid6 !== null && uid6 === expectedUid;
      } catch {
        return false;
      }
    }

    if (platform === "darwin") {
      const expectedUid = getCurrentUid();
      if (expectedUid === null) return false;
      try {
        const { stdout } = await execFile(
          "lsof",
          ["-nP", "-F", "pun", `-iTCP@127.0.0.1:${clientPort}`],
          { timeout: LOOKUP_TIMEOUT_MS },
        );
        const uid = findDarwinLoopbackSocketUid(stdout, clientPort, serverPort);
        return uid !== null && uid === expectedUid;
      } catch {
        return false;
      }
    }

    return false;
  };
}
