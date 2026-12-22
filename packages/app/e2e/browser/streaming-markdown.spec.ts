import { expect, test } from "../support/fixtures";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import {
  fillComposerDraft,
  expectComposerDraft,
  submitMessageWithButton,
} from "../support/helpers/composer";
import {
  withAcpStreamingMarkdown,
  requestAcpMarkdown,
  expectAcpMarkdown,
  reloadAcpMarkdown,
} from "../support/helpers/acp-streaming-markdown";
import {
  expectFinishedMarkdown,
  expectReloadedMarkdown,
  expectUnfinishedBold,
  expectUnfinishedLink,
  requestStreamingMarkdown,
  withStreamingMarkdown,
} from "../support/helpers/streaming-markdown";

test("formats unfinished Markdown while streaming and preserves the completed rendering", async ({
  page,
}, testInfo) => {
  await withStreamingMarkdown(page, testInfo, async (agent) => {
    await requestStreamingMarkdown(agent);
    await expectUnfinishedBold(page);
    await expectUnfinishedLink(page, agent, testInfo);
    await expectFinishedMarkdown(page, agent, testInfo);
    await expectReloadedMarkdown(page);
  });
});

for (const width of [1100, 390]) {
  test(`ACP plugin chunks preserve Markdown and separate turns at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await withAcpStreamingMarkdown(page, async (agent) => {
      await requestAcpMarkdown(agent);
      await expectAcpMarkdown(page, 1);
      await requestAcpMarkdown(agent);
      await expectAcpMarkdown(page, 2);
      await reloadAcpMarkdown(page, testInfo);
    });
  });
}

test("Visualize keeps selections in the chat across fullscreen and history reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const workspace = await seedWorkspace({ repoPrefix: "inline-visualization-" });
  try {
    const file = path.join(workspace.repoPath, "chart.html");
    const reference =
      "\ue200visualize\ue202" +
      JSON.stringify({ path: file, title: "Scenario", mode: "wide" }) +
      "\ue201";
    const agent = await workspace.client.createAgent({
      provider: "mock",
      modeId: "load-test",
      model: "e2e-fast-stream",
      title: "Interactive chart",
      workspaceId: workspace.workspaceId,
      cwd: workspace.repoPath,
      featureValues: {
        mockStreamingAssistantResponse: "First paragraph.\n\n" + reference + "\n\nLast paragraph.",
        mockStreamingAssistantIntervalMs: 10,
      },
    });
    const gate = await gateNextAgentMessage(page);
    await openAgentRoute(page, { agentId: agent.id, workspaceId: workspace.workspaceId });
    await workspace.client.sendAgentMessage(agent.id, "Show the chart");
    await workspace.client.waitForFinish(agent.id, 30000);
    await expect(page.getByText("Could not display Scenario")).toBeVisible({ timeout: 30000 });
    await writeFile(
      file,
      `<div style="min-height:120px"><button id="toggle">Switch</button>
      <button id="ask">Explain</button><output></output>
      <a href="https://example.org/notes">Notes</a></div>
      <script>
        const api=window.openai;
        const output=document.querySelector("output");
        output.textContent=api.widgetState?.modelContent.n??0;
        document.querySelector("#toggle").onclick=async()=>{
          const n=Number(output.textContent)+1;
          await api.setWidgetState({modelContent:{n},privateContent:"local-only"});
          output.textContent=n;
        };
        document.querySelector("#ask").onclick=()=>api.sendFollowUpMessage({prompt:"Explain this choice",title:"Details"});
      </script>`,
    );
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    const frame = page.frameLocator('iframe[title="Scenario"]');
    const output = frame.locator("output");
    await expect(output).toHaveText("0");
    const link = page.waitForEvent("dialog", { timeout: 5000 }).then(async (dialog) => {
      await dialog.dismiss();
      return dialog.message();
    });
    await frame.getByText("Notes").click();
    expect(await link).toContain("https://example.org/notes");
    await frame.getByText("Switch").click();
    await expect(output).toHaveText("1");
    const pill = page.getByTestId("composer-visualization-attachment-pill");
    await expect(pill).toBeVisible();
    await page.getByTestId("visualization-fullscreen").click();
    await expect(output).toHaveText("1");
    await frame.getByText("Switch").click();
    await expect(output).toHaveText("2");
    await page.getByTestId("visualization-fullscreen").click();
    await expect(output).toHaveText("2");
    expect(gate.requestCount()).toBe(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(output).toHaveText("2", { timeout: 30000 });
    await page.getByRole("button", { name: "Attach current selection" }).click();
    await expect(pill).toBeVisible();
    await pill.click();
    const preview = page.getByText('"modelContent":{"n":2}', { exact: false });
    await expect(preview).toBeVisible();
    await expect(preview).not.toContainText("local-only");
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    await page.getByRole("button", { name: "Remove visualization selection" }).click();
    await expect(pill).toHaveCount(0);
    await fillComposerDraft(page, "Do not replace this draft");
    await frame.getByText("Switch").click();
    await expect(output).toHaveText("3");
    await expect(pill).toBeVisible();
    await testInfo.attach("visualization-inline", {
      body: await page.screenshot({ path: testInfo.outputPath("visualization.png") }),
      contentType: "image/png",
    });
    page.once("dialog", async (dialog) => {
      await dialog.dismiss();
    });
    await frame.getByText("Explain").click();
    expect(gate.requestCount()).toBe(0);
    page.once("dialog", async (dialog) => {
      await dialog.accept();
    });
    await frame.getByText("Explain").click();
    const request = await gate.waitForRequest();
    expect(request.agentId).toBe(agent.id);
    expect(request.text).toBe("Explain this choice");
    expect(JSON.stringify(request.attachments)).not.toContain("local-only");
    expect(request.attachments).toMatchObject([
      { type: "text", text: expect.stringContaining('"n":3') },
    ]);
    gate.accept();
    await expect(pill).toHaveCount(0);
    await expectComposerDraft(page, "Do not replace this draft");
    const newest = page.locator('iframe[title="Scenario"]').last().contentFrame();
    await expect(newest.locator("output")).toHaveText("0");
    await newest.getByText("Switch").click();
    await expect(newest.locator("output")).toHaveText("1");
    await expect(pill).toBeVisible();
    await submitMessageWithButton(page, "What changed?");
    const next = await gate.waitForRequest(2);
    expect(next.text).toBe("What changed?");
    expect(next.attachments).toMatchObject([
      { type: "text", text: expect.stringContaining('"n":1') },
    ]);
    expect(JSON.stringify(next.attachments)).not.toContain("local-only");
    gate.accept(1);
    await expect(pill).toHaveCount(0);
  } finally {
    await workspace.cleanup();
  }
});
