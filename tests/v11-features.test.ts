import { describe, expect, it } from "vitest";
import {
  applyHeuristicsToItems,
  computeTabOverload,
  extractPathTokens,
  ruleMatchesUrl,
} from "../src/shared/auto-organize.ts";
import { readJsonBlob } from "../src/shared/backup-stream.ts";
import { isRealEnter } from "../src/shared/key-utils.ts";

describe("v1.1 ported utilities", () => {
  it("guards Enter key against IME composition", () => {
    expect(isRealEnter({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(true);
    expect(isRealEnter({ key: "Enter", isComposing: true, keyCode: 13 })).toBe(false);
    expect(isRealEnter({ key: "Enter", isComposing: false, keyCode: 229 })).toBe(false);
    expect(isRealEnter({ key: "Escape", isComposing: false, keyCode: 27 })).toBe(false);
  });

  it("reads JSON blobs via both direct and chunked streaming paths", async () => {
    const sample = { ok: true, name: 'Tab"Vault', items: [1, 2, 3], nested: { a: "b" } };
    const blob = new Blob([JSON.stringify(sample)], { type: "application/json" });
    expect(await readJsonBlob(blob)).toEqual(sample);
    expect(await readJsonBlob(blob, { small: 10, window: 16 })).toEqual(sample);
  });

  it("classifies URLs deterministically using heuristic rules and path tokens", () => {
    const { matched, unmatched } = applyHeuristicsToItems([
      { id: 1, url: "https://github.com/hamsa0x7/tabvault" },
      { id: 2, url: "https://www.amazon.com/Some-Product/dp/B09XYZ1234" },
      { id: 3, url: "https://www.irs.gov/forms-pubs" },
      { id: 4, url: "https://obscure-blog.example.org/posts/custom-post" },
    ]);

    expect(matched.map((m) => [m.item.id, m.target])).toEqual([
      [1, "Programming"],
      [2, "Shopping"],
      [3, "Government"],
    ]);
    expect(unmatched.map((u) => u.id)).toEqual([4]);
    expect(extractPathTokens("https://example.com/watch/typescript-guide/index.html")).toEqual([
      "typescript",
      "guide",
    ]);
    expect(
      ruleMatchesUrl(
        { ruleId: "sp-ep", type: "url-pattern", match: { domain: "open.spotify.com", path: "/episode/*" }, target: "Podcasts", confidence: "high", source: "default" },
        "https://open.spotify.com/episode/123"
      )
    ).toBe(true);
  });

  it("computes Tab Overload Index bands excluding pinned and grouped tabs", () => {
    const green = computeTabOverload([
      { pinned: true, groupId: -1 },
      { pinned: false, groupId: 5 },
      { pinned: false, groupId: -1 },
    ]);
    expect(green.looseCount).toBe(1);
    expect(green.band).toBe("green");

    const orange = computeTabOverload(Array.from({ length: 10 }, () => ({ pinned: false, groupId: -1 })));
    expect(orange.looseCount).toBe(10);
    expect(orange.band).toBe("orange");

    const red = computeTabOverload(Array.from({ length: 16 }, () => ({ pinned: false, groupId: -1 })));
    expect(red.looseCount).toBe(16);
    expect(red.band).toBe("red");
  });
});
