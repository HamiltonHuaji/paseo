import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { AntigravityRpc } from "./native-rpc.js";

export const NativeTitleFields = z.object({
  summary: z.string().optional(),
  annotations: z.object({ title: z.string().optional() }).optional(),
});
export function nativeSessionTitle(entry: z.infer<typeof NativeTitleFields>): string | null {
  return entry.annotations?.title?.trim() || entry.summary?.trim() || null;
}

const Updates = z.object({
  updates: z.record(z.string(), NativeTitleFields).optional(),
  deletes: z.array(z.string()).optional(),
});
export async function readNativeTitle(rpc: AntigravityRpc, id: string, signal: AbortSignal) {
  const stream = rpc.stream({
    method: "JetboxSubscribeToSummaries",
    body: { backend: "BACKEND_TYPE_LOCAL" },
    schema: Updates,
    signal,
  });
  try {
    const snapshot = await stream.next();
    const entry = !snapshot.done && snapshot.value.updates?.[id];
    return entry ? nativeSessionTitle(entry) : null;
  } finally {
    await stream.return(undefined);
  }
}

type Listener = (title: string) => void;
interface TitleFeed {
  abort: AbortController;
  listeners: Map<string, Set<Listener>>;
  titles: Map<string, string>;
}
const feeds = new WeakMap<AntigravityRpc, TitleFeed>();

function applyUpdates(feed: TitleFeed, frame: z.infer<typeof Updates>): void {
  for (const [id, entry] of Object.entries(frame.updates ?? {})) {
    const title = nativeSessionTitle(entry);
    if (!title || title === feed.titles.get(id)) continue;
    feed.titles.set(id, title);
    for (const listener of feed.listeners.get(id) ?? []) listener(title);
  }
  for (const id of frame.deletes ?? []) feed.titles.delete(id);
}

// The Hub publishes one host-wide initial snapshot followed by deltas for all local conversations.
async function follow(rpc: AntigravityRpc, feed: TitleFeed): Promise<void> {
  const signal = feed.abort.signal;
  while (!signal.aborted) {
    try {
      for await (const frame of rpc.stream({
        method: "JetboxSubscribeToSummaries",
        body: { backend: "BACKEND_TYPE_LOCAL" },
        schema: Updates,
        signal,
      })) {
        applyUpdates(feed, frame);
      }
    } catch {
      if (signal.aborted) return;
    }
    await delay(2000, undefined, { signal }).catch(() => undefined);
  }
}

export function watchNativeTitle(rpc: AntigravityRpc, id: string, listener: Listener): () => void {
  let feed = feeds.get(rpc);
  if (!feed) {
    feed = { abort: new AbortController(), listeners: new Map(), titles: new Map() };
    feeds.set(rpc, feed);
    void follow(rpc, feed);
  }
  const listeners = feed.listeners.get(id) ?? new Set<Listener>();
  listeners.add(listener);
  feed.listeners.set(id, listeners);
  const current = feed.titles.get(id);
  if (current) listener(current);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) feed.listeners.delete(id);
    if (!feed.listeners.size && feeds.get(rpc) === feed) {
      feed.abort.abort();
      feeds.delete(rpc);
    }
  };
}
