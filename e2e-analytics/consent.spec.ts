import { test, expect, type Locator, type Page } from "@playwright/test";
import { existsSync, readFileSync, statSync } from "fs";
import path from "path";

const ORIGIN = "https://openvaultdb.test";
const PUBLIC = path.resolve(__dirname, "..", "public");
const GOOGLE = /googletagmanager\.com|google-analytics\.com|analytics\.google\.com/;
const TYPES: Record<string, string> = {
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml",
};

// Serves ./public at ORIGIN, stubs gtag.js, blocks everything else, and records
// every request URL the page makes.
async function boot(page: Page): Promise<string[]> {
  const seen: string[] = [];
  page.on("request", (r) => seen.push(r.url()));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "www.googletagmanager.com" && url.pathname === "/gtag/js") {
      return route.fulfill({ contentType: "text/javascript", body: "/* stub gtag.js */" });
    }
    if (url.origin !== ORIGIN) return route.abort();
    let file = path.join(PUBLIC, url.pathname);
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) return route.fulfill({ status: 404, body: "not found" });
    return route.fulfill({ contentType: TYPES[path.extname(file)] || "text/plain", body: readFileSync(file) });
  });
  return seen;
}

const googleHits = (seen: string[]) => seen.filter((u) => GOOGLE.test(u));
const banner = (page: Page) => page.getByRole("region", { name: "Analytics choice" });

test("no Google request and no _ga cookie before consent; banner is shown", async ({ page }) => {
  const seen = await boot(page);
  await page.goto(`${ORIGIN}/`);
  await expect(banner(page)).toBeVisible();
  await page.waitForTimeout(500);
  expect(googleHits(seen)).toEqual([]);
  expect(await page.evaluate(() => document.cookie)).not.toContain("_ga");
});

test("Reject: no Google request now or after reload, choice persists", async ({ page }) => {
  const seen = await boot(page);
  await page.goto(`${ORIGIN}/`);
  await banner(page).getByRole("button", { name: "Reject" }).click();
  await expect(banner(page)).toHaveCount(0);
  await page.reload();
  await expect(banner(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(googleHits(seen)).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("openvaultdb.analytics-consent.v1"))).toBe("denied");
});

test("Accept: gtag.js for G-B2RWRSXVZE requested once; withdrawal removes _ga cookies", async ({ page }) => {
  const seen = await boot(page);
  await page.goto(`${ORIGIN}/`);
  await banner(page).getByRole("button", { name: "Accept analytics" }).click();
  await expect.poll(() => googleHits(seen)).toEqual(["https://www.googletagmanager.com/gtag/js?id=G-B2RWRSXVZE"]);
  const cfg = await page.evaluate(() =>
    (window as any).dataLayer.map((a: any) => Array.from(a)).find((a: any[]) => a[0] === "config"));
  expect(cfg).toEqual(["config", "G-B2RWRSXVZE", {
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    page_location: `${ORIGIN}/`,
  }]);

  // The stub sets no cookies, so plant the ones gtag.js would set.
  await page.evaluate(() => {
    document.cookie = "_ga=GA1.1.1.1; path=/";
    document.cookie = "_ga_B2RWRSXVZE=GS2.1.x; path=/";
    document.cookie = "keep=1; path=/";
  });
  await page.getByRole("button", { name: "Analytics choices" }).click();
  await banner(page).getByRole("button", { name: "Reject" }).click();
  const cookies = await page.evaluate(() => document.cookie);
  expect(cookies).not.toContain("_ga");
  expect(cookies).toContain("keep=1");
});

test("a granted choice loads the tag on the next page; query and fragment are scrubbed", async ({ page }) => {
  const seen = await boot(page);
  await page.goto(`${ORIGIN}/`);
  await banner(page).getByRole("button", { name: "Accept analytics" }).click();
  await page.goto(`${ORIGIN}/docs/?secret=1#frag`);
  await expect.poll(() => googleHits(seen).length).toBe(2);
  const loc = await page.evaluate(() =>
    (window as any).dataLayer.map((a: any) => Array.from(a)).find((a: any[]) => a[0] === "config")[2].page_location);
  expect(loc).toBe(`${ORIGIN}/docs/`);
});

