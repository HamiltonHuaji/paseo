import { expect, test, type Page } from "../support/fixtures";
import { createMockIdleAgent } from "../support/helpers/archive-tab";
import { composerLocator, expectComposerDraft } from "../support/helpers/composer";
import { expectAgentTabActive } from "../support/helpers/launcher";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import {
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  openMobileAgentSidebarWithKeyboard,
} from "../support/helpers/sidebar";
import { switchWorkspaceViaSidebar } from "../support/helpers/workspace-ui";

const modifier = process.platform === "darwin" ? "Meta" : "Control";

async function pressFocusModeShortcut(page: Page) {
  await page.keyboard.press(`${modifier}+Shift+F`);
}

async function pressSettingsShortcut(page: Page) {
  await page.keyboard.press(`${modifier}+Comma`);
}

async function pressRightSidebarShortcut(page: Page) {
  await page.keyboard.press(`${modifier}+E`);
}

async function returnToWorkspace(page: Page, workspaceUrl: string) {
  await page.goto(workspaceUrl);
}

async function blurActiveElement(page: Page) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

function exitFocusModeButton(page: Page) {
  return page.getByRole("button", { name: "Exit focus mode" });
}

async function enterFocusMode(page: Page) {
  await blurActiveElement(page);
  await pressFocusModeShortcut(page);
  await expect(exitFocusModeButton(page)).toBeVisible();
}

test("boss key returns to the marked tab across workspaces and keeps both sidebars hidden", async ({
  page,
  withWorkspace,
  e2eWorkerClient,
}) => {
  test.setTimeout(120_000);
  const destination = await withWorkspace({ prefix: "boss-key-target-" });
  const source = await withWorkspace({ prefix: "boss-key-source-" });
  const marked = await createMockIdleAgent(e2eWorkerClient, {
    cwd: destination.repoPath,
    workspaceId: destination.workspaceId,
    title: "Review",
  });
  const sibling = await createMockIdleAgent(e2eWorkerClient, {
    cwd: destination.repoPath,
    workspaceId: destination.workspaceId,
    title: "Other",
  });
  const other = await createMockIdleAgent(e2eWorkerClient, {
    cwd: source.repoPath,
    workspaceId: source.workspaceId,
    title: "Review",
  });
  await page.setViewportSize({ width: 1520, height: 920 });
  await openAgentRoute(page, { workspaceId: destination.workspaceId, agentId: marked.id });
  await expectAgentTabActive(page, marked.id);
  const markedTab = page.getByTestId(`workspace-tab-agent_${marked.id}`).filter({ visible: true });
  const siblingTab = page
    .getByTestId(`workspace-tab-agent_${sibling.id}`)
    .filter({ visible: true });
  await siblingTab.click();
  await expectAgentTabActive(page, sibling.id);
  await markedTab.click({ button: "right" });
  const action = page.getByTestId(`workspace-tab-context-agent_${marked.id}-boss-key`);
  await expect(action).toContainText("Set boss key target");
  await action.click();
  await expect(page.getByText("Boss key target set", { exact: true })).toBeVisible();
  await pressRightSidebarShortcut(page);
  const explorer = page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
  await expect(explorer).toBeVisible();

  // A fresh page also exercises restoring the mark without a mounted destination.
  await openAgentRoute(page, { workspaceId: source.workspaceId, agentId: other.id });
  await expectAgentTabActive(page, other.id);
  await composerLocator(page).fill("Unsent draft");
  await page.keyboard.press("F8");
  await expectAgentTabActive(page, marked.id);
  await expect(exitFocusModeButton(page)).toBeVisible();
  await expect(page.getByTestId("sidebar-settings")).toBeHidden();
  await expect(explorer).toHaveCount(0);
  await expectComposerDraft(page, "");
  await siblingTab.click();
  await page.keyboard.press("F8");
  await expectAgentTabActive(page, marked.id);
  await expect(exitFocusModeButton(page)).toBeVisible();
  await exitFocusModeButton(page).click();
  await expect(explorer).toBeVisible();
  await markedTab.click({ button: "right" });
  await expect(action).toContainText("Clear boss key target");
  await action.click();
  await expect(page.getByText("Boss key target cleared", { exact: true })).toBeVisible();
  await siblingTab.click();
  await page.keyboard.press("F8");
  await expectAgentTabActive(page, sibling.id);
  await expect(exitFocusModeButton(page)).toHaveCount(0);
  await switchWorkspaceViaSidebar({
    page,
    serverId: getServerId(),
    workspaceId: source.workspaceId,
  });
  await expectComposerDraft(page, "Unsent draft");
});

