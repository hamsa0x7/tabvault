import type {
  DedupeUrlRule,
  RecoveryState,
  SavedTab,
  SavedTabGroup,
  SavedWindow,
  SessionSnapshot,
  Settings,
  SnapshotMeta,
  SuspenderActiveHours,
  TabGroupColor,
} from "./types.ts";

export const HOUR = 3600_000;
export const DAY = 24 * HOUR;

const VALID_GROUP_COLORS: Set<string> = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);

export function uid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

/** URLs we can safely reopen in a browser tab. */
export function isRestorable(url: string): boolean {
  if (typeof url !== "string" || url.length > 8192) return false;
  return /^(https?|ftp):\/\//i.test(url);
}

export function isNewTabUrl(url: string): boolean {
  return (
    !url ||
    /^(chrome:\/\/newtab|chrome:\/\/new-tab-page|edge:\/\/newtab|brave:\/\/newtab|about:blank|about:newtab)/i.test(
      url
    )
  );
}

export function isBrowserFeatureUrl(url: string): boolean {
  return /^(chrome|edge|brave|chrome-extension|devtools|view-source):/i.test(url);
}

export function isTrivial(url: string): boolean {
  return isNewTabUrl(url);
}

export function matchesWildcard(url: string, pattern: string): boolean {
  const trimmed = pattern.trim().slice(0, 512);
  if (!trimmed) return false;
  const collapsed = trimmed.replace(/\*+/g, "*");
  const escaped = collapsed.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  try {
    return new RegExp(`^${escaped}$`, "i").test(url);
  } catch {
    return false;
  }
}

export function shouldIgnoreUrl(url: string, settings: Pick<Settings, "ignoreUrlPatterns" | "ignoreNewTabs" | "ignoreBrowserFeatureTabs">): boolean {
  if (!url) return true;
  if (settings.ignoreNewTabs && isNewTabUrl(url)) return true;
  if (settings.ignoreBrowserFeatureTabs && isBrowserFeatureUrl(url)) return true;
  return settings.ignoreUrlPatterns.some((p) => matchesWildcard(url, p));
}

export function normalizeGroupColor(c?: string): TabGroupColor {
  if (c && VALID_GROUP_COLORS.has(c)) return c as TabGroupColor;
  return "grey";
}

export function cleanTab(
  t: Partial<SavedTab> & { pendingUrl?: string; groupId?: number },
  keepTabId = false
): SavedTab {
  const url = String(t.pendingUrl || t.url || "").trim();
  const out: SavedTab = {
    url,
    title: String(t.title || url).slice(0, 500),
  };
  if (keepTabId && typeof t.id === "number") out.id = t.id;
  if (t.pinned) out.pinned = true;
  if (t.active) out.active = true;
  if (t.discarded) out.discarded = true;
  if (typeof t.groupKey === "number" && t.groupKey >= 0) out.groupKey = t.groupKey;
  else if (typeof t.groupId === "number" && t.groupId >= 0) out.groupKey = t.groupId;
  if (t.favIconUrl && t.favIconUrl.length < 2048) out.favIconUrl = t.favIconUrl;
  return out;
}

export function cleanWindow(
  w: Partial<SavedWindow> & { tabs?: Array<Partial<SavedTab> & { pendingUrl?: string; groupId?: number }> },
  filterOpts?: Pick<Settings, "ignoreUrlPatterns" | "ignoreNewTabs" | "ignoreBrowserFeatureTabs" | "compressFavicons">,
  keepTabId = false
): SavedWindow {
  let tabs = (w.tabs || []).map((t) => cleanTab(t, keepTabId)).filter((t) => Boolean(t.url));
  if (filterOpts) {
    tabs = tabs.filter((t) => !shouldIgnoreUrl(t.url, filterOpts));
    if (filterOpts.compressFavicons) {
      tabs = tabs.map((t) => {
        if (t.favIconUrl && t.favIconUrl.startsWith("data:") && t.favIconUrl.length > 512) {
          const copy = { ...t };
          delete copy.favIconUrl;
          return copy;
        }
        return t;
      });
    }
  }
  const out: SavedWindow = { tabs };
  if (w.state) out.state = w.state;
  if (w.left != null) out.left = w.left;
  if (w.top != null) out.top = w.top;
  if (w.width != null) out.width = w.width;
  if (w.height != null) out.height = w.height;
  if (w.focused) out.focused = true;
  if (w.title) out.title = String(w.title).slice(0, 200);
  if (w.groups && w.groups.length) {
    const usedKeys = new Set(tabs.map((t) => t.groupKey).filter((k): k is number => k != null));
    const groups: SavedTabGroup[] = w.groups
      .filter((g) => usedKeys.has(g.id))
      .map((g) => ({
        id: g.id,
        title: String(g.title || "").slice(0, 120),
        color: normalizeGroupColor(g.color),
        collapsed: Boolean(g.collapsed),
      }));
    if (groups.length) out.groups = groups;
  }
  return out;
}