test("banner is keyboard reachable and fits 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await boot(page);
  await page.goto(`${ORIGIN}/privacy/`);
  await expect(banner(page)).toBeVisible();
  const box = (await banner(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  let reached = "";
  for (let i = 0; i < 60 && reached !== "Accept analytics"; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(() => document.activeElement?.textContent?.trim() || "");
  }
  expect(reached).toBe("Accept analytics");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Reject");
  await page.keyboard.press("Enter");
  await expect(banner(page)).toHaveCount(0);
});

test("privacy link lands on the analytics section", async ({ page }) => {
  await boot(page);
  await page.goto(`${ORIGIN}/`);
  await banner(page).getByRole("link", { name: "Privacy notice" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/privacy/#analytics`);
  await expect(page.locator("#analytics")).toBeVisible();
});

test("connect query values never reach Google", async ({ page }) => {
  const seen = await boot(page);
  const q = "?client_id=cid123&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&state=st4te";
  await page.goto(`${ORIGIN}/connect/${q}`);
  await banner(page).getByRole("button", { name: "Accept analytics" }).click();
  await expect.poll(() => googleHits(seen).length).toBe(1);
  const layer = await page.evaluate(() => JSON.stringify((window as any).dataLayer.map((a: any) => Array.from(a))));
  for (const v of ["cid123", "st4te", "app.example"]) {
    expect(layer).not.toContain(v);
    expect(googleHits(seen).join()).not.toContain(v);
  }
});

test("privacy page mentions Google Fonts and the Firebase SDK", async ({ page }) => {
  await boot(page);
  await page.goto(`${ORIGIN}/privacy/`);
  const text = await page.locator("main").innerText();
  expect(text).toContain("Google Fonts");
  expect(text).toContain("Firebase SDK");
  expect(text).toContain("apis.google.com");
});

// ---- Banner layout, reservation and focus (contract 4b) ----
const VIEWPORTS: [number, number][] = [[320, 568], [375, 667], [390, 844], [1280, 800], [1366, 768]];
const PAGES = ["/", "/docs/", "/docs/auth-model/", "/connect/", "/my/vaults/", "/my/apps/", "/privacy/"];

const atCentre = (loc: Locator) => loc.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return !!top && (top === el || el.contains(top)) && !top.closest(".consent-banner");
});
const reachable = async (loc: Locator) => {
  await loc.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior }));
  return atCentre(loc);
};
// Smooth scrolling moves the page after the event that started it: wait until it stops.
async function settledY(page: Page) {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const y = await page.evaluate(() => Math.round(window.scrollY));
    if (y === last) return y;
    last = y;
    await page.waitForTimeout(120);
  }
  return last;
}
const reservedVar = (page: Page) => page.evaluate(() => document.documentElement.style.getPropertyValue("--consent-banner-h"));
const toBottom = (page: Page) =>
  page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" as ScrollBehavior }));

for (const [w, h] of VIEWPORTS) {
  test(`layout, reservation and footer reachability at ${w}x${h}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await boot(page);
    for (const path of PAGES) {
      await page.goto(`${ORIGIN}${path}`);
      await expect(banner(page)).toBeVisible();
      const b = (await banner(page).boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(16 - 1);
      expect(b.x + b.width).toBeLessThanOrEqual(w - 16 + 1);
      expect(Math.round(h - (b.y + b.height))).toBe(16); // 16px bottom gutter
      expect(b.height).toBeLessThanOrEqual(h * 0.35 + 1);
      if (w >= 768) {
        expect(b.width).toBeLessThanOrEqual(448 + 1);
        expect(Math.round(w - (b.x + b.width))).toBe(16); // bottom-right corner card
      }
      // /docs/auth-model/ has a wide table that overflows with or without the banner (pre-existing)
      if (path !== "/docs/auth-model/") expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(w);
      // reserved = banner height plus the 16px gutter
      expect(await reservedVar(page)).toBe(`${Math.ceil(h - b.y)}px`);
      expect(await page.evaluate(() => getComputedStyle(document.body).paddingBottom)).toBe(`${Math.ceil(h - b.y)}px`);
      await toBottom(page);
      const foot = page.locator(".site-footer");
      expect(await atCentre(foot.getByRole("link", { name: "Privacy", exact: true })), `${path} footer Privacy`).toBe(true);
      expect(await atCentre(foot.getByRole("button", { name: "Analytics choices" })), `${path} footer Analytics choices`).toBe(true);
    }
  });

  test(`Tab and Shift+Tab never leave a focused control under the banner at ${w}x${h}`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: w, height: h });
    await boot(page);
    // Smooth scrolling would leave the page mid-flight when probed; the final position is what matters.
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const st = document.createElement("style");
        st.textContent = "html{scroll-behavior:auto!important}";
        document.head.appendChild(st);
      });
    });
    const probe = () => page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body || el.closest(".consent-banner")) return { skip: true, name: "", ok: true };
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      const hdr = document.querySelector("header");
      const hb = hdr && !el.closest("header") && ["sticky", "fixed"].includes(getComputedStyle(hdr).position) ? hdr.getBoundingClientRect().bottom : 0;
      const clearOfHeader = r.top >= hb - 1; // WCAG 2.4.12: not under the sticky header either
      return { skip: false, name: (el.textContent || el.id || el.tagName).trim().slice(0, 30), ok: !!top && !top.closest(".consent-banner") && clearOfHeader };
    });
    for (const path of PAGES) {
      await page.goto(`${ORIGIN}${path}`);
      await expect(banner(page)).toBeVisible();
      for (let i = 0; i < 200; i++) {
        await page.keyboard.press("Tab");
        if (i > 0 && await page.evaluate(() => document.activeElement === document.body)) break;
        const s = await probe();
        if (!s.skip) expect(s.ok, `${path} Tab ${i + 1}: ${s.name}`).toBe(true);
      }
      // and backwards from the end of the document
      for (let i = 0; i < 200; i++) {
        await page.keyboard.press("Shift+Tab");
        if (i > 0 && await page.evaluate(() => document.activeElement === document.body)) break;
        const s = await probe();
        if (!s.skip) expect(s.ok, `${path} Shift+Tab ${i + 1}: ${s.name}`).toBe(true);
      }
    }
  });

  test(`a first-visit choice does not scroll the page; space and listeners are released at ${w}x${h}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await boot(page);
    for (const label of ["Reject", "Accept analytics"]) {
      await page.goto(`${ORIGIN}/`);
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await expect(banner(page)).toBeVisible();
      // mid-page, so a stray focus() scroll would show
      await page.evaluate(() => window.scrollTo({ top: 1500, behavior: "instant" as ScrollBehavior }));
      const before = await settledY(page);
      await banner(page).getByRole("button", { name: label }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await settledY(page)).toBe(before);
      expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Analytics choices");
      expect(await reservedVar(page)).toBe("");
      expect(await page.evaluate(() => getComputedStyle(document.body).paddingBottom)).toBe("0px");
      expect(await page.evaluate(() => document.documentElement.classList.contains("has-consent-banner"))).toBe(false);
    }
  });
}

