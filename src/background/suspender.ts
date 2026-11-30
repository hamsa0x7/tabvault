import { extractDomain, isRestorable, isWithinActiveHours, matchesWildcard } from "../shared/core.ts";
import { getSettings } from "../shared/db.ts";
import type { LocalStats, Settings } from "../shared/types.ts";

const OWN_PREFIX = chrome.runtime.getURL("");
const SUSPEND_PREFIX = chrome.runtime.getURL("suspend.html");

let activityChain: Promise<unknown> = Promise.resolve();
function withActivityLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = activityChain.then(fn, fn);
  activityChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function readActivityMap(): Promise<Record<string, number>> {
  const res = (await chrome.storage?.session
    ?.get("tabActiveAt")
    .catch(() => ({}))) as { tabActiveAt?: Record<string, number> } | undefined;
  return { ...(res?.tabActiveAt || {}) };
}

export function markTabActive(tabId: number): Promise<void> {
  return withActivityLock(async () => {
    const map = await readActivityMap();
    map[String(tabId)] = Date.now();
    await chrome.storage?.session?.set({ tabActiveAt: map }).catch(() => {});
  });
}

export function removeTabActivity(tabId: number): Promise<void> {
  return withActivityLock(async () => {
    const map = await readActivityMap();
    if (!map[String(tabId)]) return;
    delete map[String(tabId)];
    await chrome.storage?.session?.set({ tabActiveAt: map }).catch(() => {});
  });
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** Mark tab active after `debounceSec` dwell so rapid Ctrl+Tab cycling does not reset timers. */
export function scheduleMarkTabActive(tabId: number, debounceSec: number): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  const delayMs = Math.max(0, debounceSec) * 1000;
  if (delayMs === 0) {
    void markTabActive(tabId);
    return;
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void markTabActive(tabId);
  }, delayMs);
}

const SESSION_WHITELIST_KEY = "sessionWhitelist";
const MEDIA_STOP_KEY = "tabMediaStopAt";

export async function getSessionWhitelist(): Promise<string[]> {
  const res = (await chrome.storage?.session?.get(SESSION_WHITELIST_KEY).catch(() => ({}))) as
    | { sessionWhitelist?: string[] }
    | undefined;
  return Array.isArray(res?.sessionWhitelist) ? res.sessionWhitelist : [];
}

export async function toggleSessionWhitelistDomain(domain: string): Promise<string[]> {
  const clean = domain.trim().toLowerCase();
  if (!clean) return getSessionWhitelist();
  const list = await getSessionWhitelist();
  const next = list.includes(clean) ? list.filter((d) => d !== clean) : [...list, clean];
  await chrome.storage?.session?.set({ [SESSION_WHITELIST_KEY]: next }).catch(() => {});
  return next;
}

export async function recordMediaStop(tabId: number): Promise<void> {
  const res = (await chrome.storage?.session?.get(MEDIA_STOP_KEY).catch(() => ({}))) as
    | { tabMediaStopAt?: Record<string, number> }
    | undefined;
  const map = { ...(res?.tabMediaStopAt || {}), [String(tabId)]: Date.now() };
  await chrome.storage?.session?.set({ [MEDIA_STOP_KEY]: map }).catch(() => {});
}

export async function incrementLocalStats(patch: Partial<LocalStats>): Promise<void> {
  try {
    const res = (await chrome.storage.local.get("localStats")) as { localStats?: LocalStats };
    const cur: LocalStats = res.localStats || { tabsSavedCount: 0, tabsSuspendedCount: 0, dupesClosedCount: 0 };
    await chrome.storage.local.set({
      localStats: {
        tabsSavedCount: cur.tabsSavedCount + (patch.tabsSavedCount || 0),
        tabsSuspendedCount: cur.tabsSuspendedCount + (patch.tabsSuspendedCount || 0),
        dupesClosedCount: cur.dupesClosedCount + (patch.dupesClosedCount || 0),
      },
    });
  } catch {
    // ignore storage errors
  }
}

function isWhitelisted(url: string, whitelist: string[]): boolean {
  const host = extractDomain(url);
  return whitelist.some((entry) => {
    const clean = entry.trim().toLowerCase();
    if (!clean) return false;
    if (clean.includes("*") || clean.includes("/")) return matchesWildcard(url, clean);
    return host === clean || host.endsWith("." + clean);
  });
}

