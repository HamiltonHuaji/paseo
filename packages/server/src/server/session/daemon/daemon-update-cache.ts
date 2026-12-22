import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { providerFetch } from "@getpaseo/plugin/server/provider-network";
import {
  DaemonUpdatePackageSchema,
  type DaemonUpdatePackage,
} from "@getpaseo/protocol/daemon-updates";
import { writeJsonFileAtomic } from "../../atomic-file.js";
import { verifyUpdateManifest } from "./daemon-update-upload.js";

const DOWNLOAD_IDLE_MS = 60_000;
const FORK_PACKAGE = "@hamiltonhuaji/paseo-fork";

export class DaemonUpdateCache {
  private readonly directory: string;
  private readonly manifest: string;

  constructor(
    home: string,
    private readonly fetchAsset: typeof fetch = providerFetch,
  ) {
    this.directory = path.join(home, "cache", "daemon-update");
    this.manifest = path.join(this.directory, "ready.json");
  }

  private archive(metadata: DaemonUpdatePackage): string {
    return path.join(this.directory, metadata.sha256 + ".tgz");
  }

  async current(): Promise<DaemonUpdatePackage | null> {
    try {
      const metadata = DaemonUpdatePackageSchema.parse(
        JSON.parse(await readFile(this.manifest, "utf8")),
      );
      const file = await stat(this.archive(metadata));
      return file.isFile() && file.size === metadata.size ? metadata : null;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  async download(
    metadata: DaemonUpdatePackage,
    signal: AbortSignal,
    onBytes: (received: number) => void,
    onVerify: () => void,
  ): Promise<void> {
    const previous = await this.current();
    if (
      previous?.sha256 === metadata.sha256 &&
      previous.version === metadata.version &&
      previous.size === metadata.size
    ) {
      onBytes(metadata.size);
      return;
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const partial = path.join(this.directory, "download.part");
    await rm(partial, { force: true });
    try {
      await this.fetchToFile(partial, metadata, signal, onBytes);
      signal.throwIfAborted();
      onVerify();
      await verifyUpdateManifest(partial, FORK_PACKAGE, metadata.version);
      signal.throwIfAborted();
      // Publish the pointer only after the entire archive is verified. A failed
      // replacement leaves the previous release available for explicit install.
      await rename(partial, this.archive(metadata));
      await writeJsonFileAtomic(this.manifest, metadata);
      if (previous && previous.sha256 !== metadata.sha256) {
        await rm(this.archive(previous), { force: true });
      }
    } finally {
      await rm(partial, { force: true });
    }
  }

  private async fetchToFile(
    file: string,
    metadata: DaemonUpdatePackage,
    signal: AbortSignal,
    onBytes: (received: number) => void,
  ): Promise<void> {
    const timeout = new AbortController();
    const requestSignal = AbortSignal.any([signal, timeout.signal]);
    const timer = setTimeout(
      () => timeout.abort(new Error("Daemon package download stalled. Retry the download.")),
      DOWNLOAD_IDLE_MS,
    );
    try {
      requestSignal.throwIfAborted();
      const response = await this.fetchAsset(
        `https://github.com/HamiltonHuaji/paseo/releases/download/v${metadata.version}/paseo-fork.tgz`,
        { signal: requestSignal },
      );
      if (!response.ok || !response.body)
        throw new Error(`Daemon package download failed (${response.status})`);
      const handle = await open(file, "wx", 0o600);
      const reader = response.body.getReader();
      const hash = createHash("sha256");
      let received = 0;
      try {
        while (true) {
          const { value: chunk, done } = await reader.read();
          if (done) break;
          requestSignal.throwIfAborted();
          timer.refresh();
          received += chunk.byteLength;
          if (received > metadata.size) throw new Error("Daemon package exceeds the release size");
          await handle.writeFile(chunk);
          hash.update(chunk);
          onBytes(received);
        }
      } finally {
        reader.releaseLock();
        await handle.close();
      }
      requestSignal.throwIfAborted();
      if (received !== metadata.size || hash.digest("hex") !== metadata.sha256)
        throw new Error("Daemon package size or checksum does not match the release");
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
  }

  async forInstall(sha256: string, signal: AbortSignal): Promise<string> {
    const metadata = await this.current();
    if (metadata?.sha256 !== sha256)
      throw new Error("The selected daemon package is no longer available");
    const file = this.archive(metadata);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    if (hash.digest("hex") !== sha256) {
      await this.clear();
      throw new Error("The cached daemon package failed verification. Download it again.");
    }
    await verifyUpdateManifest(file, FORK_PACKAGE, metadata.version);
    return file;
  }

  async clear(): Promise<void> {
    const metadata = await this.current();
    if (!metadata) return;
    await rm(this.manifest, { force: true });
    await rm(this.archive(metadata), { force: true });
  }
}