test("with no footer control to return to, focus goes to main, not body, and the page does not scroll", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await boot(page);
  await page.goto(`${ORIGIN}/`);
  await expect(banner(page)).toBeVisible();
  await page.evaluate(() => {
    document.querySelectorAll("[data-analytics-choices]").forEach((e) => e.remove());
    window.scrollTo({ top: 1500, behavior: "instant" as ScrollBehavior });
  });
  const before = await settledY(page);
  await banner(page).getByRole("button", { name: "Reject" }).click();
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("MAIN");
  expect(await settledY(page)).toBe(before);
});

test("the banner is first in the DOM and a few Tab presses away; focus returns to the footer control", async ({ page }) => {
  await boot(page);
  for (const path of PAGES) {
    await page.goto(`${ORIGIN}${path}`);
    await expect(banner(page)).toBeVisible();
    expect(await page.evaluate(() => document.body.firstElementChild?.id)).toBe("analytics-consent");
    await page.keyboard.press("Tab"); // the Privacy notice link comes first
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim()), path).toBe("Privacy notice");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim()), path).toBe("Accept analytics");
  }
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(banner(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Analytics choices");
});

// A pointer press must reach click: focus that follows it may not scroll the page.
async function pressNearBanner(page: Page, loc: Locator, gap: number, tap: boolean | "held" | number) {
  const pos = await loc.evaluate((el, gap) => {
    el.scrollIntoView({ block: "end", behavior: "instant" as ScrollBehavior });
    const bannerTop = document.querySelector(".consent-banner")!.getBoundingClientRect().top;
    window.scrollBy({ top: el.getBoundingClientRect().bottom - (bannerTop + gap), behavior: "instant" as ScrollBehavior });
    (window as any).__clicked = false;
    el.addEventListener("click", (e) => { (window as any).__clicked = true; e.preventDefault(); }, { once: true });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, gap);
  const before = await settledY(page);
  if (tap === "held") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pos.x, y: pos.y }] });
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else if (typeof tap === "number") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pos.x, y: pos.y }] });
    await page.waitForTimeout(tap);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else if (tap) await page.touchscreen.tap(pos.x, pos.y);
  else await page.mouse.click(pos.x, pos.y);
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => (window as any).__clicked), "click fired").toBe(true);
  expect(await settledY(page), "page did not jump").toBe(before);
}