async function hasUnsavedFormInput(tabId: number): Promise<boolean> {
  if (!(await chrome.permissions.contains({ permissions: ["scripting"] }))) return false;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // Check active media playback, Picture-in-Picture, or paused-media
        if (document.pictureInPictureElement) return true;
        for (const m of document.querySelectorAll("audio, video")) {
          const media = m as HTMLMediaElement;
          if (!media.paused && !media.muted && media.volume > 0) return true;
        }
        // Check modified form inputs, textareas, contentEditable, or embedded PDFs
        const els = document.querySelectorAll("input, textarea, select, [contenteditable], embed[type='application/pdf']");
        for (const el of els) {
          if (el instanceof HTMLTextAreaElement && el.value.trim().length > 0) return true;
          if (
            el instanceof HTMLInputElement &&
            !["hidden", "submit", "button", "checkbox", "radio", "search"].includes(el.type) &&
            el.value !== el.defaultValue &&
            el.value.trim().length > 0
          ) {
            return true;
          }
          if (el instanceof HTMLElement && el.isContentEditable && (el.textContent || "").trim().length > 0) {
            return true;
          }
          if (el instanceof HTMLEmbedElement && el.type === "application/pdf") {
            return true;
          }
        }
        return false;
      },
    });
    return Boolean(results[0]?.result);
  } catch {
    return false;
  }
}

export async function suspendTab(tab: chrome.tabs.Tab, settings: Settings): Promise<boolean> {
  if (tab.id == null) return false;
  const url = tab.pendingUrl || tab.url || "";
  if (!isRestorable(url) || url.startsWith(OWN_PREFIX)) return false;
  if (tab.discarded) return false;

  if (settings.suspendBackend === "suspendPage") {
    const hash = new URLSearchParams({
      url,
      title: tab.title || url,
      favIconUrl: tab.favIconUrl || "",
    });
    await chrome.tabs.update(tab.id, { url: `${SUSPEND_PREFIX}#${hash.toString()}` }).catch(() => {});
    return true;
  }

  const d = await chrome.tabs.discard(tab.id).catch(() => null);
  return Boolean(d);
}

export async function unsuspendIfPlaceholder(tabId: number): Promise<void> {
  const settings = await getSettings();
  if (!settings.autoReloadOnFocus) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url || !tab.url.startsWith(SUSPEND_PREFIX)) return;
  const hashIdx = tab.url.indexOf("#");
  if (hashIdx < 0) return;
  const params = new URLSearchParams(tab.url.slice(hashIdx + 1));
  const origUrl = params.get("url");
  if (origUrl && isRestorable(origUrl)) {
    await chrome.tabs.update(tabId, { url: origUrl }).catch(() => {});
  }
}

export function getTabGuardReason(
  t: { active?: boolean; audible?: boolean; pinned?: boolean; url?: string; pendingUrl?: string; splitViewId?: number },
  settings: Pick<Settings, "guardActiveTab" | "guardAudibleTabs" | "guardPinnedTabs" | "suspendWhitelist">,
  sessionWhitelist: string[] = []
): string | null {
  const url = t.pendingUrl || t.url || "";
  if (!isRestorable(url) || url.startsWith(OWN_PREFIX)) return "System";
  if (settings.guardActiveTab && t.active) return "Active";
  if (settings.guardAudibleTabs && t.audible) return "Audible";
  if (settings.guardPinnedTabs && t.pinned) return "Pinned";
  if (typeof t.splitViewId === "number" && t.splitViewId >= 0) return "Split View";
  if (isWhitelisted(url, settings.suspendWhitelist)) return "Whitelisted";
  if (isWhitelisted(url, sessionWhitelist)) return "Session Whitelist";
  return null;
}

