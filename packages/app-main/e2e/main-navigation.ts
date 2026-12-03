import type { Page } from "playwright";

/** The navigation is a persistent left sidebar. */
export function mainMenu(page: Page) {
  return page.getByRole("navigation", { name: /^(主导航|Main navigation)$/ });
}

export async function openMainNavigation(page: Page) {
  const navigation = mainMenu(page);
  await navigation.waitFor({ state: "visible" });
  return navigation;
}
