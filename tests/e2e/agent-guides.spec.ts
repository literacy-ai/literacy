import { expect, test } from "./fixtures";

test("AI agents settings show a guide for each supported client", async ({ user: page }) => {
  await page.goto("/");
  await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".lit-ws-nav").getByRole("tab", { name: "AI agents", exact: true }).click();
  const tabs = page.locator(".lit-agent-tabs").getByRole("tab");
  await expect(tabs).toHaveText(["ChatGPT", "Claude", "OpenCode", "Other"]);
  await expect(tabs.filter({ hasText: "Claude" })).toHaveAttribute("aria-selected", "true");
  const mcpUrl = await page.getByLabel("MCP server URL").inputValue();
  await tabs.filter({ hasText: "OpenCode" }).click();
  const guide = page.locator(".lit-agent-guide");
  await expect(guide.locator(".lit-agent-snippet code").first()).toHaveText(`opencode mcp add literacy --global --url ${mcpUrl}`);
  await expect(guide).toContainText("/mcps");
  await expect(guide.locator(".lit-agent-snippet code").nth(1)).toHaveText(`opencode mcp add literacy --global --url ${mcpUrl} --header "Authorization=Bearer YOUR_TOKEN"`);
});
