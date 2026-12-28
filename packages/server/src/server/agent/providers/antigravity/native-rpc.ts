import { request, type IncomingMessage } from "node:http";
import { z } from "zod";

const SERVICE = "/exa.language_server_pb.LanguageServerService/";
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_STREAM_HANDSHAKE_TIMEOUT_MS = 90_000;
const ErrorSchema = z.object({ code: z.string().optional(), message: z.string().optional() });
const EndSchema = z.object({ error: ErrorSchema.optional() });

export class AntigravityRpcError extends Error {
  constructor(
    readonly method: string,
    readonly status: number | null,
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`Antigravity ${method}: ${message}`, options);
    this.name = "AntigravityRpcError";
  }
}

export interface NativeRequest<T> {
  method: string;
  body: unknown;
  schema: z.ZodType<T>;
  signal?: AbortSignal;
  /** Wall-clock timeout in milliseconds; pass `null` to disable the fixed timer and rely on signals. */
  timeoutMs?: number | null;
}

export class AntigravityRpc {
  constructor(private readonly options: { port: number; token: string; signal: AbortSignal }) {}

  private async open(input: {
    method: string;
    body: unknown;
    streaming: boolean;
    signal: AbortSignal;
  }): Promise<IncomingMessage> {
    input.signal.throwIfAborted();
    const json = Buffer.from(JSON.stringify(input.body));
    const body = input.streaming ? Buffer.concat([Buffer.alloc(5), json]) : json;
    if (input.streaming) body.writeUInt32BE(json.length, 1);
    return await new Promise<IncomingMessage>((resolve, reject) => {
      // The Hub is an owned loopback process, independent of cloud proxy settings.
      const req = request(
        {
          hostname: "127.0.0.1",
          port: this.options.port,
          path: SERVICE + input.method,
          method: "POST",
          agent: false,
          signal: input.signal,
          headers: {
            "Content-Type": input.streaming ? "application/connect+json" : "application/json",
            "Content-Length": body.length,
            "Connect-Protocol-Version": "1",
            "x-codeium-csrf-token": this.options.token,
          },
        },
        resolve,
      );
      req.once("error", reject);
      req.end(body);
    });
  }

  async call<T>(input: NativeRequest<T>): Promise<T> {
    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs === null ? null : (input.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    const deadline = timeoutMs === null ? null : new AbortController();
    const timer =
      deadline === null || timeoutMs === null
        ? null
        : setTimeout(() => {
            const elapsedMs = Date.now() - startedAt;
            deadline.abort(
              new DOMException(
                `Native RPC timed out after ${elapsedMs}ms (limit ${timeoutMs}ms)`,
                "TimeoutError",
              ),
            );
          }, timeoutMs);
    timer?.unref?.();
    const signals: AbortSignal[] = [this.options.signal];
    if (deadline) signals.push(deadline.signal);
    if (input.signal) signals.push(input.signal);
    const signal = AbortSignal.any(signals);
    let response: IncomingMessage | undefined;
    try {
      response = await this.open({ ...input, streaming: false, signal });
      const data = await readBody(response);
      if (response.statusCode !== 200) throw responseError(input.method, response, data);
      return input.schema.parse(JSON.parse(data.toString("utf8")));
    } catch (error) {
      throw requestError(input.method, signal, error);
    } finally {
      if (timer !== null) clearTimeout(timer);
      response?.destroy();
    }
  }

  async *stream<T>(input: NativeRequest<T>): AsyncGenerator<T> {
    const startedAt = Date.now();
    const canceled = new AbortController();
    const signal = AbortSignal.any([
      this.options.signal,
      canceled.signal,
      ...(input.signal ? [input.signal] : []),
    ]);
    // Only the handshake has a deadline; an idle native subscription can remain silent.
    const handshakeTimeoutMs =
      input.timeoutMs === null ? null : (input.timeoutMs ?? DEFAULT_STREAM_HANDSHAKE_TIMEOUT_MS);
    const timer =
      handshakeTimeoutMs === null
        ? null
        : setTimeout(() => {
            const elapsedMs = Date.now() - startedAt;
            canceled.abort(
              new DOMException(
                `Native stream handshake timed out after ${elapsedMs}ms (limit ${handshakeTimeoutMs}ms)`,
                "TimeoutError",
              ),
            );
          }, handshakeTimeoutMs);
    timer?.unref?.();
    let response: IncomingMessage | undefined;
    const abortResponse = () => {
      response?.destroy();
    };
    signal.addEventListener("abort", abortResponse, { once: true });
    try {
      response = await this.open({ ...input, streaming: true, signal });
      if (timer !== null) clearTimeout(timer);
      if (signal.aborted) {
        response.destroy();
        signal.throwIfAborted();
      }
      if (response.statusCode !== 200) {
        throw responseError(input.method, response, await readBody(response));
      }
      const frames = new ConnectFrameBuffer();
      for await (const chunk of response) {
        if (!Buffer.isBuffer(chunk))
          throw new Error("Antigravity returned a non-binary stream chunk");
        frames.push(chunk);
        for (let frame = frames.shiftFrame(); frame !== null; frame = frames.shiftFrame()) {
          const value: unknown = JSON.parse(frame.payload.toString("utf8"));
          if (frame.flags === 2) {
            validateEndFrame(input.method, value);
            return;
          }
          if (frame.flags !== 0)
            throw new Error(`Unsupported Antigravity Connect frame flags: ${frame.flags}`);
          yield input.schema.parse(value);
        }
      }
      throw new Error(
        frames.length
          ? "Truncated Antigravity Connect frame"
          : "Antigravity stream ended without a terminal frame",
      );
    } catch (error) {
      throw requestError(input.method, signal, error);
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener("abort", abortResponse);
      canceled.abort();
      response?.destroy();
    }
  }
}

class ConnectFrameBuffer {
  private chunks: Buffer[] = [];
  private headIndex = 0;
  private offset = 0;
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  shiftFrame(): { flags: number; payload: Buffer } | null {
    const header = this.peekHeader();
    if (!header) return null;
    if (header.size > MAX_FRAME_BYTES) throw new Error("Antigravity response frame exceeds 64 MiB");
    if (this.totalBytes < header.size + 5) return null;
    this.consume(5);
    return { flags: header.flags, payload: this.consume(header.size) };
  }

