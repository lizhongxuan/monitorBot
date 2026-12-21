// Open the same rail through the desktop toggle or the narrow-screen details drawer.
export async function reviewTab(page) {
  const phone = page.viewportSize()?.width <= 760;
  const toggle = page.locator(phone ? '.mb-chat-head .rail-toggle[aria-label="查看详情"]' : ".mb-chat-head .rail-toggle[aria-expanded]");
  await toggle.waitFor();
  if (await toggle.getAttribute("aria-expanded") !== "true" && !(await page.locator('dialog[open][data-view="详情"]').isVisible())) {
    await toggle.click();
  }
  const tab = page.getByRole("tab", { name: /^审核/ });
  await tab.waitFor();
  return tab;
}

export async function leaveReview(page) {
  const drawer = page.locator('dialog[open][data-view="详情"]');
  await page.getByRole("tab", { name: /^任务，/ }).click();
  if (await drawer.isVisible()) await drawer.getByRole("button", { name: "关闭", exact: true }).click();
  await page.locator("#chat-feed").waitFor();
}

export async function openSessions(page) {
  const wide = page.viewportSize()?.width >= 1160;
  const toggle = page.locator(wide ? ".mb-chat-head .side-toggle[aria-expanded]" : '.mb-chat-head .side-toggle[aria-label="查看会话"]');
  await toggle.waitFor();
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await page.locator(".mb-session-nav:visible").waitFor();
}

export async function openBotSettings(page) {
  await page.locator(".work-header").getByRole("button", { name:"设置", exact:true }).click();
  await page.getByRole("tab", { name:"Bot 设置", exact:true }).click();
  const panel = page.locator("#mine-panel-bot");
  await panel.waitFor();
  return panel;
}

export async function findAction(page, name) {
  await page.locator(".work-header").getByRole("button", { name:"搜索", exact:true }).click();
  await page.getByLabel("搜索工作台").fill(name);
  await page.locator(".finder-results").getByText(name, { exact:true }).click();
}

export async function reviewDetails(page, row, label = "查看详情") {
  const trigger = row.getByRole("button", { name: label, exact: true });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: "审核详情", exact: true });
  await dialog.waitFor();
  return dialog;
}
