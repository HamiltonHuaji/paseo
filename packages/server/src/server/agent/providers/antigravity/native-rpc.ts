import { request, type IncomingMessage } from "node:http";
import { z } from "zod";

const SERVICE = "/exa.language_server_pb.LanguageServerService/";
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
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
    const signals: AbortSignal[] = [this.options.signal];
    if (input.timeoutMs !== null) {
      signals.push(AbortSignal.timeout(input.timeoutMs ?? 30_000));
    }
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
      response?.destroy();
    }
  }

  async *stream<T>(input: NativeRequest<T>): AsyncGenerator<T> {
    const canceled = new AbortController();
    const signal = AbortSignal.any([
      this.options.signal,
      canceled.signal,
      ...(input.signal ? [input.signal] : []),
    ]);
    // Only the handshake has a deadline; an idle native subscription can remain silent.
    const timer = setTimeout(
      () => canceled.abort(new DOMException("Native stream handshake timed out", "TimeoutError")),
      input.timeoutMs ?? 30_000,
    );
    let response: IncomingMessage | undefined;
    try {
      response = await this.open({ ...input, streaming: true, signal });
      clearTimeout(timer);
      if (response.statusCode !== 200) {
        throw responseError(input.method, response, await readBody(response));
      }
      let pending = Buffer.alloc(0);
      for await (const chunk of response) {
        if (!Buffer.isBuffer(chunk))
          throw new Error("Antigravity returned a non-binary stream chunk");
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 5) {
          const flags = pending[0]!;
          const size = pending.readUInt32BE(1);
          if (size > MAX_FRAME_BYTES) throw new Error("Antigravity response frame exceeds 64 MiB");
          if (pending.length < size + 5) break;
          const value: unknown = JSON.parse(pending.subarray(5, size + 5).toString("utf8"));
          pending = pending.subarray(size + 5);
          if (flags === 2) {
            validateEndFrame(input.method, value);
            return;
          }
          if (flags !== 0) throw new Error(`Unsupported Antigravity Connect frame flags: ${flags}`);
          yield input.schema.parse(value);
        }
      }
      throw new Error(
        pending.length
          ? "Truncated Antigravity Connect frame"
          : "Antigravity stream ended without a terminal frame",
      );
    } catch (error) {
      throw requestError(input.method, signal, error);
    } finally {
      clearTimeout(timer);
      canceled.abort();
      response?.destroy();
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
