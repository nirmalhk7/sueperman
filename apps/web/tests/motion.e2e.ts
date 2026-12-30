import { test, expect } from "@playwright/test";

// Capture concurrent effects in the browser when motion begins, rather than
// sampling after the test runner's subsequent round trips.
async function observeMotion(preview: import("@playwright/test").Locator) {
  await preview.evaluate(element => {
    const target = element as HTMLElement;
    target.dataset.motionPeak = "0";
    let armed = false;
    element.addEventListener("click", event => {
      const tab = (event.target as Element).closest('button[role="tab"]');
      if (tab?.textContent?.trim() === "Builder") { armed = true; target.dataset.motionPeak = "0"; }
    }, true);
    const record = () => {
      if (!armed) return;
      const effects = [...new Set(element.getAnimations({ subtree: true }).filter(a => a.playState === "running"))];
      if (effects.length <= Number(target.dataset.motionPeak)) return;
      const snapshot = effects.map((effect, id) => ({ id, name: (effect as CSSAnimation).animationName || (effect as CSSTransition).transitionProperty || "animation" }));
      target.dataset.motionPeak = String(effects.length);
      target.dataset.motionEvidence = JSON.stringify({ time: performance.now(), effects: snapshot });
    };
    element.addEventListener("animationstart", record, true);
    element.addEventListener("transitionrun", record, true);
  });
}

// Catches a stationary selector, leaking/repeating motion, or a role change
// whose feedback disappears when the user requests reduced motion.
for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`role motion settles and remains usable with ${reducedMotion}`, async ({ page }) => {
    await page.route("**/api/**", route => route.abort());
    await page.emulateMedia({ reducedMotion });
    await page.goto("/");
    const preview = page.getByRole("region", { name: "How the agent team works" });
    const rail = preview.getByTestId("agent-selection-marker");
    await expect(rail).toBeVisible();
    const before = await rail.boundingBox();
    if (reducedMotion === "no-preference") await observeMotion(preview);
    await preview.getByRole("tab", { name: "Skeptic", exact: true }).click();
    await preview.getByRole("tab", { name: "Builder", exact: true }).click();
    await expect(preview.getByRole("tabpanel")).toContainText("missing fact");
    if (reducedMotion === "no-preference") {
      await expect.poll(async () => Number(await preview.getAttribute("data-motion-peak"))).toBeGreaterThan(1);
      const evidence = JSON.parse((await preview.getAttribute("data-motion-evidence"))!) as { time: number; effects: { id: number; name: string }[] };
      expect(evidence.time).toBeGreaterThanOrEqual(0);
      expect(new Set(evidence.effects.map(effect => effect.id)).size).toBeGreaterThan(1);
    }
    await expect.poll(async () => (await rail.boundingBox())!.x).toBeGreaterThan(before!.x + 50);
    await expect.poll(() => preview.evaluate(element =>
      element.getAnimations({ subtree: true }).filter(a => a.playState === "running").length,
    )).toBe(0);
    if (reducedMotion === "reduce") {
      expect(await preview.evaluate(element => element.getAnimations({ subtree: true })
        .filter(a => a.effect instanceof KeyframeEffect && a.effect.getKeyframes()
          .some(frame => "transform" in frame || "clipPath" in frame || "strokeDashoffset" in frame)).length)).toBe(0);
    }
    await preview.getByRole("tab", { name: "Builder", exact: true }).press("Home");
    await expect(preview.getByRole("tab", { name: "Scout", exact: true })).toBeFocused();
  });
}

test("motion observer rejects a disabled-effects control", async ({ page }) => {
  await page.route("**/api/**", route => route.abort());
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const preview = page.getByRole("region", { name: "How the agent team works" });
  await expect(preview.getByTestId("agent-selection-marker")).toBeVisible();
  await page.addStyleTag({ content: ".agent-workbench *, .agent-workbench *::before, .agent-workbench *::after { animation: none !important; transition: none !important; }" });
  await observeMotion(preview);
  await preview.getByRole("tab", { name: "Builder", exact: true }).click();
  await expect(preview.getByRole("tabpanel")).toContainText("missing fact");
  expect(Number(await preview.getAttribute("data-motion-peak"))).toBe(0);
});

// Holding the HTTP boundary makes pending feedback observable without paid
// calls. A rejected operation must restore the control and show its error.
test("purchase check shows pending work until the request finishes", async ({ page }) => {
  let finish: () => void = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await page.route("**/api/runs", async route => {
    await pending;
    await route.fulfill({ status: 503, json: { message: "Check temporarily unavailable" } });
  });
  await page.route("**/api/products", route => route.fulfill({ json: [{ id: "product", purchase_id: "purchase", demo: false,
    product: {product_name: "Power bank", brand: "NEWDERY", model_number: "ZHX-PB22"} }] }));
  await page.goto("/");
  const button = page.getByRole("button", { name: "Check my purchases", exact: true });
  await button.click();
  try {
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(button).toBeDisabled();
  } finally { finish(); }
  await expect(page.getByRole("alert").filter({ hasText: "Check temporarily unavailable" })).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute("aria-busy", "false");
});
