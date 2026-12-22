import { SessionDelivery } from "../owned-subscriptions/index.js";
import { describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import {
  DaemonSelfUpdateInProgressError,
  type DaemonSelfUpdateInput,
  type DaemonSelfUpdater,
} from "./daemon-self-updater.js";
import {
  DaemonSelfUpdateSessionController,
  type DaemonSelfUpdateSessionControllerOptions,
} from "./daemon-self-update-session-controller.js";

const updateControls = {
  getStatus: () => null,
  getDownloadedPackage: async () => null,
  download: () => {
    throw new Error("Unexpected download");
  },
  cancel: async () => null,
  transfer: async () => {
    throw new Error("Unexpected upload");
  },
};

type TestUpdater = Pick<DaemonSelfUpdater, "update"> & Partial<Pick<DaemonSelfUpdater, "download">>;
type RestartIntent = Parameters<DaemonSelfUpdateSessionControllerOptions["emitLifecycleIntent"]>[0];

interface ControllerHarness {
  controller: DaemonSelfUpdateSessionController;
  emitted: SessionOutboundMessage[];
  restartIntents: RestartIntent[];
}

function createController(input: {
  updater: TestUpdater;
  daemonVersion?: string | null;
  desktopManaged?: boolean;
}): ControllerHarness {
  const emitted: SessionOutboundMessage[] = [];
  const restartIntents: RestartIntent[] = [];
  const controller = new DaemonSelfUpdateSessionController({
    clientId: "client-1",
    daemonVersion: input.daemonVersion ?? "0.1.15",
    desktopManaged: input.desktopManaged,
    emit: (msg) => {
      emitted.push(msg);
    },
    emitLifecycleIntent: (intent) => {
      restartIntents.push(intent);
    },
    sessionLogger: createTestLogger(),
    updater: { ...updateControls, ...input.updater },
  });

  return { controller, emitted, restartIntents };
}

const updateRequest: SessionInboundMessage = {
  type: "daemon.update.request",
  requestId: "update-1",
};

describe("DaemonSelfUpdateSessionController", () => {
  test("returns undefined synchronously for messages owned by another subsystem", () => {
    const updater: TestUpdater = {
      async update() {
        throw new Error("update should not run");
      },
    };
    const { controller, emitted, restartIntents } = createController({ updater });
    const message: SessionInboundMessage = {
      type: "daemon.get_status.request",
      requestId: "status-1",
    };

    const result = controller.dispatch(message);

    expect(result).toBeUndefined();
    expect(emitted).toEqual([]);
    expect(restartIntents).toEqual([]);
  });

  test("emits progress, response, and restart lifecycle intent after a successful update", async () => {
    let updateInput: DaemonSelfUpdateInput | null = null;
    const updater: TestUpdater = {
      async update(input) {
        updateInput = input;
        input.onProgress("starting");
        input.onProgress("installing");
        return { success: true, error: null, newVersion: "0.1.96" };
      },
    };
    const { controller, emitted, restartIntents } = createController({ updater });

    await controller.dispatch(updateRequest);

    expect(updateInput?.daemonVersion).toBe("0.1.15");
    expect(updateInput?.desktopManaged).toBe(false);
    expect(emitted).toEqual([
      {
        type: "daemon.update.progress",
        payload: {
          requestId: "update-1",
          phase: "starting",
        },
      },
      {
        type: "daemon.update.progress",
        payload: {
          requestId: "update-1",
          phase: "installing",
        },
      },
      {
        type: "daemon.update.response",
        payload: {
          requestId: "update-1",
          success: true,
          error: null,
          previousVersion: "0.1.15",
          newVersion: "0.1.96",
        },
      },
    ]);
    expect(restartIntents).toEqual([
      {
        type: "restart",
        clientId: "client-1",
        requestId: "update-1",
        reason: "daemon_update",
        keepTerminals: true,
      },
    ]);
  });

  test("emits a failed response without restart lifecycle intent", async () => {
    let updateInput: DaemonSelfUpdateInput | null = null;
    const updater: TestUpdater = {
      async update(input) {
        updateInput = input;
        return { success: false, error: "not an npm global install", newVersion: null };
      },
    };
    const { controller, emitted, restartIntents } = createController({
      updater,
      desktopManaged: true,
    });

    await controller.dispatch(updateRequest);

    expect(updateInput?.desktopManaged).toBe(true);
    expect(emitted).toEqual([
      {
        type: "daemon.update.response",
        payload: {
          requestId: "update-1",
          success: false,
          error: "not an npm global install",
          previousVersion: "0.1.15",
          newVersion: null,
        },
      },
    ]);
    expect(restartIntents).toEqual([]);
  });

  test("maps concurrent updates to rpc_error", async () => {
    const updater: TestUpdater = {
      async update() {
        throw new DaemonSelfUpdateInProgressError();
      },
    };
    const { controller, emitted, restartIntents } = createController({ updater });

    await controller.dispatch(updateRequest);

    expect(emitted).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "update-1",
          requestType: "daemon.update.request",
          error: "An update is already in progress",
          code: "already_updating",
        },
      },
    ]);
    expect(restartIntents).toEqual([]);
  });
});