export function countTabs(windows: SavedWindow[]): number {
  return windows.reduce((sum, w) => sum + w.tabs.length, 0);
}

export function signature(windows: SavedWindow[]): string {
  return windows
    .map((w) =>
      w.tabs
        .map((t) => `${t.pinned ? "*" : ""}${t.groupKey ?? ""}:${t.url}`)
        .join("\n")
    )
    .join("\n--\n");
}

export function hasContent(windows: SavedWindow[]): boolean {
  return windows.some((w) => w.tabs.some((t) => !isTrivial(t.url)));
}

export function metaOf(s: SessionSnapshot): SnapshotMeta {
  return {
    id: s.id,
    t: s.t,
    updatedAt: s.updatedAt || s.t,
    lastOpenedAt: s.lastOpenedAt,
    kind: s.kind,
    name: s.name || "",
    runId: s.runId || "",
    src: s.src,
    deviceName: s.deviceName,
    tags: s.tags,
    startupRegistered: s.startupRegistered,
    deletedAt: s.deletedAt,
    w: s.windows.length,
    n: countTabs(s.windows),
  };
}

export interface RetentionLimits {
  historyDays: number | null;
  autoSnapshots: number | null;
  thinAfter2hHourly: boolean;
  thinAfter48hDaily: boolean;
  maxWindowCloseSaves: number;
  maxBrowserExitSaves: number;
  purgeUnnamedClosedDays: number;
}

export function effectiveLimits(settings: Settings): RetentionLimits {
  let historyDays: number | null = 90;
  if (settings.historyDays === "30") historyDays = 30;
  else if (settings.historyDays === "90") historyDays = 90;
  else if (settings.historyDays === "365") historyDays = 365;
  else if (settings.historyDays === "forever") historyDays = null;

  return {
    historyDays,
    autoSnapshots: settings.maxAutoSnapshots,
    thinAfter2hHourly: settings.thinAfter2hHourly,
    thinAfter48hDaily: settings.thinAfter48hDaily,
    maxWindowCloseSaves: settings.maxWindowCloseSaves,
    maxBrowserExitSaves: settings.maxBrowserExitSaves,
    purgeUnnamedClosedDays: settings.purgeUnnamedClosedDays,
  };
}

/**
 * Compute snapshot IDs to prune. Named & imported & startup-registered snapshots are never auto-pruned.
 */
