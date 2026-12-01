import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";

export async function samplePhoneDictation(
  page: Page,
  surface: Locator,
  artifactDir: string,
  entry: string,
  stage: string,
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
    const frame = await takeControlUiScreenshotFrame(page, surface, [], {
      animations: "disabled",
    });
    await writeFile(path.join(artifactDir, `${browser}-${entry}-${stage}.png`), frame.png);
  }
  return geometry;
}
