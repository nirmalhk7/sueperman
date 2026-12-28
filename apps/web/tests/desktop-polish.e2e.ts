import { expect, test } from "@playwright/test";
import { importPurchases } from "./purchases";

test("missing-model result lets the user correct that purchase in place", async ({ page }) => {
  await importPurchases(page, [""]);
  await page.goto("/");
  await page.getByRole("button", { name: "Check my purchases" }).click();
  await page.getByRole("link", { name: "Review details" }).click();
  await page.getByRole("button", { name: "Correct model number" }).click();
  await page.getByLabel("Model number", { exact: true }).fill("ZHX-PB22");
  await expect(page.getByRole("button", { name: "Save correction" })).toBeDisabled();
  await page.getByLabel("I checked these identifiers against my receipt or product.").check();
  await page.getByRole("button", { name: "Save correction" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Purchase corrected" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Correct model number" })).toHaveCount(0);
});

test("unavailable tools are disclosed before an attempt", async ({ page }) => {
  await importPurchases(page, ["ZHX-PB22"]);
  await page.route("**/api/health", route => route.fulfill({ json: {
    db: "ok",
    providers: [
      { name: "agent_team", enabled: true, configured: false },
      { name: "openai_receipts", enabled: true, configured: false },
    ],
  } }));
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Investigate with agent team" })).toBeDisabled();
  await expect(page.getByText(/Agent team unavailable/)).toBeVisible();
  await expect(page.getByLabel("Take receipt photo", { exact: true })).toBeDisabled();
  await expect(page.getByText(/Photo reading unavailable/)).toBeVisible();
});

test("initial loading gets a status and navigation has empty destinations", async ({ page }) => {
  let loaded!: () => void;
  const pending = new Promise<void>(resolve => { loaded = resolve; });
  await page.route("**/api/products", async route => {
    await pending;
    await route.fulfill({ json: [] });
  });
  try {
    await page.goto("/");
    await expect(page.getByRole("status").filter({ hasText: "Loading purchases" })).toBeVisible();
    await expect(page.getByRole("heading", { name: /0 items/ })).toHaveCount(0);
  } finally {
    loaded();
  }
  await page.getByRole("link", { name: "Opportunities" }).click();
  await expect(page.locator("#opportunities")).toContainText(/Run a check/);
  await page.getByRole("link", { name: "Activity" }).click();
  await expect(page.locator("#activity")).toContainText(/No activity yet/);
});

test("reusing a receipt announces the reuse without another purchase", async ({ page }) => {
  await importPurchases(page, ["ZHX-PB22"]);
  await page.route("**/api/uploads/purchases", route => route.fulfill({ json: {
    product_ids: [], purchase_ids: [],
    parse_warnings: ["Existing receipt import reused; no additional model request."],
  } }));
  await page.goto("/");
  await expect(page.getByTestId("purchase-row")).toHaveCount(1);
  await page.getByLabel("Upload purchases or receipt").setInputFiles({
    name: "receipt.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-"),
  });
  await expect(page.getByRole("status").filter({ hasText: /used your existing receipt/i })).toBeVisible();
  await expect(page.getByTestId("purchase-row")).toHaveCount(1);
});