export function pruneIds(metas: SnapshotMeta[], now: number, limits: RetentionLimits): string[] {
  const toDelete = new Set<string>();

  // 1. Periodic auto-saves with 2h/48h thinning
  const autos = metas.filter((m) => m.kind === "auto" && !m.startupRegistered).sort((a, b) => b.t - a.t);
  const keep = new Set<string>();
  const seenBuckets = new Set<string>();
  for (const m of autos) {
    const age = now - m.t;
    if (limits.historyDays != null && age > limits.historyDays * DAY) continue;
    let bucket: string | null = null;
    if (limits.thinAfter2hHourly && age >= 2 * HOUR && age < 48 * HOUR) {
      bucket = "h" + Math.floor(m.t / HOUR);
    } else if (limits.thinAfter48hDaily && age >= 48 * HOUR) {
      bucket = "d" + Math.floor(m.t / DAY);
    }
    if (bucket) {
      if (seenBuckets.has(bucket)) continue;
      seenBuckets.add(bucket);
    }
    keep.add(m.id);
  }
  let keptAutos = autos.filter((m) => keep.has(m.id));
  if (limits.autoSnapshots != null && keptAutos.length > limits.autoSnapshots) {
    keptAutos = keptAutos.slice(0, limits.autoSnapshots);
  }
  const keepAutoIds = new Set(keptAutos.map((m) => m.id));
  for (const m of autos) {
    if (!keepAutoIds.has(m.id)) toDelete.add(m.id);
  }

  // 2. Window-close FIFO limit & optional unnamed purge
  const winCloses = metas.filter((m) => m.kind === "windowClose" && !m.startupRegistered).sort((a, b) => b.t - a.t);
  winCloses.forEach((m, idx) => {
    const expired =
      limits.purgeUnnamedClosedDays > 0 &&
      !m.name &&
      now - m.t > limits.purgeUnnamedClosedDays * DAY;
    if (idx >= limits.maxWindowCloseSaves || expired) {
      toDelete.add(m.id);
    }
  });

  // 3. Browser-exit FIFO limit
  const exits = metas.filter((m) => m.kind === "browserExit" && !m.startupRegistered).sort((a, b) => b.t - a.t);
  exits.forEach((m, idx) => {
    if (idx >= limits.maxBrowserExitSaves) toDelete.add(m.id);
  });

  return [...toDelete];
}

/**
 * Pick the richest snapshot from the most recent previous browser run still current within 3s of its end.
 */
export function recoveryCandidate(
  metas: SnapshotMeta[],
  currentRunId: string,
  beat: { runId: string; t: number } | null = null
): SnapshotMeta | null {
  const autos = metas.filter(
    (m) => (m.kind === "auto" || m.kind === "browserExit") && m.runId && m.runId !== "imported" && m.runId !== currentRunId
  );
  if (!autos.length) return null;
  const latest = autos.reduce((a, b) => (b.t > a.t ? b : a));
  const prev = autos.filter((m) => m.runId === latest.runId).sort((a, b) => a.t - b.t);
  const last = prev[prev.length - 1];
  const end = Math.max(last.t, beat && beat.runId === latest.runId ? beat.t : 0);
  let best: SnapshotMeta | null = null;
  prev.forEach((m, i) => {
    const until = i < prev.length - 1 ? prev[i + 1].t : Infinity;
    if (until >= end - 3000 && (!best || m.n >= best.n)) best = m;
  });
  return best;
}

export function coverage(snapWindows: SavedWindow[], openWindows: SavedWindow[]): number {
  const want = new Set(snapWindows.flatMap((w) => w.tabs.map((t) => t.url)).filter(isRestorable));
  if (!want.size) return 1;
  const open = new Set(openWindows.flatMap((w) => w.tabs.map((t) => t.url)));
  let hit = 0;
  for (const u of want) if (open.has(u)) hit++;
  return hit / want.size;
}

export function missingCount(snapWindows: SavedWindow[], openWindows: SavedWindow[]): number {
  const want = new Set(snapWindows.flatMap((w) => w.tabs.map((t) => t.url)).filter(isRestorable));
  const open = new Set(openWindows.flatMap((w) => w.tabs.map((t) => t.url)));
  let miss = 0;
  for (const u of want) if (!open.has(u)) miss++;
  return miss;
}

export function shouldOffer(cov: number, missing: number, covThreshold = 0.5, missingMin = 5): boolean {
  return cov < covThreshold || (missing >= missingMin && cov < 0.9);
}

export function buildRecoveryState(
  cand: SnapshotMeta,
  snapWindows: SavedWindow[],
  openWindows: SavedWindow[],
  settings: Pick<Settings, "recoveryCoverageThreshold" | "recoveryMissingMin">
): RecoveryState | null {
  const cov = coverage(snapWindows, openWindows);
  const missing = missingCount(snapWindows, openWindows);
  if (!shouldOffer(cov, missing, settings.recoveryCoverageThreshold, settings.recoveryMissingMin)) {
    return null;
  }
  return {
    id: cand.id,
    t: cand.t,
    w: cand.w,
    n: cand.n,
    missing,
    partial: cov >= settings.recoveryCoverageThreshold,
    detectedAt: Date.now(),
    coverage: cov,
  };
}