  private peekHeader(): { flags: number; size: number } | null {
    if (this.totalBytes < 5) return null;
    const first = this.chunks[this.headIndex]!;
    if (first.length - this.offset >= 5) {
      return {
        flags: first[this.offset]!,
        size: first.readUInt32BE(this.offset + 1),
      };
    }
    const header = Buffer.allocUnsafe(5);
    let copied = 0;
    let index = this.headIndex;
    let pos = this.offset;
    while (copied < 5) {
      const chunk = this.chunks[index]!;
      const take = Math.min(5 - copied, chunk.length - pos);
      chunk.copy(header, copied, pos, pos + take);
      copied += take;
      index += 1;
      pos = 0;
    }
    return { flags: header[0]!, size: header.readUInt32BE(1) };
  }

  private consume(byteCount: number): Buffer {
    if (byteCount === 0) return Buffer.alloc(0);
    const first = this.chunks[this.headIndex]!;
    const available = first.length - this.offset;
    if (byteCount <= available) {
      const slice = first.subarray(this.offset, this.offset + byteCount);
      this.offset += byteCount;
      this.totalBytes -= byteCount;
      if (this.offset === first.length) this.advanceHead();
      return slice;
    }
    const out = Buffer.allocUnsafe(byteCount);
    let copied = 0;
    while (copied < byteCount) {
      const head = this.chunks[this.headIndex]!;
      const avail = head.length - this.offset;
      const take = Math.min(byteCount - copied, avail);
      head.copy(out, copied, this.offset, this.offset + take);
      copied += take;
      this.offset += take;
      this.totalBytes -= take;
      if (this.offset === head.length) this.advanceHead();
    }
    return out;
  }

  private advanceHead(): void {
    this.chunks[this.headIndex] = Buffer.alloc(0);
    this.headIndex += 1;
    this.offset = 0;
    if (this.headIndex === this.chunks.length) {
      this.chunks = [];
      this.headIndex = 0;
    } else if (this.headIndex >= 64 && this.headIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }
}

function requestError(method: string, signal: AbortSignal, error: unknown): unknown {
  if (!signal.aborted) return error;
  const reason: unknown = signal.reason;
  const timedOut = reason instanceof Error && reason.name === "TimeoutError";
  return new AntigravityRpcError(
    method,
    null,
    timedOut ? "deadline_exceeded" : "cancelled",
    reason instanceof Error ? reason.message : "Request cancelled",
    { cause: error },
  );
}

function validateEndFrame(method: string, value: unknown): void {
  const end = EndSchema.parse(value);
  if (end.error)
    throw new AntigravityRpcError(
      method,
      200,
      end.error.code ?? "unknown",
      end.error.message ?? "Stream failed",
    );
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Antigravity returned a non-binary response");
    size += chunk.length;
    if (size > MAX_FRAME_BYTES) throw new Error("Antigravity response exceeds 64 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function responseError(
  method: string,
  response: IncomingMessage,
  data: Buffer,
): AntigravityRpcError {
  let error: z.infer<typeof ErrorSchema> = {};
  try {
    error = ErrorSchema.parse(JSON.parse(data.toString("utf8")));
  } catch {
    /* HTTP errors can be plain text. */
  }
  return new AntigravityRpcError(
    method,
    response.statusCode ?? null,
    error.code ?? "http_error",
    error.message ?? `HTTP ${response.statusCode}`,
  );
}