test("the rebound boss key follows a replacement mark from the vertical tab menu", async ({
  page,
  withWorkspace,
  e2eWorkerClient,
}) => {
  const workspace = await withWorkspace({ prefix: "boss-key-rail-" });
  const location = { cwd: workspace.repoPath, workspaceId: workspace.workspaceId };
  const first = await createMockIdleAgent(e2eWorkerClient, { ...location, title: "First" });
  const second = await createMockIdleAgent(e2eWorkerClient, { ...location, title: "Second" });
  await page.addInitScript(() => {
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ workspaceTabPlacement: "left" }));
    localStorage.setItem(
      "@paseo:keyboard-shortcut-overrides",
      JSON.stringify({ "boss-key": "F9" }),
    );
  });
  await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: first.id });
  await expectAgentTabActive(page, first.id);
  const rail = page.getByTestId("workspace-tabs-rail");
  for (const agent of [first, second]) {
    await rail.getByTestId(`workspace-tab-agent_${agent.id}`).click({ button: "right" });
    const item = page.getByTestId(`workspace-tab-context-agent_${agent.id}-boss-key`);
    await expect(item).toContainText("F9");
    await item.click();
    await expect(item).toBeHidden();
  }
  await page.keyboard.press("F8");
  await expectAgentTabActive(page, first.id);
  await expect(exitFocusModeButton(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByTestId("command-center-panel")).toBeVisible();
  await page.keyboard.press("F9");
  await expect(page.getByTestId("command-center-panel")).toBeHidden();
  await expectAgentTabActive(page, second.id);
  await expect(exitFocusModeButton(page)).toBeVisible();
});

test("boss key closes compact navigation even when already on the marked session", async ({
  page,
  withWorkspace,
  e2eWorkerClient,
}) => {
  const workspace = await withWorkspace({ prefix: "boss-key-compact-" });
  const agent = await createMockIdleAgent(e2eWorkerClient, {
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Marked session",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
  await page.getByTestId("workspace-tab-switcher-trigger").click();
  const menu = `workspace-tab-menu-agent_${agent.id}`;
  await page.getByTestId(`${menu}-trigger`).click();
  await page.getByTestId(`${menu}-boss-key`).click();
  await expect(page.getByText("Boss key target set", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
  await openMobileAgentSidebarWithKeyboard(page);
  await expectMobileAgentSidebarVisible(page);
  await page.keyboard.press("F8");
  await expectMobileAgentSidebarHidden(page);
  await expect(composerLocator(page)).toBeVisible();
});

test("sidebar shortcuts exit focus mode and execute their action", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "focus-mode-sidebar-shortcut-" });
  await workspace.navigateTo();
  await enterFocusMode(page);

  await pressRightSidebarShortcut(page);

  await expect(exitFocusModeButton(page)).toHaveCount(0);
  await expect(
    page.getByText("Changes", { exact: true }).filter({ visible: true }).first(),
  ).toBeVisible();
});

test("sidebar shortcuts outside a workspace preserve its focus mode", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "focus-mode-sidebar-boundary-" });
  await workspace.navigateTo();
  await enterFocusMode(page);
  const workspaceUrl = page.url();

  await pressSettingsShortcut(page);
  await expect(page.getByRole("navigation", { name: "Settings" })).toBeVisible();

  await pressRightSidebarShortcut(page);
  await returnToWorkspace(page, workspaceUrl);

  await expect(exitFocusModeButton(page)).toBeVisible();
});

test("focus mode only applies to the active workspace screen", async ({ page, withWorkspace }) => {
  const workspace = await withWorkspace({ prefix: "focus-mode-boundary-" });
  await workspace.navigateTo();
  const exitFocusMode = exitFocusModeButton(page);
  const settingsButton = page.getByRole("button", { name: "Settings", exact: true });
  const settingsSidebar = page.getByRole("navigation", { name: "Settings" });

  await expect(settingsButton).toBeVisible();
  await expect(exitFocusMode).toHaveCount(0);

  await blurActiveElement(page);
  await pressFocusModeShortcut(page);

  await expect(exitFocusMode).toBeVisible();
  await expect(settingsButton).toHaveCount(0);
  const workspaceUrl = page.url();

  await pressSettingsShortcut(page);

  await expect(settingsSidebar).toBeVisible();
  await expect(exitFocusMode).toHaveCount(0);

  await page.reload();
  await expect(settingsSidebar).toBeVisible();
  await expect(exitFocusMode).toHaveCount(0);

  await pressFocusModeShortcut(page);
  await returnToWorkspace(page, workspaceUrl);

  await expect(exitFocusMode).toBeVisible();
  await exitFocusMode.click();

  await expect(exitFocusMode).toHaveCount(0);
  await expect(settingsButton).toBeVisible();
});

async function exitFocusModeFromCompactHeader(page: Page) {
  await page.setViewportSize({ width: 400, height: 844 });
  await page.getByTestId("workspace-header-menu-trigger").click();
  await page.getByRole("menuitem", { name: "Exit focus mode", exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 900 });
}

test("compact workspace menu keeps focus mode exit reachable", async ({ page, withWorkspace }) => {
  const workspace = await withWorkspace({ prefix: "compact-focus-exit-" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await workspace.navigateTo();
  await enterFocusMode(page);
  await exitFocusModeFromCompactHeader(page);
  await expect(exitFocusModeButton(page)).toHaveCount(0);
  await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
});