/** Deduplicate tabs inside windows (preserving first occurrence order). */
export function deduplicateWindows(windows: SavedWindow[]): { windows: SavedWindow[]; removed: number } {
  const seen = new Set<string>();
  let removed = 0;
  const next = windows
    .map((w) => {
      const tabs = w.tabs.filter((t) => {
        if (seen.has(t.url)) {
          removed++;
          return false;
        }
        seen.add(t.url);
        return true;
      });
      return { ...w, tabs };
    })
    .filter((w) => w.tabs.length > 0);
  return { windows: next, removed };
}

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 40);
  }
}

export function formatTabDisplayUrl(url: string, mode: Settings["urlDisplayMode"]): string {
  if (mode === "none") return "";
  if (mode === "full") return url;
  if (mode === "domain") return extractDomain(url);
  // abbreviated
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname.slice(0, 28) + (u.pathname.length > 28 ? "…" : "");
    return u.hostname.replace(/^www\./, "") + path;
  } catch {
    return url.slice(0, 45);
  }
}

/** Fraction of unique restorable URLs in `savedUrls` that are already present in `openUrls`. */
export function windowOverlapRatio(savedUrls: string[], openUrls: string[]): number {
  const want = new Set(savedUrls.filter(isRestorable));
  if (want.size === 0) return 0;
  const open = new Set(openUrls);
  let hit = 0;
  for (const u of want) if (open.has(u)) hit++;
  return hit / want.size;
}

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "ref",
  "ref_src",
]);

/** Normalize a URL for duplicate comparison, stripping tracking params and applying per-prefix rules. */
export function normalizeUrlForDedupe(
  rawUrl: string,
  opts?: { stripTracking?: boolean; rules?: DedupeUrlRule[] }
): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const matchingRule = (opts?.rules || []).find(
      (r) => r.prefix && rawUrl.toLowerCase().startsWith(r.prefix.toLowerCase())
    );
    if (matchingRule?.ignoreHash) parsed.hash = "";
    if (matchingRule?.ignoreQuery) {
      parsed.search = "";
    } else if (opts?.stripTracking !== false && parsed.search) {
      for (const key of Array.from(parsed.searchParams.keys())) {
        if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith("utm_")) {
          parsed.searchParams.delete(key);
        }
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export interface DuplicateTabEntry {
  id: number;
  windowId?: number;
  title: string;
  url: string;
  favIconUrl?: string;
  pinned?: boolean;
  active?: boolean;
}

export interface DuplicateTabGroup {
  normalizedUrl: string;
  keep: DuplicateTabEntry;
  duplicates: DuplicateTabEntry[];
}

/** Group open duplicate tabs into keep + duplicates pairs for inspection. */
export function findDuplicateOpenTabGroups(
  windows: Array<{ id?: number; tabs: Array<{ id?: number; windowId?: number; title?: string; url?: string; pendingUrl?: string; favIconUrl?: string; pinned?: boolean; active?: boolean }> }>,
  opts?: { stripTracking?: boolean; rules?: DedupeUrlRule[] }
): DuplicateTabGroup[] {
  const allTabs = windows.flatMap((w) =>
    w.tabs.map((t) => ({ ...t, windowId: t.windowId ?? w.id }))
  );
  const ordered = allTabs
    .map((t, idx) => ({ t, idx }))
    .sort((a, b) => {
      const score = (x: typeof a.t) => (x.pinned ? 2 : 0) + (x.active ? 1 : 0);
      return score(b.t) - score(a.t) || a.idx - b.idx;
    });

  const byKey = new Map<string, DuplicateTabGroup>();
  for (const { t } of ordered) {
    const u = t.pendingUrl || t.url || "";
    if (!u || !isRestorable(u) || t.id == null) continue;
    const key = normalizeUrlForDedupe(u, opts);
    const entry: DuplicateTabEntry = {
      id: t.id,
      windowId: t.windowId,
      title: t.title || u,
      url: u,
      favIconUrl: t.favIconUrl,
      pinned: t.pinned,
      active: t.active,
    };
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { normalizedUrl: key, keep: entry, duplicates: [] });
    } else {
      existing.duplicates.push(entry);
    }
  }
  return Array.from(byKey.values()).filter((g) => g.duplicates.length > 0);
}

