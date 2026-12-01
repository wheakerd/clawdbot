import { writeFile } from "node:fs/promises";
import path from "node:path";
import { type devices, type Locator, type Page, webkit } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import type { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

export async function samplePhoneDictation(
  page: Page,
  surface: Locator,
  artifactDir: string,
  entry: string,
  stage: string,
  capture = true,
) {
  const geometry = await surface.evaluate((element) => {
    const composer = element.getBoundingClientRect();
    const rect = (selector: string) => {
      const node = element.querySelector<HTMLElement>(selector);
      if (!node?.getClientRects().length) {
        return null;
      }
      const box = node.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      return {
        x,
        y,
        right: composer.right - box.right,
        bottom: composer.bottom - y,
        top: box.top,
        end: box.bottom,
        hit: node.contains(document.elementFromPoint(x, y)),
      };
    };
    return {
      viewport: { width: innerWidth, height: innerHeight },
      resting: element.getAttribute("data-composer-layout"),
      ipad: document.documentElement.hasAttribute("data-ipad-browser"),
      keyboard: document.documentElement.hasAttribute("data-shell-keyboard"),
      focused:
        element.querySelector(".agent-chat__composer-combobox textarea") === document.activeElement,
      footer: getComputedStyle(element.querySelector(".agent-chat__composer-footer")!).padding,
      mic: rect(".chat-talk-control .chat-send-btn"),
      talk: rect(".chat-send-btn--talk-idle"),
      abort: rect(".chat-send-btn--stop"),
      send: rect(".chat-send-btn--send"),
      wave: rect(".agent-chat__voice-activity[data-status=listening]"),
    };
  });
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
    const browser = page.context().browser()?.browserType().name() ?? "webkit";
    console.info(browser, entry, stage, JSON.stringify(geometry));
    if (!capture) {
      return geometry;
    }
    const frame = await takeControlUiScreenshotFrame(page, surface, [], {
      animations: "disabled",
    });
    await writeFile(path.join(artifactDir, `${browser}-${entry}-${stage}.png`), frame.png);
  }
  return geometry;
}

const desktopSafari =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

export async function withWebKitPhone(
  suite: { server: { baseUrl: string }; artifactDir: string },
  options: Parameters<typeof webkit.launchPersistentContext>[1],
  label: string,
  run: (page: Page, baseUrl: string) => Promise<void>,
) {
  // WebKit’s ephemeral context cannot store attachment blobs in IndexedDB.
  const context = await webkit.launchPersistentContext("", {
    ...options,
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on("pageerror", (error) => console.error("WebKit page error", error.message));
    try {
      // Serve the same built product fixture offline in WebKit. The mock
      // Gateway takes precedence for its bootstrap URL; no browser egress.
      const fixtureOrigin = "http://localhost:8812";
      await page.route(/^https?:/, async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== fixtureOrigin || route.request().method() !== "GET") {
          await route.abort();
          return;
        }
        const ownedUrl = new URL(suite.server.baseUrl);
        ownedUrl.pathname = url.pathname;
        ownedUrl.search = url.search;
        const asset = await fetch(ownedUrl, { redirect: "error" });
        await route.fulfill({
          status: asset.status,
          contentType: asset.headers.get("content-type") ?? undefined,
          body: Buffer.from(await asset.arrayBuffer()),
        });
      });
      await run(page, fixtureOrigin + "/");
    } catch (error) {
      await page.screenshot({
        path: path.join(suite.artifactDir, `webkit-${label}-diagnostic.png`),
      });
      throw error;
    }
  } finally {
    await context.close();
  }
}

const safariPhoneCases = ([false, true] as const).flatMap((desktop) =>
  (["resting", "dismissed", "focused"] as const).map((state) => ({
    name: (desktop ? "desktop-safari-" : "iphone-") + state,
    desktop,
    state,
  })),
);

const safariPhone = (phone: (typeof devices)[string], desktop: boolean) => ({
  ...phone,
  viewport: { width: 402, height: 874 },
  deviceScaleFactor: 3,
  userAgent: desktop ? desktopSafari : phone.userAgent,
});

type PhoneSample = Awaited<ReturnType<typeof samplePhoneDictation>>;

export async function assertSafariPhoneGap(
  {
    idle,
    recording,
    transcript,
  }: { idle: PhoneSample; recording: PhoneSample; transcript: PhoneSample },
  safari: { desktop: boolean; focused: boolean },
  entry: "empty" | "draft",
  textarea: Locator,
  sample: (stage: string) => Promise<PhoneSample>,
) {
  for (const stage of [idle, recording, transcript]) {
    expect.soft(stage.viewport).toEqual({ width: 402, height: 874 });
    expect.soft(stage.ipad).toBe(safari.desktop);
    expect.soft(stage.keyboard).toBe(false);
  }
  expect(idle.focused).toBe(safari.focused);
  expect.soft(idle.send!.right).toBeCloseTo(safari.desktop && idle.focused ? 43 : 9, 0);
  for (const stage of [recording, transcript]) {
    expect.soft(stage.send?.hit).toBe(true);
    expect.soft(stage.send!.right).toBeCloseTo(safari.desktop && stage.focused ? 43 : 9, 0);
    if (safari.desktop || !safari.focused) {
      expect.soft(stage.focused).toBe(safari.focused);
      expect.soft(stage.mic!.x).toBeCloseTo(idle.mic!.x, 0);
      expect.soft(stage.send!.x).toBeCloseTo(idle.send!.x, 0);
    }
  }
  // With desktop Safari identity, iPad's floating accessory can be present
  // without a viewport resize. The real focus transition must keep its gutter.
  if (safari.desktop && entry === "draft" && !safari.focused) {
    await textarea.focus();
    const focused = await sample("refocused");
    expect(focused.focused).toBe(true);
    expect(focused.keyboard).toBe(false);
    expect(focused.send!.right).toBeCloseTo(43, 0);
    await textarea.blur();
    const blurred = await sample("reblurred");
    expect(blurred.focused).toBe(false);
    expect(blurred.keyboard).toBe(false);
    expect(blurred.send!.right).toBeCloseTo(9, 0);
  }
}

export function defineSafariPhoneGapCases(
  suite: ReturnType<typeof createControlUiE2eSuite>,
  phone: (typeof devices)[string],
  run: (page: Page, scenario: (typeof safariPhoneCases)[number], baseUrl?: string) => Promise<void>,
) {
  async function exercise(
    page: Page,
    scenario: (typeof safariPhoneCases)[number],
    baseUrl?: string,
  ) {
    await page.addInitScript((desktopIdentity) => {
      Object.defineProperty(navigator, "platform", {
        value: desktopIdentity ? "MacIntel" : "iPhone",
      });
      Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
    }, scenario.desktop);
    await run(page, scenario, baseUrl);
  }
  it.each(safariPhoneCases)("keeps the existing-chat 402px inset: $name", (scenario) =>
    suite.withPage(safariPhone(phone, scenario.desktop), ({ page }) => exercise(page, scenario)),
  );
  it.skipIf(process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1").each(safariPhoneCases)(
    "keeps the existing-chat 402px inset in WebKit: $name",
    (scenario) =>
      withWebKitPhone(suite, safariPhone(phone, scenario.desktop), scenario.name, (page, baseUrl) =>
        exercise(page, scenario, baseUrl),
      ),
  );
}
