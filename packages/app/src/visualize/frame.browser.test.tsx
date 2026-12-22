import React, { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { VisualizationFrame } from "./frame.web";
import { parseWidgetEvent, type WidgetEvent, type FrameProps } from "./bridge";
import { visualizationDocument } from "./document";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("runs an isolated visualization, restores state before scripts and acknowledges changes without sending a turn", async () => {
  const token = crypto.randomUUID();
  const events: WidgetEvent[] = [];
  const html = visualizationDocument({
    fragment: `<div style="height:210px"></div><script>
    (async()=>{
      const api=window.openai;
      const current=api.widgetState.modelContent;
      await api.sendFollowUpMessage({prompt:"Must not auto-send"});
      await api.setWidgetState({modelContent:current+1,privateContent:api.widgetState.privateContent});
      try{await api.setWidgetState({modelContent:"密".repeat(6000)})} catch {
        await api.setWidgetState(prev=>({modelContent:prev.modelContent+1}));
      }
    })();
  </script>`,
    initial: { modelContent: 1, privateContent: "</script><script>throw 1</script>" },
    kit: null,
    theme: "dark",
    token,
    native: false,
    online: false,
  });
  const onMessage = vi.fn<FrameProps["onMessage"]>((raw, reply) => {
    const event = parseWidgetEvent(raw, token);
    if (event) events.push(event);
    if (event?.type === "state") reply(event.id, true);
  });
  act(() => root.render(<VisualizationFrame html={html} title="Example" onMessage={onMessage} />));
  const frame = container.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  window.postMessage(JSON.stringify({ token, type: "follow", id: 2, prompt: "wrong source" }), "*");
  await expect.poll(() => events.filter((e) => e.type === "state").length).toBe(2);
  expect(frame.contentDocument).toBeNull();
  expect(events.filter((e) => e.type === "state")).toMatchObject([
    {
      interactive: false,
      state: { modelContent: 2, privateContent: "</script><script>throw 1</script>" },
    },
    { state: { modelContent: 3, privateContent: null } },
  ]);
  expect(events.some((e) => e.type === "height" && e.height >= 210)).toBe(true);
  expect(events.some((e) => e.type === "follow" || e.type === "error")).toBe(false);
});

it("flags a blocked chart dependency and skips the kit icon download when unused", async () => {
  const token = crypto.randomUUID();
  const html = visualizationDocument({
    fragment: '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>',
    initial: null,
    kit: {
      css: "",
      calendar: "",
      sources: "",
      template:
        '<!--__INLINE_VISUALIZATION_FRAGMENT__--><script id="codex-visualization-lucide" async src="https://unpkg.com/lucide.js"></script>',
    },
    theme: "light",
    token,
    native: false,
    online: false,
  });
  expect(html).not.toContain("codex-visualization-lucide");
  const events: WidgetEvent[] = [];
  const onMessage = vi.fn<FrameProps["onMessage"]>((raw) => {
    const event = parseWidgetEvent(raw, token);
    if (event) events.push(event);
  });
  act(() => root.render(<VisualizationFrame html={html} title="Chart" onMessage={onMessage} />));
  await expect.poll(() => events.some((e) => e.type === "network")).toBe(true);
});

it("rejects stale frames, oversized state and non-web links at the host boundary", () => {
  const token = crypto.randomUUID();
  const state = {
    type: "state",
    interactive: true,
    token,
    id: 1,
    state: { modelContent: "密".repeat(6000) },
  };
  expect(parseWidgetEvent(JSON.stringify(state), token)).toBeNull();
  expect(
    parseWidgetEvent(JSON.stringify({ token, type: "external", href: "file:///demo.html" }), token),
  ).toBeNull();
  expect(
    parseWidgetEvent(JSON.stringify({ token, type: "height", height: 120 }), "other"),
  ).toBeNull();
});
