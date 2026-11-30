import { describe, expect, it } from "vitest";
import {
  computeWindowHash,
  findDuplicateOpenTabGroups,
  getTimeframeLabel,
  isWithinActiveHours,
  matchesSearchQuery,
  normalizeUrlForDedupe,
  parseSearchQuery,
  unwrapForeignSuspenderUrl,
} from "../src/shared/core.ts";
import { DEFAULT_SETTINGS } from "../src/shared/defaults.ts";
import {
  detectAndParseImport,
  exportAsRichHtmlClipboard,
  exportSettingsJson,
  parseSettingsJson,
  previewImportData,
} from "../src/shared/import-export.ts";

describe("URL dedupe normalization and duplicate groups", () => {
  it("strips tracking parameters and applies per-prefix hash/query rules", () => {
    expect(
      normalizeUrlForDedupe("https://example.com/post?id=42&utm_source=twitter&fbclid=abc#section", {
        stripTracking: true,
      })
    ).toBe("https://example.com/post?id=42#section");

    expect(
      normalizeUrlForDedupe("https://docs.example.com/page?v=1#top", {
        stripTracking: true,
        rules: [{ prefix: "https://docs.example.com/", ignoreHash: true, ignoreQuery: true }],
      })
    ).toBe("https://docs.example.com/page");
  });

  it("groups duplicate open tabs while preserving pinned/active tab as keep", () => {
    const groups = findDuplicateOpenTabGroups(
      [
        {
          id: 1,
          tabs: [
            { id: 10, url: "https://example.com/?utm_source=a", title: "Dup" },
            { id: 11, url: "https://example.com/", title: "Pinned", pinned: true },
          ],
        },
      ],
      { stripTracking: true }
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].keep.id).toBe(11);
    expect(groups[0].duplicates.map((d) => d.id)).toEqual([10]);
  });
});

describe("Foreign suspender unwrapping", () => {
  it("unwraps query-based and hash-based parked URLs", () => {
    expect(unwrapForeignSuspenderUrl("chrome-extension://abcdef/suspended.html?url=https%3A%2F%2Fnews.ycombinator.com%2F")).toBe(
      "https://news.ycombinator.com/"
    );
    expect(unwrapForeignSuspenderUrl("chrome-extension://abcdef/parked.html#uri=https%3A%2F%2Fgithub.com%2F")).toBe(
      "https://github.com/"
    );
    expect(unwrapForeignSuspenderUrl("https://regular.dev/page")).toBe("https://regular.dev/page");
  });
});

describe("Search Query DSL", () => {
  it("supports t:, u:, -negation, OR, /regex/, and source filters", () => {
    const q1 = parseSearchQuery('t:react -u:reddit OR /vitest/i');
    expect(matchesSearchQuery(q1, "React Docs", "https://react.dev", "open")).toBe(true);
    expect(matchesSearchQuery(q1, "React Thread", "https://reddit.com/r/reactjs", "open")).toBe(false);
    expect(matchesSearchQuery(q1, "Vitest Guide", "https://vitest.dev", "snapshot")).toBe(true);

    const q2 = parseSearchQuery("s:saved github");
    expect(matchesSearchQuery(q2, "GitHub", "https://github.com", "open")).toBe(false);
    expect(matchesSearchQuery(q2, "GitHub", "https://github.com", "collection")).toBe(true);
  });
});

describe("Window hash, timeframe grouping, and Active Hours", () => {
  it("computes order-independent window hashes", () => {
    const h1 = computeWindowHash(["https://b.com", "https://a.com"]);
    const h2 = computeWindowHash(["https://a.com", "https://b.com"]);
    expect(h1).toBe(h2);
  });

  it("buckets timestamps into Today, Yesterday, and Older", () => {
    const now = new Date(2026, 10, 29, 15, 0, 0).getTime();
    expect(getTimeframeLabel(now - 3600_000, now)).toBe("Today");
    expect(getTimeframeLabel(now - 24 * 3600_000, now)).toBe("Yesterday");
    expect(getTimeframeLabel(new Date(2026, 0, 10).getTime(), now)).toBe("Older");
  });

  it("checks Active Hours schedule including day-of-week", () => {
    const sunday10am = new Date(2026, 10, 29, 10, 0, 0).getTime(); // Sunday = 0
    expect(
      isWithinActiveHours({ enabled: true, days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }, sunday10am)
    ).toBe(false);
    expect(
      isWithinActiveHours({ enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: "09:00", end: "18:00" }, sunday10am)
    ).toBe(true);
  });
});

describe("Raindrop CSV, import preview, rich HTML copy, and settings JSON", () => {
  it("parses Raindrop.io CSV exports into collections", () => {
    const csv = [
      "id,title,note,excerpt,url,folder,tags,created,favorite",
      '1,"MDN Web Docs","Great reference","","https://developer.mozilla.org","Dev","docs,web",2026-01-01,true',
      '2,"Vite","","Fast bundler","https://vite.dev","Dev","build",2026-01-02,false',
    ].join("\n");
    const parsed = detectAndParseImport(csv);
    expect(parsed.source).toBe("raindrop");
    expect(parsed.collections).toHaveLength(1);
    expect(parsed.collections![0].title).toBe("Dev");
    expect(parsed.collections![0].items).toHaveLength(2);
    expect(parsed.collections![0].items[0].starred).toBe(true);
    expect(parsed.collections![0].items[0].tags).toEqual(["docs", "web"]);

    const preview = previewImportData(csv);
    expect(preview.sourceLabel).toBe("Raindrop.io");
    expect(preview.collectionCount).toBe(1);
    expect(preview.tabCount).toBe(2);
  });

  it("exports rich HTML clipboard list and round-trips settings JSON", () => {
    const html = exportAsRichHtmlClipboard([
      {
        id: "s1",
        t: 1,
        updatedAt: 1,
        kind: "named",
        name: "Test",
        runId: "r1",
        windows: [{ tabs: [{ url: "https://example.com", title: "Example & More" }] }],
        windowCount: 1,
        tabCount: 1,
        sig: "",
      },
    ]);
    expect(html).toBe('<ul><li><a href="https://example.com">Example &amp; More</a></li></ul>');

    const json = exportSettingsJson({ ...DEFAULT_SETTINGS, suspenderDebounceSec: 3, driveClientSecret: "super-secret" });
    expect(json).not.toContain("super-secret");
    const patch = parseSettingsJson(json, DEFAULT_SETTINGS);
    expect(patch.suspenderDebounceSec).toBe(3);
  });

  it("unwraps parked collection item URLs before restorable filtering", () => {
    const kiboJson = JSON.stringify({
      format: "kibo",
      version: 1,
      sessions: [],
      collections: [
        {
          id: "c1",
          title: "Col",
          items: [
            {
              id: "i1",
              url: "chrome-extension://abcdef/suspended.html?url=https%3A%2F%2Fexample.com%2F",
              title: "Parked",
            },
          ],
        },
      ],
    });
    const parsed = detectAndParseImport(kiboJson);
    expect(parsed.collections).toHaveLength(1);
    expect(parsed.collections![0].items[0].url).toBe("https://example.com/");
  });
});
