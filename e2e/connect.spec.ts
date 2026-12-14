import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "fs";

// The flow under test:
//   demo frontend → demo backend /connect → OVDB Connect (wallet) → vault
//   server /authorize (consent) → demo /callback?...&iss → token exchange at
//   {iss} → record CRUD against the chosen vault.

const FRONTEND = "http://localhost:5173";
const DEMO_CONNECT = "http://localhost:5180/connect";
const WALLET = "http://localhost:8787";
const OVDB = "http://localhost:8088";

async function approveConsent(page: Page) {
  await page.waitForURL(/localhost:8088\/authorize/);
  await page.getByRole("button", { name: "Approve" }).click();
}

async function expectConnectedAndAddTask(page: Page, title: string) {
  await page.waitForURL(/localhost:5173/);
  await expect(page.getByText("Vault connected")).toBeVisible();
  const input = page.getByPlaceholder("What needs doing?");
  await input.fill(title);
  await input.press("Enter");
  await expect(page.getByText(title)).toBeVisible();
}

test("manual path: route through OVDB Connect, enter server + vault", async ({ page }) => {
  // Drive the flow (the frontend's Connect button just navigates here).
  await page.goto(DEMO_CONNECT);
  await page.waitForURL(/localhost:8787\/connect/);
  await expect(page.getByText("todo-demo.openvaultdb.app").first()).toBeVisible();

  await page.locator("[data-manual-url]").fill(OVDB);
  await page.locator("[data-manual-vault]").fill("personal");
  await page.locator("[data-manual-go]").click();

  await approveConsent(page);

  const title = "manual-" + Date.now();
  await expectConnectedAndAddTask(page, title);

  // Persisted in the vault: a fresh load reads it back through the backend.
  await page.goto(FRONTEND);
  await expect(page.getByText(title)).toBeVisible();
});

test("registered path: sign in, add a host vault, pick it", async ({ page }) => {
  const email = `e2e-${Date.now()}@example.com`;
  const ownerToken = readFileSync("./.e2e-data/ovdb/owner-token", "utf8").trim();

  // 1. Sign up against the Auth emulator on the wallet origin.
  await page.goto(WALLET + "/");
  await page.locator(".btn-signin").first().click();
  const signIn = page.locator("sneat-sign-in");
  await signIn.getByRole("button", { name: /Create (an )?account/i }).click();
  await signIn.getByRole("textbox", { name: /email/i }).fill(email);
  await signIn.getByLabel("Password", { exact: true }).fill("test1234");
  await signIn.getByRole("button", { name: "Create account", exact: true }).click();
  await page.waitForURL(/localhost:8787\/my\/vaults/);
  await expect(page.locator(".user-chip")).toBeVisible();

  // 2. Add a vault on the OpenVaultDB host — this writes to Firestore
  //    (/users/{uid}/vaults). Keep only "Personal".
  await page.locator("[data-add-vault]").click();
  await page.locator("[data-host-url]").fill(OVDB);
  await page.locator("[data-host-token]").fill(ownerToken);
  await page.locator("[data-host-connect]").click();
  await page.locator('[data-vault-check][value="family"]').uncheck();
  await page.locator('[data-vault-check][value="work"]').uncheck();
  await page.locator("[data-add-selected]").click();
  // The vault list (read back from Firestore) shows the added vault row.
  await expect(page.locator(".ov-row .ov-name", { hasText: "Personal" })).toBeVisible();

  // 3. Start the connect flow; OVDB Connect should offer the registered vault.
  await page.goto(DEMO_CONNECT);
  await page.waitForURL(/localhost:8787\/connect/);
  await page.locator("[data-pick-vault]").first().click();

  await approveConsent(page);

  const title = "registered-" + Date.now();
  await expectConnectedAndAddTask(page, title);
});
