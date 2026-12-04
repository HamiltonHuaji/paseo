import { expect, test } from "../support/fixtures";
import { installHostClientsScenario, readHost } from "../support/helpers/plugin-hosts";

test("plugin discovers hosts, borrows their SDK and routes RPCs and subscriptions", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const hosts = await installHostClientsScenario(page);
  try {
    await hosts.expectOnline();
    await readHost(page, "selected", "selected:plugins=true");
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await hosts.disposeSecondaryAndExpectObservationReleased();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await readHost(page, "missing", "Unknown Paseo host: missing");
    await hosts.reloadAndExpectObservationReleased();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await page.screenshot({ path: test.info().outputPath("two-hosts.png") });
    await hosts.restartSecondary();
    await hosts.expectOnline();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await hosts.useCompactLayout();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await page.screenshot({ path: test.info().outputPath("two-hosts-compact.png") });
    await hosts.installSecondaryRpc();
    await page.getByRole("button", { name: "RPC selected", exact: true }).click();
    await expect(page.getByText("primary-rpc", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "RPC Secondary", exact: true }).click();
    await expect(page.getByText("secondary-rpc", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Watch Secondary", exact: true }).click();
    await expect(page.getByText("Event:secondary-rpc", { exact: true })).toBeVisible();
    await hosts.disconnectSecondary();
    await readHost(page, "Secondary", `Paseo host is disconnected: ${hosts.serverId}`);
    await page.getByRole("button", { name: "RPC Secondary", exact: true }).click();
    await expect(
      page.getByText(`Paseo host is disconnected: ${hosts.serverId}`, { exact: true }),
    ).toHaveCount(2);
    await readHost(page, "selected", "selected:plugins=true");
  } finally {
    await hosts.close();
  }
});
