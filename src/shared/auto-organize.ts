/**
 * Auto-Organize Engine:
 * - Deterministic domain/path/temporal rule matcher (from Pinako auto-organize-engine.js)
 * - Local self-learning category corrections (from TabAutopilot)
 * - Chrome Built-in On-Device AI LanguageModel fallback (from TabAutopilot)
 * - Tab Overload Index (from ATO)
 */

import { DEFAULT_HEURISTIC_RULES, type HeuristicRule } from "./heuristic-rules.ts";
import type { TabGroupColor } from "./types.ts";

const PATH_TOKEN_STOP_LIST = new Set([
  "index", "html", "htm", "php", "aspx", "jsp", "main", "home", "page", "default",
  "http", "https", "www", "com", "org", "net", "about", "contact", "login", "signin",
  "logout", "signup", "register", "help", "support", "faq", "search", "results",
  "view", "viewtopic", "watch", "play", "show", "read", "article", "articles",
  "post", "posts", "category", "categories", "tag", "tags", "tagged", "user", "users",
  "profile", "feed", "rss", "atom", "sitemap", "privacy", "terms", "tos", "en", "de",
  "fr", "es", "pt", "it", "ja", "zh", "ru", "app", "apps", "api", "v1", "v2", "v3",
  "docs", "doc", "documentation", "www2", "m", "mobile", "share", "sharing",
]);

export const CATEGORY_COLOR_MAP: Record<string, TabGroupColor> = {
  Programming: "purple",
  AI: "cyan",
  Research: "blue",
  Reference: "grey",
  News: "red",
  "Tech News": "orange",
  Social: "pink",
  Shopping: "yellow",
  Video: "red",
  Music: "green",
  Podcasts: "green",
  Design: "pink",
  Finance: "green",
  "Email & Comms": "blue",
  Productivity: "blue",
  "Cloud & Hosting": "cyan",
  Learning: "yellow",
  Travel: "cyan",
  Gaming: "purple",
  Articles: "orange",
  Government: "grey",
};

export interface ClassifiableTab {
  id: number;
  url: string;
  title: string;
  dateAdded?: number;
}

export function extractPathTokens(url: string): string[] {
  if (!url) return [];
  try {
    const u = new URL(url);
    const segs = u.pathname.split(/[\/\-_.+]+/).map((s) => s.toLowerCase());
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of segs) {
      if (s.length < 4 || /^\d+$/.test(s) || PATH_TOKEN_STOP_LIST.has(s) || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  } catch {
    return [];
  }
}

export function ruleMatchesUrl(rule: HeuristicRule, url: string): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const hostname = u.hostname.toLowerCase();
  const urlPath = u.pathname;

  const matchDomain = rule.match?.domain;
  if (matchDomain) {
    const md = matchDomain.toLowerCase();
    if (md.startsWith("*.")) {
      if (!hostname.endsWith(md.slice(1))) return false;
    } else if (hostname !== md && !hostname.endsWith("." + md)) {
      return false;
    }
  }

  const matchPath = rule.match?.path;
  if (matchPath) {
    const escaped = matchPath.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    if (!new RegExp("^" + escaped + "$").test(urlPath)) return false;
  }
  return true;
}

export function applyHeuristicsToItems<T extends { url: string }>(
  items: T[],
  rules: HeuristicRule[] = DEFAULT_HEURISTIC_RULES
): {
  matched: Array<{ item: T; ruleId: string; target: string; confidence: string }>;
  unmatched: T[];
} {
  const matched: Array<{ item: T; ruleId: string; target: string; confidence: string }> = [];
  const unmatched: T[] = [];
  for (const item of items) {
    let hit: HeuristicRule | null = null;
    for (const rule of rules) {
      if (rule.confidence === "low" || rule.type === "temporal") continue;
      if (ruleMatchesUrl(rule, item.url)) {
        hit = rule;
        break;
      }
    }
    if (hit) {
      matched.push({ item, ruleId: hit.ruleId, target: hit.target, confidence: hit.confidence });
    } else {
      unmatched.push(item);
    }
  }
  return { matched, unmatched };
}

// ============================================================================
// Self-Learning Category Corrections (from TabAutopilot)
// ============================================================================
const CORRECTIONS_KEY = "categoryCorrections";

export interface CategoryCorrection {
  url: string;
  domain: string;
  originalCategory: string;
  correctedCategory: string;
  correctedAt: number;
}

export async function getCategoryCorrections(): Promise<CategoryCorrection[]> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return [];
  const data = await chrome.storage.local.get(CORRECTIONS_KEY);
  return Array.isArray(data[CORRECTIONS_KEY]) ? (data[CORRECTIONS_KEY] as CategoryCorrection[]) : [];
}

