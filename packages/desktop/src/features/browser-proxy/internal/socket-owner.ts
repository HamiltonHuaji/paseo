import { execFile as nodeExecFile } from "node:child_process";
import { readFile as nodeReadFile } from "node:fs/promises";
import { win32 } from "node:path";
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

type BrowserProcessMetric = Pick<Electron.ProcessMetric, "pid" | "type" | "serviceName">;

export interface OsSocketOwnerVerifierDeps {
  platform?: NodeJS.Platform;
  getCurrentUid?: () => number | null;
  readFile?: (filePath: string, encoding: "utf8") => Promise<string>;
  execFile?: (
    command: string,
    args: string[],
    options?: { timeout?: number; windowsHide?: boolean; signal?: AbortSignal; maxBuffer?: number },
  ) => Promise<{ stdout: string }>;
  getAppMetrics?: () => readonly BrowserProcessMetric[];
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

function windowsBrowserConnections(stdout: string, metrics: readonly BrowserProcessMetric[]) {
  // Chromium may run the network service in the browser process or a utility process.
  const pids = new Set([process.pid]);
  for (const { pid, type, serviceName } of metrics) {
    if (pid > 0 && type === "Utility" && serviceName === "network.mojom.NetworkService") {
      pids.add(pid);
    }
  }

  const allowed = new Set<string>();
  for (const line of stdout.split(/\r?\n/u)) {
    // Match only the client side of the loopback connection. Headers and state are localized.
    const row = /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:(\d+)\s+\S+\s+(\d+)\s*$/iu.exec(line);
    if (row && pids.has(Number(row[3]))) allowed.add(`${row[1]}:${row[2]}`);
  }
  return allowed;
}

function createWindowsVerifier(
  execFile: NonNullable<OsSocketOwnerVerifierDeps["execFile"]>,
  getAppMetrics: () => readonly BrowserProcessMetric[],
): SocketOwnerVerifier {
  const netstat = win32.join(
    process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows",
    "System32",
    "netstat.exe",
  );
  const controller = new AbortController();
  const { signal } = controller;
  const pending: WindowsLookup[] = [];
  let running = false;

  // A single numeric TCP table covers a burst of Chromium connections. Requests arriving
  // after the snapshot starts need a fresh table, even when a port or PID was reused.
  async function flush() {
    if (signal.aborted) return;
    const batch = pending.splice(0);
    try {
      const { stdout } = await execFile(netstat, ["-no", "-p", "tcp"], {
        signal,
        timeout: LOOKUP_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      const allowed = windowsBrowserConnections(stdout, getAppMetrics());
      for (const lookup of batch) lookup.resolve(!signal.aborted && allowed.has(lookup.key));
    } catch (error) {
      for (const lookup of batch) lookup.reject(error);
    } finally {
      running = pending.length > 0;
      if (running) setImmediate(flush);
    }
  }

  const verify: SocketOwnerVerifier = ({ clientPort, serverPort }) => {
    if (signal.aborted || !isValidPort(clientPort) || !isValidPort(serverPort)) {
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
    controller.abort();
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
    return createWindowsVerifier(execFile, deps.getAppMetrics ?? (() => []));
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