/** Find duplicate open tab IDs across windows, keeping the first (or pinned/active) occurrence. */
export function findDuplicateOpenTabIds(
  windows: Array<{ tabs: Array<{ id?: number; url?: string; pendingUrl?: string; pinned?: boolean; active?: boolean }> }>,
  opts?: { stripTracking?: boolean; rules?: DedupeUrlRule[] }
): number[] {
  return findDuplicateOpenTabGroups(windows, opts).flatMap((g) => g.duplicates.map((d) => d.id));
}

/** Unwrap URLs parked by foreign tab suspenders (Auto Tab Discard, Great Suspender, Tablerone, Pinako). */
export function unwrapForeignSuspenderUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.startsWith("chrome-extension://")) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const candidates = ["url", "uri", "u", "target"];
    for (const key of candidates) {
      const val = parsed.searchParams.get(key);
      if (val && isRestorable(val)) return val;
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const hashParams = new URLSearchParams(parsed.hash.slice(1));
      for (const key of candidates) {
        const val = hashParams.get(key);
        if (val && isRestorable(val)) return val;
      }
    }
  } catch {
    // ignore malformed URLs
  }
  return rawUrl;
}

export interface SearchClause {
  negated: boolean;
  field: "any" | "title" | "url" | "source";
  text: string;
  regex?: RegExp;
}

export interface ParsedSearchQuery {
  orBranches: SearchClause[][];
}

/** Parse a search query supporting `t:`, `u:`, `s:saved`/`-s:open`, `-negation`, `"exact"`, `/regex/`, and `OR`. */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const tokens: string[] = [];
  const tokenRe = /-?(?:[tus]:)?(?:"[^"]*"|\/(?:\\.|[^/\\])+\/[gimsuy]*|\S+)/gi;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(raw)) !== null) {
    tokens.push(m[0]);
  }
  const orBranches: SearchClause[][] = [[]];
  for (const tok of tokens) {
    if (tok === "OR") {
      if (orBranches[orBranches.length - 1].length > 0) orBranches.push([]);
      continue;
    }
    let rest = tok;
    let negated = false;
    if (rest.startsWith("-") && rest.length > 1) {
      negated = true;
      rest = rest.slice(1);
    }
    let field: SearchClause["field"] = "any";
    if (/^[tus]:/i.test(rest)) {
      const prefix = rest[0].toLowerCase();
      field = prefix === "t" ? "title" : prefix === "u" ? "url" : "source";
      rest = rest.slice(2);
    }
    if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
      rest = rest.slice(1, -1);
    }
    let regex: RegExp | undefined;
    const regexMatch = /^\/((?:\\.|[^/\\])+)\/([gimsuy]*)$/.exec(rest);
    if (regexMatch) {
      try {
        regex = new RegExp(regexMatch[1], regexMatch[2] || "i");
      } catch {
        regex = undefined;
      }
    }
    if (rest || regex) {
      orBranches[orBranches.length - 1].push({ negated, field, text: rest.toLowerCase(), regex });
    }
  }
  return { orBranches: orBranches.filter((b) => b.length > 0) };
}

/** Evaluate whether an item matches a parsed search query DSL. */
export function matchesSearchQuery(
  parsed: ParsedSearchQuery,
  title: string,
  url: string,
  source: "open" | "snapshot" | "collection" | "history" = "open",
  extraText = ""
): boolean {
  if (parsed.orBranches.length === 0) return true;
  const tLower = title.toLowerCase();
  const uLower = url.toLowerCase();
  const eLower = extraText.toLowerCase();
  const sourceLabel = source === "open" ? "open" : "saved";

  const matchClause = (c: SearchClause): boolean => {
    if (c.field === "source") {
      const wantSaved = c.text === "saved" || c.text === "s";
      const wantOpen = c.text === "open" || c.text === "o";
      const ok = wantSaved ? source !== "open" : wantOpen ? source === "open" : source === c.text || sourceLabel === c.text;
      return c.negated ? !ok : ok;
    }
    const haystacks =
      c.field === "title"
        ? [tLower]
        : c.field === "url"
          ? [uLower]
          : [tLower, uLower, eLower];
    const hit = c.regex
      ? haystacks.some((h) => c.regex!.test(h))
      : haystacks.some((h) => h.includes(c.text));
    return c.negated ? !hit : hit;
  };

  return parsed.orBranches.some((branch) => branch.every(matchClause));
}