const NEAR_BANNER: [string, (p: Page) => Locator][] = [
  ["/", (p) => p.locator(".hero .btn").first()],
  ["/", (p) => p.locator(".site-footer").getByRole("button", { name: "Analytics choices" })],
  ["/connect/", (p) => p.locator("input.ovin").first()],
];

test.describe("mouse click at 1280x800", () => {
  for (const gap of [-4, 6]) {
    test(`controls whose edge is ${gap} px from the banner still receive the click`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await boot(page);
      for (const [path, pick] of NEAR_BANNER) {
        await page.goto(`${ORIGIN}${path}`);
        await expect(banner(page)).toBeVisible();
        await pressNearBanner(page, pick(page), gap, false);
      }
    });
  }
});

test.describe("touch tap at 375x667", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 667 } });
  for (const gap of [-4, 6]) {
    for (const mode of [true, "held", 300, 1500] as const) {
      test(`controls whose edge is ${gap} px from the banner still receive the ${mode === "held" ? "held (700 ms) " : typeof mode === "number" ? `held (${mode} ms) ` : ""}tap`, async ({ page }) => {
        await boot(page);
        for (const [path, pick] of NEAR_BANNER) {
          await page.goto(`${ORIGIN}${path}`);
          await expect(banner(page)).toBeVisible();
          await pressNearBanner(page, pick(page), gap, mode);
        }
      });
    }
  }
});

test("a keyboard-focused control under the banner is scrolled clear, and the helper is removed on choice", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await boot(page);
  await page.goto(`${ORIGIN}/connect/`);
  await expect(banner(page)).toBeVisible();
  const input = page.locator("input.ovin").first();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior }));
  await input.focus(); // a script focus is not pointer-initiated
  expect(await atCentre(input)).toBe(true);
  await banner(page).getByRole("button", { name: "Reject" }).click();
  // no listener left: focusing under where the banner was must not move the page
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior }));
  const before = await settledY(page);
  await page.locator(".site-footer").getByRole("button", { name: "Analytics choices" }).focus();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  expect(await settledY(page)).toBe(before);
});

