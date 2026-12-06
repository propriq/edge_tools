import { describe, expect, it } from "vitest";
import {
  applyWindowAppearance,
  getAvailableMonoFontPresets,
  getTermThemes,
  getUiThemes,
  normalizeMonoFontId,
  registerTermTheme,
  registerUiTheme,
  resolveMonoFontFamily,
  resolveTermTheme,
} from "../themes";

describe("Decoupled Theme Registries", () => {
  it("resolves follow terminal theme from active UI theme and allows extension", () => {
    const lightFollow = resolveTermTheme("follow", "warm-light");
    expect(lightFollow.id).toBe("soft-light");
    const darkFollow = resolveTermTheme("follow", "soft-dark");
    expect(darkFollow.id).toBe("slate-dark");

    const beforeUi = getUiThemes().length;
    registerUiTheme({
      id: "custom-test",
      name: "自定义测试",
      mode: "dark",
      defaultTerm: "nord-dark",
      swatch: ["#000", "#111", "#222"],
      vars: { "--bg": "#000" },
    });
    expect(getUiThemes().length).toBe(beforeUi + 1);
    expect(resolveTermTheme("follow", "custom-test").id).toBe("nord-dark");

    const beforeTerm = getTermThemes().length;
    registerTermTheme({
      id: "custom-term",
      name: "自定义终端",
      swatch: ["#000", "#fff", "#0f0"],
      vars: { "--term-bg": "#000" },
    });
    expect(getTermThemes().length).toBe(beforeTerm + 1);
  });

  it("applies shared window appearance tokens for theme, log font size, weight, and monospace font", () => {
    const term = applyWindowAppearance(
      { uiTheme: "soft-dark", termTheme: "follow", fontSize: 14 },
      "jetbrains",
      500,
    );
    expect(term.id).toBe("slate-dark");
    expect(document.documentElement.dataset.theme).toBe("soft-dark");
    expect(document.documentElement.style.getPropertyValue("--log-fs")).toBe("14px");
    expect(document.documentElement.style.getPropertyValue("--log-fw")).toBe("500");
    expect(document.documentElement.style.getPropertyValue("--font-mono")).toContain("JetBrains Mono Variable");

    // All bundled cross-platform variable fonts resolve cleanly and legacy IDs remain compatible
    const bundled = getAvailableMonoFontPresets().filter((p) => p.bundled);
    expect(bundled.length).toBeGreaterThanOrEqual(5);
    expect(normalizeMonoFontId("jetbrains")).toBe("default");
    expect(resolveMonoFontFamily("fira")).toContain("Fira Code Variable");
    expect(resolveMonoFontFamily("source-code")).toContain("Source Code Pro Variable");
    expect(resolveMonoFontFamily("roboto-mono")).toContain("Roboto Mono Variable");
    expect(resolveMonoFontFamily("inconsolata")).toContain("Inconsolata Variable");
  });
});
