import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, ipcMain } from "electron";
import { z } from "zod";
import {
  PortForwardSchema,
  type PortForward,
  type PortForwardState,
} from "@getpaseo/client/internal/port-forwarding";
import net from "node:net";
import type { BrowserProxyManager } from "../browser-proxy/index.js";

interface Managed {
  origin: string;
  sockets: Set<net.Socket>;
  close(): Promise<void>;
}
const active = new Map<string, Managed>();
const errors = new Map<string, string>();
let proxy: BrowserProxyManager;
let records: PortForward[] | null = null;
let queue: Promise<unknown> = Promise.resolve();
function serialize<T>(action: () => Promise<T>): Promise<T> {
  const pending = queue.then(action);
  queue = pending.catch(() => undefined);
  return pending;
}
function file() {
  return path.join(app.getPath("userData"), "forwarded-ports.json");
}
async function load() {
  if (records) return records;
  try {
    records = z.array(PortForwardSchema).parse(JSON.parse(await readFile(file(), "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") records = [];
    else throw error;
  }
  return records;
}
async function save(next: PortForward[]) {
  await mkdir(app.getPath("userData"), { recursive: true });
  await writeFile(`${file()}.tmp`, JSON.stringify(next), { mode: 0o600 });
  await rename(`${file()}.tmp`, file());
  records = next;
}
async function stop(id: string) {
  const managed = active.get(id);
  active.delete(id);
  errors.delete(id);
  await managed?.close();
}
async function start(record: PortForward) {
  if (!record.enabled || active.has(record.id)) return;
  if (proxy.getHostProxyStatus(record.serverId)?.status !== "ready") return;
  let managed: Managed | undefined;
  try {
    const sockets = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.pause();
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", (error) => {
        if (active.get(record.id)?.sockets === sockets) errors.set(record.id, error.message);
      });
      void proxy.forwardSocket(record.serverId, record.host, record.port, socket).then(
        () => {
          if (active.get(record.id)?.sockets === sockets) errors.delete(record.id);
          return undefined;
        },
        (error: unknown) => {
          if (active.get(record.id)?.sockets === sockets) errors.set(record.id, String(error));
          socket.destroy();
        },
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(record.localPort, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Local port unavailable");
    managed = {
      origin: `${record.scheme}://127.0.0.1:${address.port}`,
      sockets,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
    server.on("error", (error) => errors.set(record.id, error.message));
    if (record.localPort === 0) {
      const localPort = address.port;
      await save(
        (await load()).map((entry) =>
          entry.id === record.id ? Object.assign({}, entry, { localPort }) : entry,
        ),
      );
    }
    active.set(record.id, managed);
    errors.delete(record.id);
  } catch (error) {
    await managed?.close();
    errors.set(record.id, error instanceof Error ? error.message : String(error));
  }
}
export function restorePortForwarders(serverId: string) {
  return serialize(async () => {
    for (const record of await load()) if (record.serverId === serverId) await start(record);
  });
}
export function syncPortHosts(serverIds: string[]) {
  return serialize(async () => {
    for (const record of await load()) {
      if (serverIds.includes(record.serverId)) continue;
      await stop(record.id);
    }
  });
}
export function closePortForwarders() {
  return serialize(async () => {
    for (const id of active.keys()) await stop(id);
  });
}
export function registerPortHandlers(manager: BrowserProxyManager) {
  proxy = manager;
  ipcMain.handle("paseo:ports:list", (_event, serverId: unknown) =>
    serialize(async (): Promise<PortForwardState[]> => {
      const id = z.string().parse(serverId);
      return (await load())
        .filter((record) => record.serverId === id)
        .map((record) => ({
          record,
          origin: active.get(record.id)?.origin ?? null,
          error: errors.get(record.id) ?? null,
          activeConnections: active.get(record.id)?.sockets.size ?? 0,
        }));
    }),
  );
  ipcMain.handle("paseo:ports:add", (_event, raw: unknown) =>
    serialize(async () => {
      const input = PortForwardSchema.omit({ enabled: true })
        .extend({ id: z.string().optional() })
        .parse(raw);
      const previous = await load();
      const existing = previous.find((entry) => entry.id === input.id);
      if (input.id && (!existing || existing.serverId !== input.serverId))
        throw new Error("Port forwarding not found");
      const record = PortForwardSchema.parse({
        ...existing,
        ...input,
        id: input.id ?? randomUUID(),
        enabled: existing?.enabled ?? true,
      });
      if (
        previous.some(
          (entry) =>
            entry.id !== record.id &&
            entry.serverId === record.serverId &&
            entry.host === record.host &&
            entry.port === record.port,
        )
      )
        throw new Error("This target is already forwarded");
      await save([...previous.filter((entry) => entry.id !== record.id), record]);
      await stop(record.id);
      await start(record);
    }),
  );
  ipcMain.handle("paseo:ports:change", (_event, raw: unknown) =>
    serialize(async () => {
      const { id, action } = z
        .object({ id: z.string(), action: z.enum(["start", "stop", "remove"]) })
        .parse(raw);
      const previous = await load();
      const record = previous.find((entry) => entry.id === id);
      if (!record) throw new Error("Port forwarding not found");
      const next =
        action === "remove"
          ? previous.filter((entry) => entry.id !== id)
          : previous.map((entry) =>
              entry.id === id ? Object.assign({}, entry, { enabled: action === "start" }) : entry,
            );
      await save(next);
      await stop(id);
      if (action === "start") await start({ ...record, enabled: true });
    }),
  );
  ipcMain.handle("paseo:ports:restore", (_event, raw: unknown) =>
    restorePortForwarders(z.string().parse(raw)),
  );
  ipcMain.handle("paseo:ports:hosts", (_event, raw: unknown) =>
    syncPortHosts(z.array(z.string()).parse(raw)),
  );
}