for (const [w, h] of [[320, 568], [375, 667]]) {
  test(`the open phone menu stays above the banner and every link is hittable at ${w}x${h}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await boot(page);
    await page.goto(`${ORIGIN}/`);
    await expect(banner(page)).toBeVisible();
    await page.locator("#navToggle").click();
    const nav = page.locator("#nav");
    await expect(nav).toHaveClass(/open/);
    const bannerTop = (await banner(page).boundingBox())!.y;
    const navBox = (await nav.boundingBox())!;
    expect(navBox.y + navBox.height).toBeLessThanOrEqual(bannerTop);
    for (const link of await nav.getByRole("link").all()) {
      await link.scrollIntoViewIfNeeded();
      expect(await atCentre(link), await link.innerText()).toBe(true);
    }
  });
}

test("reserved space is released by a choice in another tab, returns on reopen and follows a resize", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  await page.goto(`${ORIGIN}/`);
  await expect(banner(page)).toBeVisible();
  await page.evaluate((k) => { localStorage.setItem(k, "denied"); window.dispatchEvent(new StorageEvent("storage", { key: k })); }, "openvaultdb.analytics-consent.v1");
  await expect(banner(page)).toHaveCount(0);
  expect(await reservedVar(page)).toBe("");
  expect(await page.evaluate(() => getComputedStyle(document.body).paddingBottom)).toBe("0px");
  await page.locator(".site-footer").getByRole("button", { name: "Analytics choices" }).click();
  await expect(banner(page)).toBeVisible();
  const wide = await reservedVar(page);
  expect(wide).not.toBe("");
  await page.setViewportSize({ width: 320, height: 568 });
  await expect.poll(() => reservedVar(page)).not.toBe(wide);
  const b = (await banner(page).boundingBox())!;
  expect(await reservedVar(page)).toBe(`${Math.ceil(568 - b.y)}px`);
});

// CLS 0.112 on /privacy/ (0.023 without the banner) came from the banner text using the Google web
// font: the late swap resized the bottom-fixed box. The harness blocks Google Fonts, so assert the
// cause instead of the metric: the banner and its buttons use system fonts, which never swap.
test("banner text uses system fonts, so a web-font swap cannot resize it (CLS)", async ({ page }) => {
  await boot(page);
  await page.goto(`${ORIGIN}/privacy/`);
  await expect(banner(page)).toBeVisible();
  const fonts = await banner(page).evaluate((el) =>
    [el, el.querySelector("p")!, ...Array.from(el.querySelectorAll("button, a"))].map((e) => getComputedStyle(e).fontFamily));
  for (const f of fonts) expect(f).not.toMatch(/Source Sans|Libre Franklin|IBM Plex/);
});

// The same walk with smooth scrolling left ON (as in production), waiting for each scroll to settle.
test("Tab and Shift+Tab with smooth scrolling on keep controls clear of banner and header (375x667 /connect/)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 375, height: 667 });
  await boot(page);
  await page.goto(`${ORIGIN}/connect/`);
  await expect(banner(page)).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior)).toBe("smooth");
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press(key);
      if (i > 0 && await page.evaluate(() => document.activeElement === document.body)) break;
      await settledY(page);
      const bad = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        if (!el || el.closest(".consent-banner")) return "";
        const r = el.getBoundingClientRect();
        const hb = el.closest("header") ? 0 : document.querySelector("header")!.getBoundingClientRect().bottom;
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return !top || top.closest(".consent-banner") || r.top < hb - 1 ? (el.textContent || el.className).trim().slice(0, 30) : "";
      });
      expect(bad, `${key} ${i + 1}`).toBe("");
    }
  }
});

// The Firebase sign-in modal sits above the banner on phones: every control must be hittable.
const FIREBASE_STUB = (url: string) => {
  const names: Record<string, string[]> = {
    "firebase-app.js": ["initializeApp"],
    "firebase-auth.js": ["getAuth", "connectAuthEmulator", "GithubAuthProvider", "GoogleAuthProvider", "signInWithPopup",
      "signInWithEmailAndPassword", "createUserWithEmailAndPassword", "beforeAuthStateChanged", "onAuthStateChanged", "signOut"],
    "firebase-firestore.js": ["getFirestore", "initializeFirestore", "connectFirestoreEmulator", "collection", "getDocs", "addDoc", "deleteDoc", "doc"],
  };
  const file = url.split("/").pop()!;
  return (names[file] || []).map((n) => n === "onAuthStateChanged"
    ? "export function onAuthStateChanged(a, cb) { setTimeout(() => cb(null)); return () => {}; }"
    : `export function ${n}() { return {}; }`).join("\n");
};
for (const [w, h] of [[320, 568], [375, 667]]) {
  for (const path of ["/connect/", "/my/vaults/"]) {
    test(`sign-in modal controls are all hittable with the banner open at ${w}x${h} on ${path}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h });
      await boot(page);
      await page.route("https://www.gstatic.com/firebasejs/**", (r) =>
        r.fulfill({ contentType: "text/javascript", body: FIREBASE_STUB(r.request().url()) }));
      await page.goto(`${ORIGIN}${path}`);
      await expect(banner(page)).toBeVisible();
      await page.locator("[data-auth-open], .btn-signin").first().click();
      const overlay = page.locator(".auth-overlay");
      await expect(overlay.locator("sneat-sign-in button[type=submit]")).toBeVisible();
      const controls = overlay.locator("button, input, a");
      const n = await controls.count();
      expect(n).toBeGreaterThanOrEqual(6);
      for (let i = 0; i < n; i++) {
        const c = controls.nth(i);
        await c.scrollIntoViewIfNeeded();
        const hit = await c.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const x = r.x + r.width / 2;
          const y = r.y + r.height / 2;
          const root = el.getRootNode();
          const top = document.elementFromPoint(x, y);
          const hit = root instanceof ShadowRoot && top === root.host ? root.elementFromPoint(x, y) : top;
          return !!hit && (hit === el || el.contains(hit));
        });
        expect(hit, `control ${i}: ${await c.evaluate((e) => (e.textContent || (e as HTMLInputElement).placeholder || e.className).trim().slice(0, 30))}`).toBe(true);
      }
    });
  }
}

test("a choice made in another tab moves focus out of the banner, not to body", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await boot(page);
  await page.goto(`${ORIGIN}/`);
  await expect(banner(page)).toBeVisible();
  await banner(page).getByRole("button", { name: "Reject" }).focus();
  await page.evaluate((k) => { localStorage.setItem(k, "denied"); window.dispatchEvent(new StorageEvent("storage", { key: k })); }, "openvaultdb.analytics-consent.v1");
  await expect(banner(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Analytics choices");
});

test("focusing a control inside the sticky header does not scroll the page (1280x800 /privacy/)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  await page.goto(`${ORIGIN}/privacy/`);
  await expect(banner(page)).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 300, behavior: "instant" as ScrollBehavior }));
  const before = await settledY(page);
  expect(before).toBeGreaterThan(0);
  const links = page.locator("header a, header button");
  const n = await links.count();
  for (let i = 0; i < n; i++) {
    await links.nth(i).focus();
    expect(await settledY(page), `header control ${i}`).toBe(before);
  }
  // and by keyboard from the first control after the header
  await page.evaluate(() => window.scrollTo({ top: 300, behavior: "instant" as ScrollBehavior }));
  await page.locator("main a, main button").first().focus({ timeout: 5000 });
  const afterMain = await settledY(page);
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest("header"))).toBe(true);
  expect(await settledY(page)).toBe(afterMain);
});