export async function checkIdleTabs(forceNow = false): Promise<number> {
  const settings = await getSettings();
  if (!settings.suspenderEnabled && !forceNow) return 0;
  if (!forceNow && settings.suspenderPausedUntil && Date.now() < settings.suspenderPausedUntil) return 0;
  if (!forceNow && !isWithinActiveHours(settings.suspenderActiveHours)) return 0;

  if (!forceNow && settings.suspenderPauseOnIdle && chrome.idle?.queryState) {
    const hasIdle = await chrome.permissions.contains({ permissions: ["idle"] }).catch(() => false);
    if (hasIdle) {
      const idleState = await chrome.idle.queryState(60).catch(() => "active");
      if (idleState === "idle" || idleState === "locked") return 0;
    }
  }

  let overMemoryLimit = false;
  if (!forceNow && settings.suspenderMemoryPressurePct > 0 && chrome.system?.memory?.getInfo) {
    const hasMem = await chrome.permissions.contains({ permissions: ["system.memory"] }).catch(() => false);
    if (hasMem) {
      const info = await chrome.system.memory.getInfo().catch(() => null);
      if (info && info.capacity > 0) {
        const usedPct = ((info.capacity - info.availableCapacity) / info.capacity) * 100;
        if (usedPct >= settings.suspenderMemoryPressurePct) overMemoryLimit = true;
      }
    }
  }

  const sessionWhitelist = await getSessionWhitelist();
  const mediaStopRes = (await chrome.storage?.session?.get(MEDIA_STOP_KEY).catch(() => ({}))) as
    | { tabMediaStopAt?: Record<string, number> }
    | undefined;
  const mediaStopMap = mediaStopRes?.tabMediaStopAt || {};

  const tabs = await chrome.tabs.query({ windowType: "normal" });
  let activeCount = tabs.filter((t) => !t.discarded && !(t.url || "").startsWith(SUSPEND_PREFIX)).length;
  const now = Date.now();
  const activity = await withActivityLock(async () => {
    const map = await readActivityMap();
    const liveIds = new Set<string>();
    let changed = false;
    for (const t of tabs) {
      if (t.id == null) continue;
      const key = String(t.id);
      liveIds.add(key);
      if (map[key] == null) {
        map[key] = now;
        changed = true;
      }
    }
    for (const existingKey of Object.keys(map)) {
      if (!liveIds.has(existingKey)) {
        delete map[existingKey];
        changed = true;
      }
    }
    if (changed) {
      await chrome.storage?.session?.set({ tabActiveAt: map }).catch(() => {});
    }
    return map;
  });

  const cutoffMs = settings.suspendAfterMin * 60_000;
  // Sort oldest-lastSeen first (LRU) so recently viewed tabs stay awake when enforcing maxActiveTabsBeforeSuspend
  const candidates = [...tabs].sort((a, b) => {
    const la = a.id != null ? (activity[String(a.id)] ?? now) : now;
    const lb = b.id != null ? (activity[String(b.id)] ?? now) : now;
    return la - lb;
  });

  let suspended = 0;
  for (const t of candidates) {
    if (t.id == null || t.discarded) continue;
    if (getTabGuardReason(t as chrome.tabs.Tab & { splitViewId?: number }, settings, sessionWhitelist)) continue;
    const lastMedia = mediaStopMap[String(t.id)];
    if (settings.guardAudibleTabs && lastMedia && now - lastMedia < 60_000) continue;

    const lastSeen = activity[String(t.id)] ?? now;
    const expired = now - lastSeen >= cutoffMs;
    const overTabLimit = activeCount > settings.maxActiveTabsBeforeSuspend;
    if (!forceNow && !overTabLimit && !overMemoryLimit && !expired) continue;

    if (settings.guardUnsavedForms && (await hasUnsavedFormInput(t.id))) continue;
    if (await suspendTab(t, settings)) {
      suspended++;
      activeCount = Math.max(0, activeCount - 1);
    }
  }
  if (suspended > 0) void incrementLocalStats({ tabsSuspendedCount: suspended });
  return suspended;
}

export async function discardTabsByScope(
  scope: "lefts" | "rights" | "otherWindows" | "group",
  windowId?: number
): Promise<number> {
  const settings = await getSettings();
  const win = windowId != null
    ? await chrome.windows.get(windowId, { populate: true }).catch(() => null)
    : await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
  const allTabs = await chrome.tabs.query({ windowType: "normal" });
  const activeTab = win?.tabs?.find((t) => t.active);
  let targets: chrome.tabs.Tab[] = [];

  if (scope === "otherWindows" && win?.id != null) {
    targets = allTabs.filter((t) => t.windowId !== win.id);
  } else if (scope === "lefts" && win?.tabs && activeTab) {
    targets = win.tabs.filter((t) => t.index < activeTab.index);
  } else if (scope === "rights" && win?.tabs && activeTab) {
    targets = win.tabs.filter((t) => t.index > activeTab.index);
  } else if (scope === "group" && win?.tabs && activeTab && activeTab.groupId >= 0) {
    targets = win.tabs.filter((t) => t.groupId === activeTab.groupId);
  }

  let count = 0;
  for (const t of targets) {
    if (t.discarded || t.pinned || t.active || t.audible) continue;
    if (await suspendTab(t, settings)) count++;
  }
  if (count > 0) void incrementLocalStats({ tabsSuspendedCount: count });
  return count;
}

export async function suspendGroupIfEligible(tabs: chrome.tabs.Tab[], settings: Settings): Promise<number> {
  const sessionWhitelist = await getSessionWhitelist();
  const mediaStopRes = (await chrome.storage?.session?.get(MEDIA_STOP_KEY).catch(() => ({}))) as
    | { tabMediaStopAt?: Record<string, number> }
    | undefined;
  const mediaStopMap = mediaStopRes?.tabMediaStopAt || {};
  const now = Date.now();
  let count = 0;
  for (const t of tabs) {
    if (t.id == null || t.discarded) continue;
    if (getTabGuardReason(t as chrome.tabs.Tab & { splitViewId?: number }, settings, sessionWhitelist)) continue;
    const lastMedia = mediaStopMap[String(t.id)];
    if (settings.guardAudibleTabs && lastMedia && now - lastMedia < 60_000) continue;
    if (settings.guardUnsavedForms && (await hasUnsavedFormInput(t.id))) continue;
    if (await suspendTab(t, settings)) count++;
  }
  if (count > 0) void incrementLocalStats({ tabsSuspendedCount: count });
  return count;
}