test("self-update progress is request-owned through the final delivery boundary", async () => {
  const source = {},
    sibling = {};
  const frames: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((socket, message) => {
    expect(socket).toBe(source);
    expect(delivery.permits(source, message)).toBe(true);
    expect(delivery.permits(sibling, message)).toBe(false);
    frames.push(message);
  });
  delivery.attach(source, true);
  delivery.attach(sibling, true);
  let lateProgress: (() => void) | undefined;
  const controller = new DaemonSelfUpdateSessionController({
    clientId: "safe-update",
    daemonVersion: "0.8.0",
    sessionLogger: createTestLogger(),
    emit: (message) => {
      delivery.reply(message);
    },
    emitLifecycleIntent: () => {
      throw new Error("No restart is allowed in this test");
    },
    updater: {
      ...updateControls,
      async update(input) {
        input.onProgress("starting");
        await Promise.resolve();
        input.onProgress("installing");
        lateProgress = () => input.onProgress("starting");
        return { success: false, error: "Safe injected update stopped", newVersion: null };
      },
    },
  });
  await delivery.request(source, updateRequest, async () => {
    await controller.dispatch(updateRequest);
  });
  expect(frames.map((message) => message.type)).toEqual([
    "daemon.update.progress",
    "daemon.update.progress",
    "daemon.update.response",
  ]);
  lateProgress?.();
  expect(frames).toHaveLength(3);
});

test("a download request only starts a job and never requests restart", async () => {
  const metadata = { version: "0.18.1010", size: 10, sha256: "f".repeat(64) };
  const job = {
    id: "download",
    status: "running",
    phase: "downloading",
    downloadOnly: true,
    package: metadata,
    receivedBytes: 0,
    startedAt: 1,
    updatedAt: 1,
    output: "",
    error: null,
  } as const;
  const request = {
    type: "daemon.update.download.request",
    requestId: "dl",
    package: metadata,
  } as const;
  const updater = {
    async update(): Promise<never> {
      throw new Error("Unexpected installation");
    },
    download() {
      return job;
    },
  };
  const host = createController({ updater });
  await host.controller.dispatch(request);
  expect(host.emitted).toEqual([
    { type: "daemon.update.download.response", payload: { requestId: "dl", job } },
  ]);
  expect(host.restartIntents).toEqual([]);
  const desktop = createController({ updater, desktopManaged: true });
  await desktop.controller.dispatch(request);
  expect(desktop.emitted).toMatchObject([
    { type: "rpc_error", payload: { requestId: "dl", code: "update_failed" } },
  ]);
  expect(desktop.restartIntents).toEqual([]);
});