/** Compute a deterministic hash of a window's sorted tab URLs to re-identify window names/colors across restarts. */
export function computeWindowHash(urls: string[]): string {
  const sorted = urls.filter(Boolean).slice().sort().join("\n");
  let h = 2166136261;
  for (let i = 0; i < sorted.length; i++) {
    h ^= sorted.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** Return human timeframe bucket for session/auto-save grouping (Session Buddy style). */
export function getTimeframeLabel(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const startOfToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const startOfYesterday = startOfToday - DAY;
  const startOfThisWeek = startOfToday - n.getDay() * DAY;
  const startOfLastWeek = startOfThisWeek - 7 * DAY;
  const startOfTwoWeeksAgo = startOfThisWeek - 14 * DAY;
  const startOfLastMonth = new Date(n.getFullYear(), n.getMonth() - 1, 1).getTime();

  if (ts >= startOfToday) return "Today";
  if (ts >= startOfYesterday) return "Yesterday";
  if (ts >= startOfThisWeek) return "This Week";
  if (ts >= startOfLastWeek) return "Last Week";
  if (ts >= startOfTwoWeeksAgo) return "Two Weeks Ago";
  if (ts >= startOfLastMonth || d.getMonth() === n.getMonth() - 1) return "Last Month";
  return "Older";
}

/** Check whether `now` falls inside the configured Suspender Active Hours schedule. */
export function isWithinActiveHours(schedule: SuspenderActiveHours | undefined, now = Date.now()): boolean {
  if (!schedule || !schedule.enabled) return true;
  const d = new Date(now);
  if (schedule.days.length > 0 && !schedule.days.includes(d.getDay())) return false;
  const parseMin = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const cur = d.getHours() * 60 + d.getMinutes();
  const start = parseMin(schedule.start);
  const end = parseMin(schedule.end);
  if (start <= end) return cur >= start && cur <= end;
  return cur >= start || cur <= end;
}

const GENERIC_MULTI_TENANT_HOSTS = new Set([
  "docs.google.com",
  "drive.google.com",
  "sites.google.com",
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "notion.so",
  "www.notion.so",
  "figma.com",
  "www.figma.com",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "medium.com",
  "substack.com",
  "reddit.com",
  "www.reddit.com",
]);

/** Returns true if a domain hosts distinct multi-tenant workspaces/projects (e.g. github.com, docs.google.com). */
export function isGenericMultiTenantDomain(host: string): boolean {
  return GENERIC_MULTI_TENANT_HOSTS.has(host.toLowerCase());
}

/** Find an exact or close (>=70% URL overlap) named Saved Session matching `windows`. */
export function findMatchingSavedSession(
  windows: SavedWindow[],
  existing: SessionSnapshot[]
): { exact: SessionSnapshot | null; closest: { snap: SessionSnapshot; overlap: number } | null } {
  const sig = signature(windows);
  const named = existing.filter((s) => s.kind === "named");
  const exact = named.find((s) => s.sig === sig) || null;
  if (exact) return { exact, closest: null };

  const currentUrls = windows.flatMap((w) => w.tabs.map((t) => t.url)).filter(isRestorable);
  if (currentUrls.length === 0) return { exact: null, closest: null };

  let best: { snap: SessionSnapshot; overlap: number } | null = null;
  for (const snap of named) {
    const snapUrls = snap.windows.flatMap((w) => w.tabs.map((t) => t.url)).filter(isRestorable);
    const forward = windowOverlapRatio(currentUrls, snapUrls);
    const backward = windowOverlapRatio(snapUrls, currentUrls);
    const overlap = Math.min(forward, backward);
    if (overlap >= 0.7 && (!best || overlap > best.overlap)) {
      best = { snap, overlap };
    }
  }
  return { exact: null, closest: best };
}

/** Returns true if a session or collection has not been opened/updated in `days` days (default 30). */
export function isStaleItem(
  item: { lastOpenedAt?: number; updatedAt?: number; t?: number },
  now = Date.now(),
  days = 30
): boolean {
  const ref = item.lastOpenedAt || item.updatedAt || item.t || now;
  return now - ref >= days * DAY;
}
