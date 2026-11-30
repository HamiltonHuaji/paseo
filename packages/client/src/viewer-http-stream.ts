import {
  encodeViewerHttpFrame,
  ViewerHttpOpcode,
  VIEWER_HTTP_WINDOW_BYTES,
  type ViewerHttpFrame,
  viewerHttpCreditPayload,
} from "@getpaseo/protocol/binary-frames/index";

export interface ViewerHttpHandlers {
  onData(data: Uint8Array): void;
  onEnd(): void;
  onReset(): void;
}

export class ViewerHttpStream {
  private handlers: ViewerHttpHandlers | null = null;
  private closed = false;
  private terminal: "end" | "reset" | null = null;
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;

  constructor(
    readonly id: string,
    private readonly send: (frame: Uint8Array) => void,
    private readonly onClosed: () => void,
  ) {
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  whenClosed(): Promise<void> {
    return this.closedPromise;
  }

  setHandlers(handlers: ViewerHttpHandlers): void {
    // Empty responses can end before the HTTP adapter installs its handlers.
    if (this.closed) {
      if (this.terminal === "end") handlers.onEnd();
      else if (this.terminal === "reset") handlers.onReset();
      return;
    }
    this.handlers = handlers;
    this.grant(VIEWER_HTTP_WINDOW_BYTES);
  }

  consumed(bytes: number): void {
    if (!this.closed && bytes > 0) this.grant(bytes);
  }

  cancel(): void {
    if (this.closed) return;
    try {
      this.control(ViewerHttpOpcode.Reset);
    } finally {
      this.finish();
    }
  }

  abort(): void {
    if (this.closed) return;
    this.terminal = "reset";
    this.finish();
    this.handlers?.onReset();
  }

  handleFrame(frame: ViewerHttpFrame): void {
    if (this.closed) return;
    if (frame.opcode === ViewerHttpOpcode.Data) {
      this.handlers?.onData(frame.payload);
    } else if (frame.opcode === ViewerHttpOpcode.End) {
      this.terminal = "end";
      this.finish();
      this.handlers?.onEnd();
    } else if (frame.opcode === ViewerHttpOpcode.Reset) {
      this.abort();
    }
  }

  private control(opcode: ViewerHttpOpcode): void {
    if (this.closed) return;
    this.send(encodeViewerHttpFrame({ opcode, requestId: this.id }));
  }

  private grant(bytes: number): void {
    this.send(
      encodeViewerHttpFrame({
        opcode: ViewerHttpOpcode.Credit,
        requestId: this.id,
        payload: viewerHttpCreditPayload(bytes),
      }),
    );
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    this.resolveClosed();
  }
}