export async function recordCategoryCorrection(
  url: string,
  originalCategory: string,
  correctedCategory: string
): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;
  let domain = "";
  try {
    domain = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return;
  }
  const list = await getCategoryCorrections();
  const idx = list.findIndex((c) => c.url === url);
  const entry: CategoryCorrection = {
    url,
    domain,
    originalCategory,
    correctedCategory,
    correctedAt: Date.now(),
  };
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  await chrome.storage.local.set({ [CORRECTIONS_KEY]: list.slice(-500) });
}

// ============================================================================
// Chrome Built-In On-Device AI (LanguageModel / Gemini Nano)
// ============================================================================
export type OnDeviceAiStatus = "available" | "downloadable" | "downloading" | "unavailable";

interface LanguageModelGlobal {
  availability?: () => Promise<string>;
  create?: (opts?: { systemPrompt?: string }) => Promise<{
    prompt: (text: string) => Promise<string>;
    destroy?: () => void;
  }>;
}

export async function getOnDeviceAiStatus(): Promise<OnDeviceAiStatus> {
  const g = globalThis as unknown as {
    LanguageModel?: LanguageModelGlobal;
    ai?: { languageModel?: { capabilities?: () => Promise<{ available?: string }> } };
  };
  if (g.LanguageModel?.availability) {
    try {
      const av = await g.LanguageModel.availability();
      if (av === "available" || av === "readily") return "available";
      if (av === "downloadable" || av === "after-download") return "downloadable";
      if (av === "downloading") return "downloading";
    } catch {
      return "unavailable";
    }
  }
  if (g.ai?.languageModel?.capabilities) {
    try {
      const cap = await g.ai.languageModel.capabilities();
      if (cap.available === "readily") return "available";
      if (cap.available === "after-download") return "downloadable";
    } catch {
      return "unavailable";
    }
  }
  return "unavailable";
}

export async function classifyWithOnDeviceAi(
  tabs: ClassifiableTab[],
  timeoutMs = 6000
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!tabs.length) return out;
  const g = globalThis as unknown as { LanguageModel?: LanguageModelGlobal };
  if (!g.LanguageModel?.create) return out;

  const status = await getOnDeviceAiStatus();
  if (status !== "available") return out;

  let session: { prompt: (text: string) => Promise<string>; destroy?: () => void } | null = null;
  try {
    session = await g.LanguageModel.create({
      systemPrompt:
        'Classify each browser tab into a short 1-2 word topic category (e.g. Programming, Research, Shopping, News, Video, Design, Finance, Productivity). Return ONLY JSON: {"categories":{"<id>":"<Category>"}}',
    });
    const input = tabs.slice(0, 25).map((t) => ({ id: t.id, title: t.title.slice(0, 80), url: t.url.slice(0, 120) }));
    const raw = await Promise.race([
      session.prompt(JSON.stringify(input)),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("AI timeout")), timeoutMs)),
    ]);
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]) as { categories?: Record<string, string> };
      if (parsed.categories) {
        for (const [idStr, cat] of Object.entries(parsed.categories)) {
          const id = Number(idStr);
          if (Number.isFinite(id) && typeof cat === "string" && cat.trim()) {
            out.set(id, cat.trim().slice(0, 32));
          }
        }
      }
    }
  } catch {
    // Graceful fallback when model unavailable or timed out
  } finally {
    session?.destroy?.();
  }
  return out;
}

// ============================================================================
// Tab Overload Index (from ATO)
// ============================================================================
export interface TabOverloadMetrics {
  looseCount: number;
  band: "green" | "orange" | "red";
  percent: number;
}

const OVERLOAD_THRESHOLDS = { q1: 4, median: 8, q3: 14 };

export function computeTabOverload(
  tabs: Array<{ pinned?: boolean; groupId?: number }>
): TabOverloadMetrics {
  const looseCount = tabs.filter((t) => !t.pinned && (t.groupId == null || t.groupId === -1)).length;
  const { q1, median, q3 } = OVERLOAD_THRESHOLDS;
  const band: TabOverloadMetrics["band"] =
    looseCount < median ? "green" : looseCount < q3 ? "orange" : "red";
  const stops = [0, q1, median, q3, 20];
  const clamped = Math.max(0, Math.min(looseCount, 20));
  let percent = 100;
  for (let i = 1; i < stops.length; i++) {
    if (clamped <= stops[i]) {
      percent = Math.round((i - 1 + (clamped - stops[i - 1]) / (stops[i] - stops[i - 1])) * 25);
      break;
    }
  }
  return { looseCount, band, percent };
}
