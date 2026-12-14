import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { page } from "vitest/browser";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links/provider";
import { useViewerLinkMenu } from "@/viewers/link-menu";
import { ensureViewerProxy } from "@/viewers/proxy";
import { openExternalUrl } from "@/utils/open-external-url";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { WEB_RENDERERS } from "./renderers.web";

vi.mock("@/desktop/browser/proxy", () => ({
  shouldRouteWorkspaceUrlToProxiedBrowser: () => false,
  readHostBrowserRouting: () => ({ kind: "remote", support: "supported" }),
}));
vi.mock("@/contexts/toast-context", () => import("@/contexts/toast-api-context"));
vi.mock("@/constants/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/platform")>()),
  getIsElectron: () => true,
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getHosts: () =>
      ["Host A", "Host B"].map((serverId) => ({
        serverId,
        password: serverId,
        connections: [
          { id: "relay", type: "relay", relayEndpoint: "relay.test", daemonPublicKeyB64: "key" },
        ],
      })),
    getSnapshot: () => ({ activeConnectionId: "relay", connectionStatus: "online" }),
    getClient: () => ({
      getLastServerInfoMessage: () => ({
        features: { viewerHttpProxy: true, networkTunnel: true },
        experimentViewer: { host: "127.0.0.1", port: 18901, scope: "loopback" },
      }),
      resolveDirectHttpUrl: () => null,
    }),
  }),
}));
vi.mock("@/viewers/proxy", () => ({
  canProxyViewers: () => true,
  ensureViewerProxy: vi.fn(async () => ({ origin: "http://127.0.0.1:23456" })),
}));
vi.mock("@/utils/open-external-url", () => ({ openExternalUrl: vi.fn(async () => {}) }));
vi.mock("@/utils/copy-to-clipboard", () => ({ copyToClipboard: vi.fn(async () => {}) }));

const Link = WEB_RENDERERS.link;
const LINK_TEXT = "src/index.ts";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function anchorPropsFor(url: string) {
  return { href: url };
}

function renderAnchor(link: { url: string; sourceType?: "markdown" | "text" | "inline-code" }) {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  const anchorProps = anchorPropsFor(link.url);
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Link link={link} anchorProps={anchorProps}>
          {LINK_TEXT}
        </Link>
      </QueryClientProvider>,
    ),
  );
  const anchor = container.querySelector("a");
  if (!anchor) {
    throw new Error("Expected a rendered link");
  }
  return anchor;
}

it("marks a link it recognized from a path for selection copy", () => {
  const anchor = renderAnchor({ url: LINK_TEXT, sourceType: "text" });
  expect(anchor.getAttribute("href")).toBe(LINK_TEXT);
  expect(anchor.getAttribute("data-paseo-markdown-recognized-link")).toBe("true");
});

it("leaves an authored link wrapped", () => {
  const anchor = renderAnchor({ url: "https://example.test/doc", sourceType: "markdown" });
  expect(anchor.hasAttribute("data-paseo-markdown-recognized-link")).toBe(false);
});

const viewerHref = "paseo://h/Host%20B/view/v2/a%2Fb/plot.html?run=1%2F2#plot";
const openTab = vi.fn();
function WorkspaceLinks({ href }: { href: string }) {
  const { showViewerMenu, menu } = useViewerLinkMenu({
    serverId: "Host A",
    onOpenBrowserUrl: openTab,
  });
  const link = React.useMemo(() => ({ url: href, sourceType: "markdown" as const }), [href]);
  if (!Link) throw new Error("Missing link renderer");
  const anchorProps = anchorPropsFor(href);
  return (
    <AssistantFileLinkResolverProvider serverId="Host A" onViewerMenu={showViewerMenu}>
      <AssistantFileLinkResolverProvider serverId="Host A" workspaceRoot="/project">
        <Link link={link} anchorProps={anchorProps}>
          Result
        </Link>
      </AssistantFileLinkResolverProvider>
      {menu}
    </AssistantFileLinkResolverProvider>
  );
}

async function rightClick(href: string) {
  await page.viewport(1280, 900);
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkspaceLinks href={href} />
      </QueryClientProvider>,
    ),
  );
  const anchor = container.querySelector("a");
  if (!anchor) throw new Error("Missing anchor");
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 128,
    clientY: 72,
  });
  act(() => {
    anchor.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

it("opens the remote workspace's own listener without a second viewer tunnel", async () => {
  expect(await rightClick("paseo://h/Host%20A/view/report.html?run=2#loss")).toBe(true);
  await page.getByTestId("viewer-link-open-in-app").click();
  await vi.waitFor(() =>
    expect(openTab).toHaveBeenCalledWith(
      "http://127.0.0.1:18901/view/report.html?run=2#loss",
      "host",
    ),
  );
  expect(ensureViewerProxy).not.toHaveBeenCalled();
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it("uses the viewer host from a nested chat link and opens the forwarded URL locally", async () => {
  expect(await rightClick(viewerHref)).toBe(true);
  expect(ensureViewerProxy).not.toHaveBeenCalled();
  await page.getByTestId("viewer-link-open-in-app").click();
  await vi.waitFor(() =>
    expect(openTab).toHaveBeenCalledWith(
      "http://127.0.0.1:23456/view/v2/a%2Fb/plot.html?run=1%2F2#plot",
      "local",
    ),
  );
  expect(ensureViewerProxy).toHaveBeenCalledWith({
    serverId: "Host B",
    connection: expect.objectContaining({ password: "Host B", type: "relay" }),
  });
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it("copies the original viewer link without opening a listener", async () => {
  expect(await rightClick(viewerHref)).toBe(true);
  await page.getByText("Copy link address").click();
  expect(copyToClipboard).toHaveBeenCalledWith(viewerHref);
  expect(ensureViewerProxy).not.toHaveBeenCalled();
});

it("leaves external opening available in the viewer menu", async () => {
  expect(await rightClick(viewerHref)).toBe(true);
  await page.getByText("Open in external browser").click();
  await vi.waitFor(() =>
    expect(openExternalUrl).toHaveBeenCalledWith(
      "http://127.0.0.1:23456/view/v2/a%2Fb/plot.html?run=1%2F2#plot",
    ),
  );
  expect(openTab).not.toHaveBeenCalled();
});

it.each(["/view/test.html", "https://example.org/", "paseo://h/A/agent/id"])(
  "keeps the default menu for %s",
  async (url) => {
    expect(await rightClick(url)).toBe(false);
    expect(document.querySelector('[data-testid="viewer-link-menu"]')).toBeNull();
  },
);