test("case reads as a decision with evidence history and a structured draft", async ({ page }) => {
  await importPurchases(page, ["ZHX-PB22"]);
  await page.goto("/");
  await page.getByRole("button", { name: "Investigate with agent team" }).click();
  await expect(page.getByTestId("case-status")).toHaveText("Ready for review");
  await page.getByText("Inspect revision and evidence history", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Case revisions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Evidence snapshots" })).toBeVisible();
  await page.getByRole("button", { name: "Prepare claim packet" }).click();
  const draft = page.getByRole("article", { name: "Remedy draft" });
  await expect(draft.getByRole("heading", { name: "Verified product facts" })).toBeVisible();
  await expect(draft.locator("dd").filter({ hasText: "ZHX-PB22" })).toHaveCount(1);
  await expect(draft).not.toContainText(/\{'product_name'/);
  await expect(page.getByRole("button", { name: "Export Markdown" })).toBeDisabled();
});

test("open case history follows the current revision while the team is working", async ({ page }) => {
  const id = "history-refresh";
  let revision = 1;
  await page.route(`**/api/collaborations/${id}`, route => route.fulfill({ json: {
    id, case_id: id, product_ids: ["example"], revision, current_revision: revision,
    current: true, status: revision === 1 ? "investigating" : "ready_for_review",
    mode: "live", warnings: [], live_sponsor_proof: [], board: {}, evidence: [],
  } }));
  await page.route(`**/api/collaborations/${id}/events`, route => route.fulfill({ json: [] }));
  await page.route(`**/api/collaborations/${id}/history`, route => route.fulfill({ json: {
    revisions: Array.from({ length: revision }, (_, index) => ({
      revision: index + 1, created_at: "2026-01-01T00:00:00Z",
    })),
    snapshots: revision === 1 ? [] : [{
      source_id: "26-792", publisher: "CPSC", url: "https://www.cpsc.gov/Recalls",
      fetched_at: "2026-01-01T00:00:00Z", content_sha256: "fixture",
      excerpt: "Controlled official recall evidence.", mode: "live",
    }],
  } }));

  await page.goto(`/collaborations/${id}`);
  await page.getByText("Inspect revision and evidence history", { exact: true }).click();
  await expect(page.getByText(/Revision 1 \(current\)/)).toBeVisible();

  revision = 2;
  await expect(page.getByTestId("case-status")).toHaveText("Ready for review");
  await expect(page.getByText(/Revision 2 \(current\)/)).toBeVisible();
  await expect(page.getByText("Controlled official recall evidence.")).toBeVisible();
});

test("team case recovers from a transient error on the first poll", async ({ page }) => {
  const id = "poll-recovery";
  let polls = 0;
  await page.route(`**/api/collaborations/${id}`, route => {
    polls += 1;
    if (polls === 1) return route.fulfill({ status: 503, json: { message: "Temporary fixture outage" } });
    return route.fulfill({ json: {
      id, case_id: id, product_ids: ["example"], revision: 1, current_revision: 1,
      current: true, status: polls === 2 ? "investigating" : "ready_for_review",
      mode: "live", warnings: [], live_sponsor_proof: [], board: {}, evidence: [],
    } });
  });
  await page.route(`**/api/collaborations/${id}/events`, route => route.fulfill({ json: [] }));
  await page.goto(`/collaborations/${id}`);
  await expect(page.getByTestId("case-status")).toHaveText("Ready for review");
  await expect(page.getByRole("alert").filter({ hasText: "Temporary fixture outage" })).toHaveCount(0);
  expect(polls).toBe(3);
});

test("ordinary check recovers when its completed results are temporarily unavailable", async ({ page }) => {
  const id = "results-recovery";
  let resultsRequests = 0;
  await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: {
    run_id: id, status: "completed", mode: "live", provider_modes: {}, warnings: [], summary: {},
  } }));
  await page.route(`**/api/runs/${id}/events`, route => route.fulfill({ json: [] }));
  await page.route(url => url.pathname === "/api/opportunities" && url.searchParams.get("run_id") === id, route => {
    resultsRequests += 1;
    if (resultsRequests === 1) return route.fulfill({ status: 503, json: { message: "Temporary fixture outage" } });
    return route.fulfill({ json: [] });
  });
  await page.goto(`/runs/${id}`);
  await expect(page.getByText("This check found no opportunities.")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Temporary fixture outage" })).toHaveCount(0);
  expect(resultsRequests).toBe(2);
});

test("a completed check shows results even when the activity feed is unavailable", async ({ page }) => {
  const id = "activity-outage";
  await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: {
    run_id: id, status: "completed", mode: "live", provider_modes: {}, warnings: [], summary: {},
  } }));
  await page.route(`**/api/runs/${id}/events`, route =>
    route.fulfill({ status: 503, json: { message: "Activity unavailable" } }));
  await page.route(`**/api/opportunities?run_id=${id}`, route => route.fulfill({ json: [] }));
  await page.goto(`/runs/${id}`);
  await expect(page.getByRole("alert").filter({ hasText: "Activity unavailable" })).toBeVisible();
  await expect(page.getByText("This check found no opportunities.")).toBeVisible();
});

test("a team case picks up the final event committed with its terminal status", async ({ page }) => {
  const id = "final-event";
  let committed = false;
  await page.route(`**/api/collaborations/${id}`, async route => {
    await new Promise(resolve => setTimeout(resolve, 150));
    committed = true;
    await route.fulfill({ json: {
      id, case_id: id, product_ids: ["example"], revision: 1, current_revision: 1,
      current: true, status: "partial", mode: "live", warnings: [], board: {}, evidence: [],
    } });
  });
  await page.route(`**/api/collaborations/${id}/events`, route => route.fulfill({ json: committed ? [{
    id: "event1", sender: "controller", recipient: "controller", kind: "failure",
    status: "partial", source_refs: [],
  }] : [] }));
  await page.goto(`/collaborations/${id}`);
  await expect(page.getByTestId("case-status")).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /failure/i })).toBeVisible();
});
