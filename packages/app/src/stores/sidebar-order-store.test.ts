import { beforeEach, describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  computeSidebarOrderUpdates,
  type SidebarProjectEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import {
  createSidebarOrderPersistStorage,
  migrateSidebarOrderState,
  SIDEBAR_ORDER_STORAGE_KEY,
  SIDEBAR_ORDER_STORE_VERSION,
  useSidebarOrderStore,
} from "./sidebar-order-store";

describe("migrateSidebarOrderState", () => {
  it("preserves legacy workspace ordering across hosts", () => {
    const migrated = migrateSidebarOrderState({
      projectOrderByServerId: {
        "host-a": ["project-a"],
        "host-b": ["project-a"],
      },
      workspaceOrderByServerAndProject: {
        "host-a::project-a": ["main", "feature"],
        "host-b::project-a": ["main"],
      },
    });

    expect(migrated).toEqual({
      projectOrder: ["project-a"],
      pinnedWorkspaceOrder: [],
      workspaceOrderByProject: { "project-a": ["host-a:main", "host-a:feature", "host-b:main"] },
    });
  });

  it("deduplicates pinned workspace order without rewriting identities", () => {
    const migrated = migrateSidebarOrderState({
      pinnedWorkspaceOrder: ["host-a:one", "host-a:one", "", "host-b:two"],
    });

    expect(migrated.pinnedWorkspaceOrder).toEqual(["host-a:one", "host-b:two"]);
  });
});

// A directory whose name ends in a space produces a view key that ends in a
// space. Trimming it on write used to make the sidebar's reconcile effect loop
// forever, crashing the app with React error #185 (see #4880).
describe("sidebar order keys that end in whitespace", () => {
  const PROJECT_KEY = "host:srv-1:/home/u/Reklamation ";

  beforeEach(() => {
    useSidebarOrderStore.setState({
      projectOrder: [],
      pinnedWorkspaceOrder: [],
    });
  });

  it("stores a project key exactly as given", () => {
    useSidebarOrderStore.getState().setProjectOrder([PROJECT_KEY]);

    expect(useSidebarOrderStore.getState().projectOrder).toEqual([PROJECT_KEY]);
  });

  it("settles the sidebar order reconcile instead of rewriting it forever", () => {
    const projects: SidebarProjectEntry[] = [
      {
        viewKey: PROJECT_KEY,
        projectName: "Reklamation ",
        projectKind: "non_git",
        iconWorkingDir: "/home/u/Reklamation ",
        hosts: [],
        workspaces: [],
      },
    ];
    const runPass = () =>
      computeSidebarOrderUpdates({
        projects,
        persistedProjectOrder: useSidebarOrderStore.getState().projectOrder,
      });

    // First pass adds the newly visible project.
    const first = runPass();
    expect(first.projectOrder).toEqual([PROJECT_KEY]);
    useSidebarOrderStore.getState().setProjectOrder(first.projectOrder ?? []);

    // Second pass must find nothing left to do; otherwise the effect that
    // applies these updates re-runs on every render.
    expect(runPass().projectOrder).toBeNull();
  });

  it("still trims legacy keys when migrating per-host persisted state", () => {
    const migrated = migrateSidebarOrderState({
      projectOrderByServerId: { host: [" host-a:one ", "host-a:one"] },
    });

    expect(migrated.projectOrder).toEqual(["host-a:one"]);
  });
});

it("preserves project, pinned and ordinary workspace order", () => {
  expect(
    migrateSidebarOrderState({
      projectOrder: ["b", "a"],
      pinnedWorkspaceOrder: ["h:y", "h:x"],
      workspaceOrderByProject: { a: ["h:old", "h:new"] },
    }),
  ).toEqual({
    projectOrder: ["b", "a"],
    pinnedWorkspaceOrder: ["h:y", "h:x"],
    workspaceOrderByProject: { a: ["h:old", "h:new"] },
  });
});

it("preserves whitespace in current project and pin identities during upgrade", () => {
  expect(
    migrateSidebarOrderState({
      projectOrder: ["project "],
      pinnedWorkspaceOrder: ["host:workspace "],
      workspaceOrderByProject: {},
    }),
  ).toEqual({
    projectOrder: ["project "],
    pinnedWorkspaceOrder: ["host:workspace "],
    workspaceOrderByProject: {},
  });
});

it("retains a pre-beta manual order when upgrading", () => {
  expect(
    migrateSidebarOrderState({
      projectOrder: ["project"],
      pinnedWorkspaceOrder: [],
      workspaceOrderByProject: { project: ["host:b", "host:a"] },
    }),
  ).toEqual({
    projectOrder: ["project"],
    pinnedWorkspaceOrder: [],
    workspaceOrderByProject: { project: ["host:b", "host:a"] },
  });
});

it("starts with an empty manual order for beta users whose order was discarded", () => {
  expect(migrateSidebarOrderState({ projectOrder: ["p"], pinnedWorkspaceOrder: ["h:a"] })).toEqual({
    projectOrder: ["p"],
    pinnedWorkspaceOrder: ["h:a"],
    workspaceOrderByProject: {},
  });
});
it("preserves spaces in saved workspace scopes and identities", () => {
  expect(
    migrateSidebarOrderState({ workspaceOrderByProject: { "project ": ["host:b ", "host:a "] } })
      .workspaceOrderByProject,
  ).toEqual({ "project ": ["host:b ", "host:a "] });
});

describe("sidebar order persistence storage", () => {
  function createMemoryStorage(): StateStorage & { values: Map<string, string> } {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (name) => values.get(name) ?? null,
      setItem: (name, value) => {
        values.set(name, value);
      },
      removeItem: (name) => {
        values.delete(name);
      },
    };
  }

  it("reloads persisted v3 order and accepts subsequent writes across restarts", async () => {
    const backing = createMemoryStorage();
    const firstSession = createSidebarOrderPersistStorage(backing);
    const saved = {
      state: {
        projectOrder: ["project-b", "project-a"],
        pinnedWorkspaceOrder: ["host-a:pin-2", "host-a:pin-1"],
        workspaceOrderByProject: { "project-a": ["host-a:two", "host-a:one"] },
      },
      version: SIDEBAR_ORDER_STORE_VERSION,
    };

    await firstSession.setItem(SIDEBAR_ORDER_STORAGE_KEY, saved);

    const restartedSession = createSidebarOrderPersistStorage(backing);
    await expect(restartedSession.getItem(SIDEBAR_ORDER_STORAGE_KEY)).resolves.toEqual(saved);

    const updated = {
      state: {
        ...saved.state,
        projectOrder: ["project-a", "project-b"],
      },
      version: SIDEBAR_ORDER_STORE_VERSION,
    };
    await restartedSession.setItem(SIDEBAR_ORDER_STORAGE_KEY, updated);

    const thirdSession = createSidebarOrderPersistStorage(backing);
    await expect(thirdSession.getItem(SIDEBAR_ORDER_STORAGE_KEY)).resolves.toEqual(updated);
  });

  it("migrates legacy v1 order to the current store version without losing data", async () => {
    const backing = createMemoryStorage();
    backing.values.set(
      SIDEBAR_ORDER_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: {
          projectOrder: ["project-b", "project-a"],
          pinnedWorkspaceOrder: ["host-a:pin"],
          workspaceOrderByProject: { "project-a": ["host-a:two", "host-a:one"] },
        },
      }),
    );

    const storage = createSidebarOrderPersistStorage(backing);
    await expect(storage.getItem(SIDEBAR_ORDER_STORAGE_KEY)).resolves.toEqual({
      version: SIDEBAR_ORDER_STORE_VERSION,
      state: {
        projectOrder: ["project-b", "project-a"],
        pinnedWorkspaceOrder: ["host-a:pin"],
        workspaceOrderByProject: { "project-a": ["host-a:two", "host-a:one"] },
      },
    });
  });

  it("retains future-version order without overwriting it", async () => {
    const backing = createMemoryStorage();
    const futurePayload = JSON.stringify({
      version: SIDEBAR_ORDER_STORE_VERSION + 1,
      state: { projectOrder: ["future-project"] },
    });
    backing.values.set(SIDEBAR_ORDER_STORAGE_KEY, futurePayload);

    const storage = createSidebarOrderPersistStorage(backing);
    await expect(storage.getItem(SIDEBAR_ORDER_STORAGE_KEY)).rejects.toThrow(
      "needs a newer client",
    );
    await expect(
      storage.setItem(SIDEBAR_ORDER_STORAGE_KEY, {
        version: SIDEBAR_ORDER_STORE_VERSION,
        state: { projectOrder: ["fallback"] },
      }),
    ).rejects.toThrow("Cannot overwrite unreadable saved");
    expect(backing.values.get(SIDEBAR_ORDER_STORAGE_KEY)).toBe(futurePayload);
  });
});