test("the /privacy/ in-page Analytics choices button keeps the brand font, unlike the banner", async ({ page }) => {
  await boot(page);
  await page.goto(`${ORIGIN}/privacy/`);
  await expect(banner(page)).toBeVisible();
  const fam = await page.evaluate(() => ({
    banner: getComputedStyle(document.querySelector(".consent-banner .consent-btn")!).fontFamily,
    inPage: getComputedStyle(document.querySelector("main .consent-btn")!).fontFamily,
  }));
  expect(fam.inPage).not.toBe(fam.banner);
  expect(fam.inPage).toContain("Source Sans 3");
});

test("a control inside an .auth-overlay is never scrolled by the focus helper", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await boot(page);
  await page.goto(`${ORIGIN}/`);
  await expect(banner(page)).toBeVisible();
  // an overlay-like box (not the real modal, so no data-auth-modal-open) whose control sits under the banner
  await page.evaluate(() => {
    const o = document.createElement("div");
    o.className = "auth-overlay";
    o.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:60px;z-index:1;background:none;padding:0";
    o.innerHTML = '<button id="fake-modal-btn" style="position:absolute;bottom:10px;left:10px">x</button>';
    document.body.appendChild(o);
    window.scrollTo({ top: 1000, behavior: "instant" as ScrollBehavior });
  });
  const before = await settledY(page);
  await page.locator("#fake-modal-btn").focus();
  expect(await settledY(page)).toBe(before);
});

