import path from "node:path";
import { expect, it } from "vitest";
import {
  readQaBootstrapScenarioCatalog,
  readQaE2eScenarios,
  readQaScenarioById,
} from "../../extensions/qa-lab/test-api.js";
import { tuiPtyTestFiles } from "../vitest/vitest.test-shards.mjs";
import {
  controlUiE2eTestGlobs,
  getRepositoryFileInventory,
  getUiE2eRealGatewayTestFiles,
} from "../vitest/vitest.ui-paths.mjs";

it("links each repository E2E file to its QA runner without counting code references", () => {
  const inventory = getRepositoryFileInventory();
  if (!inventory) {
    throw new Error("Cannot inspect the repository E2E inventory");
  }
  const candidateOnly = new Set([
    "test/e2e/qa-lab/plugins/feishu-crabline.real-gateway.candidate.e2e.test.mts",
    "test/e2e/qa-lab/plugins/slack-crabline-roundtrip.candidate.e2e.test.mts",
  ]);
  const browser = new Set(getUiE2eRealGatewayTestFiles());
  const expected = new Map<string, string>();
  for (const file of inventory) {
    if (
      candidateOnly.has(file) ||
      (!/\.e2e\.test\.[cm]?[jt]sx?$/u.test(file) && file !== "src/gateway/gateway.test.ts")
    ) {
      continue;
    }
    const playwright =
      browser.has(file) || controlUiE2eTestGlobs.some((glob) => path.matchesGlob(file, glob));
    expected.set(
      file,
      playwright ? "playwright" : tuiPtyTestFiles.includes(file) ? "pty" : "vitest",
    );
  }
  const linked = new Map<string, string>();
  const catalog = readQaBootstrapScenarioCatalog().scenarios;
  for (const { execution } of catalog) {
    if (
      execution.kind === "script" &&
      execution.path === "test/e2e/qa-lab/tui/tui-pty-evidence-producer.ts"
    ) {
      const cases = execution.config?.tuiPtyCases;
      if (Array.isArray(cases)) {
        for (const entry of cases) {
          if (entry.testFile.endsWith(".e2e.test.ts")) {
            linked.set(entry.testFile, "pty");
          }
        }
      }
    } else if (
      (execution.kind === "vitest" || execution.kind === "playwright") &&
      (execution.path.endsWith(".e2e.test.ts") || expected.has(execution.path))
    ) {
      expect(execution.kind, execution.path).toBe(expected.get(execution.path));
      linked.set(execution.path, execution.kind);
    }
  }
  for (const { execution } of readQaE2eScenarios()) {
    expect(linked.has(execution.path), execution.path).toBe(false);
    linked.set(execution.path, execution.config?.tuiPty === true ? "pty" : execution.kind);
  }
  expect(linked).toEqual(expected);
});

it("exposes native E2E scenarios only by explicit ID alongside curated scenarios", () => {
  const id = "e2e-ui-src-e2e-about";
  const curated = readQaBootstrapScenarioCatalog().scenarios;
  const selected = readQaBootstrapScenarioCatalog([id]).scenarios;
  expect(selected).toHaveLength(curated.length + 1);
  expect(selected.at(-1)).toBe(readQaScenarioById(id));
  expect(selected.at(-1)?.execution).toEqual({
    kind: "playwright",
    path: "ui/src/e2e/about.e2e.test.ts",
  });
  expect(() => readQaScenarioById("e2e-../../not-a-test")).toThrow("unknown qa scenario");
});