// Modal containment: the rest of the page, banner included, is inert while the sign-in modal is open.
for (const [w, h] of [[320, 568], [375, 667], [390, 844], [1280, 800], [568, 320]]) {
  for (const path of ["/connect/", "/my/vaults/"]) {
    test(`sign-in modal traps Tab, closes on Escape and leaves the page alone at ${w}x${h} on ${path}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h });
      await boot(page);
      await page.route("https://www.gstatic.com/firebasejs/**", (r) =>
        r.fulfill({ contentType: "text/javascript", body: FIREBASE_STUB(r.request().url()) }));
      await page.goto(`${ORIGIN}${path}`);
      await expect(banner(page)).toBeVisible();
      const opener = page.locator("[data-auth-open], .btn-signin").first();
      await opener.focus();
      const before = await settledY(page);
      await page.keyboard.press("Enter");
      const overlay = page.locator(".auth-overlay");
      await expect(overlay.locator("sneat-sign-in button[type=submit]")).toBeVisible();
      const inside = () => page.evaluate(() => !!document.activeElement?.closest(".auth-overlay"));
      for (const key of ["Tab", "Shift+Tab"]) {
        for (let i = 0; i < 12; i++) {
          await page.keyboard.press(key);
          expect(await inside(), `${key} ${i + 1} stays in the modal`).toBe(true);
        }
      }
      expect(await settledY(page), "page did not scroll while the modal is open").toBe(before);
      // modal card scrolls when the viewport is short (landscape phone)
      const card = await page.locator(".auth-dialog").boundingBox();
      expect(card!.y + card!.height).toBeLessThanOrEqual(h + 1);
      await page.keyboard.press("Escape");
      await expect(overlay).toBeHidden();
      expect(await page.evaluate(() => document.activeElement === document.querySelector("[data-auth-open], .btn-signin"))).toBe(true);
      expect(await settledY(page)).toBe(before);
      // the page and a working banner are back
      expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
      await banner(page).getByRole("button", { name: "Reject" }).click();
      await expect(banner(page)).toHaveCount(0);
    });
  }
}

const MODAL_AUTH_STUB = `
const auth = { currentUser: null };
const callbacks = [];
const guards = new Set();
const user = { uid: "synthetic", displayName: "Synthetic user" };
async function update(value) {
  for (const guard of guards) await guard(value);
  if (value && window.testAuth.holdCommit) {
    const accepted = await new Promise(resolve => { window.testAuth.finishCommit = resolve; });
    if (!accepted) throw { code: "auth/network-request-failed" };
  }
  auth.currentUser = value;
  window.testAuth.sessionChanges.push(value?.uid ?? null);
  callbacks.forEach(callback => callback(value));
}
export function getAuth() { return auth; }
export function beforeAuthStateChanged(_, callback) {
  guards.add(callback);
  return () => guards.delete(callback);
}
export function connectAuthEmulator() {}
export function onAuthStateChanged(_, callback) {
  callbacks.push(callback);
  setTimeout(() => callback(auth.currentUser));
}
export class GoogleAuthProvider {}
export class GithubAuthProvider {
  scopes = [];
  addScope(scope) { this.scopes.push(scope); }
  static credentialFromResult() { return { accessToken: "fake-token" }; }
}
window.testAuth = { githubScopes: [], sessionChanges: [], vaultReads: 0 };
export async function signInWithPopup(_, provider) {
  if (provider instanceof GoogleAuthProvider) throw { code: "auth/popup-closed-by-user" };
  window.testAuth.githubScopes.push(provider.scopes);
  if (window.testAuth.defer) await new Promise(resolve => { window.testAuth.resolve = resolve; });
  await update(user);
  return { user };
}
export async function signInWithEmailAndPassword() {
  await update(user);
  return { user };
}
export async function createUserWithEmailAndPassword() {
  throw { code: "auth/email-already-in-use" };
}
export async function signOut() {
  await update(null);
}`;

async function bootWithAuth(page: Page, signedIn = false) {
  const seen = await boot(page);
  await page.route("https://www.gstatic.com/firebasejs/**", (r) => {
    const url = r.request().url();
    let body = FIREBASE_STUB(url);
    if (url.endsWith("/firebase-auth.js")) {
      body = MODAL_AUTH_STUB;
      if (signedIn) body += '\nauth.currentUser = { ...user, displayName: "A long synthetic OpenVaultDB account name" };';
    }
    if (url.endsWith("/firebase-firestore.js")) {
      body = body.replace(
        "export function getDocs() { return {}; }",
        "export function getDocs() { window.testAuth.vaultReads++; return { docs: [] }; }",
      );
    }
    return r.fulfill({ contentType: "text/javascript", body });
  });
  return seen;
}

test("Russian sign-in is lazy and a cancelled attempt cannot use its old destination", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const seen = await bootWithAuth(page);
  await page.goto(`${ORIGIN}/ru/`);
  await expect(page.getByRole("button", { name: "Войти", exact: true })).toBeVisible();
  expect(seen.some(url => url.includes("/vendor/sneat-sign-in/"))).toBe(false);

  await page.locator('[data-auth-cta][href="/my/apps"]').click();
  const dialog = page.getByRole("dialog", { name: "Вход" });
  await expect(dialog.getByRole("textbox", { name: "Электронная почта" })).toBeVisible();
  await dialog.getByRole("button", { name: "Продолжить через Google" }).click();
  await expect(dialog.getByText(/окно входа закрылось/i)).toBeVisible();
  await dialog.getByRole("button", { name: "Создать аккаунт" }).click();
  await dialog.getByRole("textbox", { name: "Электронная почта" }).fill("member@example.invalid");
  await dialog.getByLabel("Пароль", { exact: true }).fill("fake-pass");
  await dialog.getByRole("button", { name: "Создать аккаунт" }).click();
  await expect(dialog.getByText(/эта почта уже зарегистрирована/i)).toBeVisible();

  await page.evaluate(() => { (window as any).testAuth.defer = true; });
  await dialog.getByRole("button", { name: "Продолжить через GitHub" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).testAuth.githubScopes)).toEqual([[]]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(dialog.getByText(/ожидание завершения предыдущей попытки входа/i)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Войти", exact: true })).toBeDisabled();
  await page.evaluate(() => { (window as any).testAuth.resolve(); });
  await expect(dialog.getByRole("button", { name: "Войти", exact: true })).toBeEnabled();
  await expect(page).toHaveURL(`${ORIGIN}/ru/`);
  await expect(page.locator(".user-chip")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).testAuth.sessionChanges)).toEqual([]);

  await dialog.getByRole("textbox", { name: "Электронная почта" }).fill("member@example.invalid");
  await dialog.getByLabel("Пароль", { exact: true }).fill("fake-pass");
  await dialog.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page).toHaveURL(`${ORIGIN}/my/vaults`);
});

test("vault sign-in and GitHub repository consent request distinct scopes", async ({ page }) => {
  await bootWithAuth(page);
  await page.route("https://api.github.com/**", r => r.fulfill({ json: [] }));
  await page.goto(`${ORIGIN}/my/vaults/`);
  await page.locator(".btn-signin").first().click();
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await expect(page.locator(".user-chip")).toBeVisible();
  expect(await page.evaluate(() => ({ scopes: (window as any).testAuth.githubScopes, token: sessionStorage.getItem("gh_access_token") })))
    .toEqual({ scopes: [[]], token: null });

  await page.locator("[data-add-vault]").click();
  await page.locator('[data-addv-tab="github"]').click();
  await page.getByRole("button", { name: "Select my private repo" }).click();
  await expect.poll(() => page.evaluate(() => ({ scopes: (window as any).testAuth.githubScopes, scope: sessionStorage.getItem("gh_token_scope") })))
    .toEqual({ scopes: [[], ["repo"]], scope: "repo" });
});

for (const path of [
  "/my/vaults/",
  "/connect/?client_id=client.example&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&namespaceId=tasks&role=read",
]) {
  test(`sign-in dismissal waits for the Firebase session to settle on ${path.split("?")[0]}`, async ({ page }) => {
    await bootWithAuth(page);
    await page.goto(`${ORIGIN}${path}`);
    const opener = page.locator(".btn-signin").first();
    await expect(opener).toBeVisible();
    await page.evaluate(() => { (window as any).testAuth.holdCommit = true; });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    const github = dialog.getByRole("button", { name: "Continue with GitHub" });
    const close = dialog.getByRole("button", { name: "Close" });
    await github.click();
    await expect.poll(() => page.evaluate(() => typeof (window as any).testAuth.finishCommit)).toBe("function");

    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(close).toBeDisabled();
    await expect(dialog.getByText("Finishing sign-in…", { exact: true })).toBeVisible();
    await close.dispatchEvent("click");
    await page.mouse.click(5, 5); // Modal backdrop.
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => {
      const { sessionChanges, vaultReads } = (window as any).testAuth;
      return { sessionChanges, vaultReads };
    })).toEqual({ sessionChanges: [], vaultReads: 0 });

    if (path === "/my/vaults/") {
      await page.evaluate(() => { (window as any).testAuth.finishCommit(false); });
      await expect(dialog.getByText(/check your connection and try again/i)).toBeVisible();
      await expect(close).toBeEnabled();
      await close.click();
      await expect(dialog).toBeHidden();
      await expect(opener).toBeFocused();
      expect(await page.evaluate(() => (window as any).testAuth.vaultReads)).toBe(0);

      await page.evaluate(() => { (window as any).testAuth.holdCommit = false; });
      await opener.click();
      await github.click();
      await expect(page.locator(".user-chip")).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as any).testAuth.vaultReads)).toBe(1);
    } else {
      await page.evaluate(() => { (window as any).testAuth.finishCommit(true); });
      await expect(page).toHaveURL(`${ORIGIN}/my/vaults`);
    }
  });
}

for (const path of ["/", "/ru/"]) {
  test(`mobile header keeps sign-in, account actions and navigation visible on ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await bootWithAuth(page, true);
    await page.goto(`${ORIGIN}${path}`);
    const header = page.locator(".site-header");
    const navToggle = header.locator(".nav-toggle");

    async function checkHeader(signedIn: boolean) {
      const accountSelectors = signedIn ? [".user-chip", ".btn-signout"] : [".btn-signin"];
      await expect(header.locator(accountSelectors[0])).toBeVisible();
      for (const width of [320, 340, 375, 401, 420, 480]) {
        await page.setViewportSize({ width, height: 568 });
        let previousRight = 0;
        for (const selector of [".brand", ...accountSelectors, ".lang-switch", ".nav-toggle"]) {
          const control = header.locator(selector);
          const box = (await control.boundingBox())!;
          expect(box.x, `${selector} overlaps the preceding control at ${width}px`).toBeGreaterThanOrEqual(previousRight);
          expect(box.x + box.width, `${selector} clips at ${width}px`).toBeLessThanOrEqual(width);
          expect(await atCentre(control), `${selector} is an available target at ${width}px`).toBe(true);
          previousRight = box.x + box.width;
        }
        if (signedIn) {
          const avatar = (await header.locator(".user-avatar").boundingBox())!;
          const chip = (await header.locator(".user-chip").boundingBox())!;
          expect(avatar.x + avatar.width, `account avatar clips at ${width}px`).toBeLessThanOrEqual(chip.x + chip.width);
        }
      }
    }

    await checkHeader(true);
    await page.setViewportSize({ width: 320, height: 568 });
    await header.locator(".btn-signout").click();
    await checkHeader(false);
    await page.setViewportSize({ width: 320, height: 568 });

    await navToggle.click();
    await expect(header.locator(".nav")).toBeVisible();
    await navToggle.click();
    await header.locator(".btn-signin").click();
    await expect(page.getByRole("dialog").locator("sneat-sign-in button[type=submit]")).toBeVisible();
  });
}
