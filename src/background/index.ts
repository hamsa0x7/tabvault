import { countTabs, extractDomain, isRestorable, normalizeUrlForDedupe, signature, uid } from "../shared/core.ts";
import { getAllCollections, getSettings, purgeExpiredTrash, putSnapshot, saveSettings } from "../shared/db.ts";
import { openOrFocusDashboard } from "../shared/format.ts";
import type { SearchHit, Settings } from "../shared/types.ts";
import {
  autosave,
  getRunId,
  handleWindowClosed,
  refreshLiveWindowCache,
  registerStartupCheckHook,
  scheduleSave,
} from "./autosave.ts";
import {
  attachOffscreenDownloadListener,
  cleanupOffscreenDownloads,
  driveSyncNow,
  hasSessionDrivePassword,
  writeLocalBackup,
} from "./backups-sync.ts";
import { captureWindows, collapseTabsToCollection } from "./capture.ts";
import {
  runStartupPolicies,
  scheduleStartupCheck,
  startupCheck,
  updateBadge,
} from "./recovery.ts";
import { SNOOZE_ALARM_PREFIX, wakeDueSnoozedTabs, wakeSnoozedTab } from "./snooze.ts";
import {
  checkIdleTabs,
  discardTabsByScope,
  markTabActive,
  recordMediaStop,
  removeTabActivity,
  scheduleMarkTabActive,
  suspendGroupIfEligible,
  suspendTab,
  unsuspendIfPlaceholder,
} from "./suspender.ts";
import { checkForUpdates, recordPendingUpdate } from "./updates.ts";

registerStartupCheckHook(() => {
  void scheduleStartupCheck();
});

async function setupAlarms(): Promise<void> {
  const s = await getSettings();
  await chrome.alarms.clear("autosave");
  if (s.autoSaveEnabled) {
    await chrome.alarms.create("autosave", { periodInMinutes: Math.max(0.5, s.autoSaveIntervalMin) });
  }
  await chrome.alarms.create("beat", { periodInMinutes: 1 });
  await chrome.alarms.create("suspender", { periodInMinutes: 1 });

  await chrome.alarms.clear("backup");
  if (s.localBackupSchedule === "hourly") {
    await chrome.alarms.create("backup", { periodInMinutes: 60 });
  } else if (s.localBackupSchedule === "daily") {
    await chrome.alarms.create("backup", { periodInMinutes: 1440 });
  } else if (s.localBackupSchedule === "weekly") {
    await chrome.alarms.create("backup", { periodInMinutes: 7 * 1440 });
  }

  await chrome.alarms.clear("dailySleep");
  if (s.dailySleepEnabled && /^\d{2}:\d{2}$/.test(s.dailySleepTime)) {
    const [hh, mm] = s.dailySleepTime.split(":").map(Number);
    const now = new Date();
    const next = new Date(now);
    next.setHours(hh, mm, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    await chrome.alarms.create("dailySleep", { when: next.getTime(), periodInMinutes: 1440 });
  }

  await chrome.alarms.clear("driveSync");
  if (s.driveSyncEnabled && s.driveAutoSync) {
    await chrome.alarms.create("driveSync", { periodInMinutes: 15 });
  }
}

let contextMenuQueue: Promise<void> = Promise.resolve();

function setupContextMenus(): Promise<void> {
  contextMenuQueue = contextMenuQueue
    .then(async () => {
      if (!chrome.contextMenus) return;
      await chrome.contextMenus.removeAll().catch(() => {});

      const s = await getSettings();
      if (!s.contextMenuEnabled) return;

      const enabled = new Set(s.contextMenuItems);
      if (enabled.size === 0) return;

      const needRecentCols = enabled.has("sendTabPrev") || enabled.has("sendWinPrev");
      const recentCols = needRecentCols
        ? (await getAllCollections().catch(() => []))
            .filter((c) => !c.archived && c.kind !== "folder")
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 10)
        : [];

      const createItem = (opts: chrome.contextMenus.CreateProperties) => {
        chrome.contextMenus.create(opts, () => {
          void chrome.runtime.lastError;
        });
      };

      if (enabled.has("saveSnapshot")) {
        createItem({ id: "st-save-snapshot", title: "Save all open windows as session", contexts: ["page", "action"] });
      }
      if (enabled.has("sendTab")) {
        createItem({ id: "st-send-tab", title: "Move this tab to a new collection", contexts: ["page", "action"] });
      }
      if (enabled.has("sendExceptThis")) {
        createItem({ id: "st-send-except-this", title: "Move all tabs except this tab", contexts: ["page", "action"] });
      }
      if (enabled.has("sendLeft")) {
        createItem({ id: "st-send-left", title: "Move tabs on the left", contexts: ["page", "action"] });
      }
      if (enabled.has("sendRight")) {
        createItem({ id: "st-send-right", title: "Move tabs on the right", contexts: ["page", "action"] });
      }
      if (enabled.has("sendGroup")) {
        createItem({ id: "st-send-group", title: "Move current tab group", contexts: ["page", "action"] });
      }
      if (enabled.has("sendWindow")) {
        createItem({ id: "st-send-window", title: "Move this window to a new collection", contexts: ["page", "action"] });
      }
      if (enabled.has("sendAllWindows")) {
        createItem({ id: "st-send-all-windows", title: "Move all windows to a new collection", contexts: ["page", "action"] });
      }
      if (enabled.has("nukeAll")) {
        createItem({ id: "st-nuke-all", title: "Save & close all windows", contexts: ["page", "action"] });
      }
      if (enabled.has("saveLink")) {
        createItem({ id: "st-save-link", title: "Save link to a new collection", contexts: ["link"] });
      }
      if (enabled.has("saveSelection")) {
        createItem({ id: "st-save-selection", title: "Save selection to a new collection", contexts: ["selection"] });
      }
      if (enabled.has("saveImage")) {
        createItem({ id: "st-save-image", title: "Save image to a new collection", contexts: ["image"] });
      }
      if (enabled.has("keepOnlyTab")) {
        createItem({ id: "st-keep-only", title: "Keep only this tab (save & close others)", contexts: ["page", "action"] });
      }
      if (enabled.has("suspendTab")) {
        createItem({ id: "st-suspend-tab", title: "Sleep / suspend this tab", contexts: ["page"] });
      }
      if (enabled.has("discardLeft")) {
        createItem({ id: "st-discard-left", title: "Sleep tabs on the left", contexts: ["page", "action"] });
      }
      if (enabled.has("discardRight")) {
        createItem({ id: "st-discard-right", title: "Sleep tabs on the right", contexts: ["page", "action"] });
      }
      if (enabled.has("discardOthers")) {
        createItem({ id: "st-discard-others", title: "Sleep tabs in other windows", contexts: ["page", "action"] });
      }
      if (enabled.has("sleepIdle")) {
        createItem({ id: "st-sleep-idle", title: "Sleep all idle tabs now", contexts: ["page", "action"] });
      }
      if (enabled.has("groupByDomain")) {
        createItem({ id: "st-group-domain", title: "Group window tabs by domain", contexts: ["page", "action"] });
      }
      if (enabled.has("dedupeTabs")) {
        createItem({ id: "st-dedupe-tabs", title: "Close duplicate open tabs", contexts: ["page", "action"] });
      }
      if (enabled.has("excludeDomain")) {
        createItem({ id: "st-exclude-domain", title: "Exclude this website from Kibo", contexts: ["page"] });
      }

      if (enabled.has("sendTabPrev")) {
        createItem({ id: "st-send-tab-prev", title: "Move this tab to previous collection", contexts: ["page", "action"] });
      }
      if (enabled.has("sendWinPrev")) {
        createItem({ id: "st-send-win-prev", title: "Move this window to previous collection", contexts: ["page", "action"] });
      }

      if (needRecentCols) {
        if (recentCols.length === 0) {
          if (enabled.has("sendTabPrev")) {
            createItem({
              id: "st-send-tab-none",
              parentId: "st-send-tab-prev",
              title: "No collections yet",
              enabled: false,
              contexts: ["page", "action"],
            });
          }
          if (enabled.has("sendWinPrev")) {
            createItem({
              id: "st-send-win-none",
              parentId: "st-send-win-prev",
              title: "No collections yet",
              enabled: false,
              contexts: ["page", "action"],
            });
          }
        } else {
          for (const col of recentCols) {
            const label = (col.title || "Untitled collection").replace(/&/g, "&&");
            if (enabled.has("sendTabPrev")) {
              createItem({
                id: `st-send-tab-col:${col.id}`,
                parentId: "st-send-tab-prev",
                title: label,
                contexts: ["page", "action"],
              });
            }
            if (enabled.has("sendWinPrev")) {
              createItem({
                id: `st-send-win-col:${col.id}`,
                parentId: "st-send-win-prev",
                title: label,
                contexts: ["page", "action"],
              });
            }
          }
        }
      }

      if (enabled.has("openSidePanel")) {
        createItem({ id: "st-open-sidepanel", title: "Open Side Panel", contexts: ["page", "action"] });
      }
      if (enabled.has("openDashboard")) {
        createItem({ id: "st-open-dashboard", title: "Open Dashboard", contexts: ["page", "action"] });
      }
      if (enabled.has("openSettings")) {
        createItem({ id: "st-open-settings", title: "Open Settings", contexts: ["page", "action"] });
      }
    })
    .catch(() => {});
  return contextMenuQueue;
}

async function runDailySleep(): Promise<void> {
  const s = await getSettings();
  if (!s.dailySleepEnabled) return;
  if (s.dailySleepCloseTabs) {
    await collapseTabsToCollection("nukeAll", s).catch(() => {});
  } else {
    const windows = await captureWindows(s);
    if (!windows.length) return;
    const now = Date.now();
    await putSnapshot({
      id: uid(),
      t: now,
      updatedAt: now,
      kind: "named",
      name: `Daily save · ${new Date(now).toLocaleDateString()}`,
      runId: await getRunId(),
      windows,
      windowCount: windows.length,
      tabCount: countTabs(windows),
      sig: signature(windows),
    });
  }
}

// ============================================================================
// Chrome Event Listeners
// ============================================================================
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "autosave") void autosave();
  else if (alarm.name === "beat") void getRunId().then((rid) => chrome.storage.local.set({ beat: { runId: rid, t: Date.now() } }));
  else if (alarm.name === "startupCheck") void startupCheck(false);
  else if (alarm.name === "suspender") void checkIdleTabs(false);
  else if (alarm.name === "backup") {
    void writeLocalBackup().catch((e) =>
      chrome.storage.local.set({ lastBackupError: String((e as Error)?.message || e) })
    );
  } else if (alarm.name === "dailySleep") void runDailySleep();
  else if (alarm.name === "offscreenCleanup") void cleanupOffscreenDownloads(true);
  else if (alarm.name.startsWith(SNOOZE_ALARM_PREFIX)) {
    void wakeSnoozedTab(alarm.name.slice(SNOOZE_ALARM_PREFIX.length));
  } else if (alarm.name === "retention") {
    void purgeExpiredTrash(30);
  } else if (alarm.name === "driveSync") {
    void (async () => {
      const s = await getSettings();
      if (!s.driveSyncEnabled || !s.driveAutoSync) return;
      if (s.driveEncryptE2E && !(await hasSessionDrivePassword())) return;
      await driveSyncNow();
    })().catch((e) =>
      chrome.storage.local.set({ lastSyncError: String((e as Error)?.message || e) })
    );
  }
});

attachOffscreenDownloadListener();
chrome.permissions?.onAdded?.addListener((perms) => {
  if (perms.permissions?.includes("downloads")) {
    attachOffscreenDownloadListener();
  }
});

async function setupSidePanelBehavior(settingsArg?: Settings): Promise<void> {
  const s = settingsArg ?? (await getSettings().catch(() => null));
  const action = s?.toolbarClickAction ?? "openSidePanel";
  const openPanelOnClick = action === "openSidePanel";
  await chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: openPanelOnClick }).catch(() => {});
  if (chrome.action?.setPopup) {
    await chrome.action.setPopup({ popup: action === "openPopup" ? "popup.html" : "" }).catch(() => {});
  }
}

void setupSidePanelBehavior();

chrome.action?.onClicked?.addListener(async () => {
  const s = await getSettings();
  if (s.toolbarClickAction === "openDashboard") {
    await openOrFocusDashboard();
  } else if (s.toolbarClickAction === "sendCurrentWindow") {
    const win = await chrome.windows.getLastFocused().catch(() => null);
    await saveAllWindowsAsSession(s, win?.id).catch(() => {});
  } else if (s.toolbarClickAction === "sendCurrentTab") {
    await collapseTabsToCollection("currentTab", { ...s, closeTabsAfterCapture: false }).catch(() => {});
    void setupContextMenus();
  } else if (s.toolbarClickAction === "sendAllWindows") {
    await saveAllWindowsAsSession(s).catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  await chrome.storage.local.remove("pendingUpdateVersion").catch(() => {});
  await setupSidePanelBehavior();
  await setupAlarms();
  await setupContextMenus();
  await refreshLiveWindowCache();
  scheduleSave(500);
  if (details.reason === "install") {
    await chrome.storage.local.set({ showWelcomeBanner: true }).catch(() => {});
    await openOrFocusDashboard().catch(() => {});
  }
});

chrome.runtime.onUpdateAvailable.addListener(async (details) => {
  await recordPendingUpdate(details.version);
  const s = await getSettings();
  if (s.autoApplyUpdates) {
    chrome.runtime.reload();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await setupSidePanelBehavior();
  await getRunId();
  await setupAlarms();
  await setupContextMenus();
  void wakeDueSnoozedTabs();
  void purgeExpiredTrash(30);
  await refreshLiveWindowCache();
  await runStartupPolicies();
  const s = await getSettings();
  if (s.checkUpdatesOnStartup) {
    void checkForUpdates().catch(() => {});
  }
  if (s.localBackupSchedule === "startup") {
    void writeLocalBackup().catch((e) =>
      chrome.storage.local.set({ lastBackupError: String((e as Error)?.message || e) })
    );
  }
  if (s.driveSyncEnabled && s.driveAutoSync && (!s.driveEncryptE2E || (await hasSessionDrivePassword()))) {
    void driveSyncNow().catch((e) =>
      chrome.storage.local.set({ lastSyncError: String((e as Error)?.message || e) })
    );
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id != null) void markTabActive(tab.id);
  scheduleSave();
  void updateBadge();
  if (tab.id != null && tab.windowId != null) {
    void (async () => {
      const s = await getSettings();
      if (s.tabLimitPerWindow > 0) {
        const winTabs = await chrome.tabs.query({ windowId: tab.windowId });
        const looseCount = winTabs.filter((t) => !t.pinned).length;
        if (looseCount > s.tabLimitPerWindow && winTabs.length > 1) {
          await chrome.windows.create({ tabId: tab.id, focused: true }).catch(() => {});
        }
      }
    })();
  }
});

chrome.tabs.onUpdated.addListener((tabId, ch, tab) => {
  if (ch.audible === false) void recordMediaStop(tabId);
  if (ch.url || ch.status === "complete" || ch.pinned !== undefined || ch.groupId !== undefined) {
    scheduleSave();
  }
  if (ch.url && tab?.windowId != null) {
    void (async () => {
      const s = await getSettings();
      if (s.preventDuplicateTabs && isRestorable(ch.url!)) {
        const norm = normalizeUrlForDedupe(ch.url!, { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules });
        const all = await chrome.tabs.query({ windowType: "normal" });
        const existing = all.find((t) => {
          if (t.id == null || t.id === tabId) return false;
          const u = t.pendingUrl || t.url || "";
          return isRestorable(u) && normalizeUrlForDedupe(u, { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules }) === norm;
        });
        if (existing?.id != null) {
          const latest = await chrome.tabs.get(tabId).catch(() => null);
          const latestUrl = latest?.pendingUrl || latest?.url || "";
          if (
            latest &&
            isRestorable(latestUrl) &&
            normalizeUrlForDedupe(latestUrl, { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules }) === norm
          ) {
            if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
            await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
            await chrome.tabs.remove(tabId).catch(() => {});
          }
          return;
        }
      }
      void maybeLiveAutoGroup(tab.windowId);
    })();
  } else if (ch.status === "complete" && tab?.windowId != null) {
    void maybeLiveAutoGroup(tab.windowId);
  }
});

chrome.tabs.onRemoved.addListener((tabId, info) => {
  void removeTabActivity(tabId);
  if (!info.isWindowClosing) {
    scheduleSave();
    void maybeLiveAutoUngroup(info.windowId);
  }
  void updateBadge();
});

async function maybeLiveAutoGroup(windowId: number): Promise<void> {
  if (typeof chrome?.tabs?.group !== "function") return;
  const s = await getSettings();
  if (!s.autoTabGroupByDomain) return;
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (!win || win.type !== "normal") return;
  const tabs = await chrome.tabs.query({ windowId });
  const byDomain = new Map<string, chrome.tabs.Tab[]>();
  for (const t of tabs) {
    if (t.id == null || t.pinned) continue;
    const u = t.pendingUrl || t.url || "";
    if (!isRestorable(u)) continue;
    const d = extractDomain(u);
    const list = byDomain.get(d) || [];
    list.push(t);
    byDomain.set(d, list);
  }
  for (const [domain, groupTabs] of byDomain.entries()) {
    if (groupTabs.length < 2) continue;
    const groupIds = new Set(groupTabs.map((t) => t.groupId ?? -1));
    if (groupIds.size === 1 && !groupIds.has(-1)) continue;
    const existingGroupId = groupTabs.find((t) => typeof t.groupId === "number" && t.groupId >= 0)?.groupId;
    const ids = groupTabs.map((t) => t.id!).filter((id) => typeof id === "number");
    try {
      const gid = await chrome.tabs.group(
        existingGroupId != null && existingGroupId >= 0
          ? { tabIds: ids as [number, ...number[]], groupId: existingGroupId }
          : { tabIds: ids as [number, ...number[]] }
      );
      if (typeof chrome?.tabGroups?.update === "function" && typeof gid === "number" && existingGroupId == null) {
        const updateProps: chrome.tabGroups.UpdateProperties = { title: domain };
        if (s.autoTabGroupColor !== "random") updateProps.color = s.autoTabGroupColor;
        await chrome.tabGroups.update(gid, updateProps).catch(() => {});
      }
    } catch {
      /* ignore Chromium fork quirks */
    }
  }
}

async function maybeLiveAutoUngroup(windowId: number): Promise<void> {
  if (typeof chrome?.tabs?.ungroup !== "function") return;
  const s = await getSettings();
  if (!s.autoTabUngroupSingle) return;
  const tabs = await chrome.tabs.query({ windowId });
  const counts = new Map<number, number[]>();
  for (const t of tabs) {
    if (t.id != null && typeof t.groupId === "number" && t.groupId >= 0) {
      const list = counts.get(t.groupId) || [];
      list.push(t.id);
      counts.set(t.groupId, list);
    }
  }
  for (const ids of counts.values()) {
    if (ids.length === 1) {
      await chrome.tabs.ungroup(ids[0]).catch(() => {});
    }
  }
}

const MRU_STORAGE_KEY = "mruTabStack";
const MRU_MAX = 20;

async function pushMruTab(tabId: number, windowId: number): Promise<void> {
  try {
    const data = await chrome.storage.session.get(MRU_STORAGE_KEY);
    const list: Array<{ tabId: number; windowId: number }> = Array.isArray(data[MRU_STORAGE_KEY])
      ? data[MRU_STORAGE_KEY]
      : [];
    const last = list[list.length - 1];
    if (last && last.tabId === tabId && last.windowId === windowId) return;
    const filtered = list.filter((x) => x.tabId !== tabId);
    filtered.push({ tabId, windowId });
    while (filtered.length > MRU_MAX) filtered.shift();
    await chrome.storage.session.set({ [MRU_STORAGE_KEY]: filtered });
  } catch {
    // ignore session storage errors
  }
}

async function switchToPreviousActiveTab(): Promise<void> {
  try {
    const data = await chrome.storage.session.get(MRU_STORAGE_KEY);
    const list: Array<{ tabId: number; windowId: number }> = Array.isArray(data[MRU_STORAGE_KEY])
      ? data[MRU_STORAGE_KEY]
      : [];
    while (list.length > 1) {
      const target = list[list.length - 2];
      try {
        const tab = await chrome.tabs.get(target.tabId);
        if (tab.id != null) {
          await chrome.tabs.update(tab.id, { active: true });
          if (tab.windowId != null) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          return;
        }
      } catch {
        list.splice(list.length - 2, 1);
      }
    }
    await chrome.storage.session.set({ [MRU_STORAGE_KEY]: list });
  } catch {
    // ignore
  }
}

chrome.tabs.onActivated.addListener((info) => {
  void getSettings().then((s) => {
    scheduleMarkTabActive(info.tabId, s.suspenderDebounceSec);
    if (s.autoCollapseUnfocusedGroups && chrome.tabGroups?.query) {
      void (async () => {
        const activeTab = await chrome.tabs.get(info.tabId).catch(() => null);
        const groups = await chrome.tabGroups.query({ windowId: info.windowId }).catch(() => []);
        for (const g of groups) {
          if (activeTab?.groupId !== g.id && !g.collapsed) {
            await chrome.tabGroups.update(g.id, { collapsed: true }).catch(() => {});
          }
        }
      })();
    }
  });
  void unsuspendIfPlaceholder(info.tabId);
  void pushMruTab(info.tabId, info.windowId);
});

chrome.tabs.onMoved.addListener(() => scheduleSave());
chrome.tabs.onAttached.addListener(() => scheduleSave());

chrome.windows.onCreated.addListener(() => {
  scheduleSave();
  void refreshLiveWindowCache();
});

chrome.windows.onRemoved.addListener((windowId) => {
  void handleWindowClosed(windowId);
  scheduleSave(4000);
});

if (chrome.tabGroups) {
  chrome.tabGroups.onUpdated.addListener((group) => {
    scheduleSave();
    void getSettings().then(async (s) => {
      if (!group.collapsed && s.autoCollapseUnfocusedGroups) {
        const groups = await chrome.tabGroups.query({ windowId: group.windowId }).catch(() => []);
        for (const g of groups) {
          if (g.id !== group.id && !g.collapsed) {
            await chrome.tabGroups.update(g.id, { collapsed: true }).catch(() => {});
          }
        }
      }
      if (!group.collapsed && s.autoActivateTabInFocusedGroup) {
        const tabs = await chrome.tabs.query({ windowId: group.windowId, groupId: group.id }).catch(() => []);
        const target = tabs.find((t) => t.id != null && !t.active);
        if (target?.id != null) await chrome.tabs.update(target.id, { active: true }).catch(() => {});
      }
      if (group.collapsed && s.groupCollapseAutoDiscard) {
        const tabs = await chrome.tabs.query({ windowId: group.windowId, groupId: group.id }).catch(() => []);
        await suspendGroupIfEligible(tabs, s).catch(() => {});
      }
    });
  });
}

async function saveAllWindowsAsSession(s: Settings, windowId?: number): Promise<void> {
  let captured = await captureWindows(s, windowId != null);
  if (windowId != null) {
    captured = captured.filter((w) => w.id === windowId);
  }
  const windows = captured.map(({ id: _id, ...rest }) => ({
    ...rest,
    tabs: rest.tabs.map(({ id: _tid, ...t }) => t),
  }));
  if (!windows.length) return;
  const now = Date.now();
  await putSnapshot({
    id: uid(),
    t: now,
    updatedAt: now,
    kind: "named",
    name: `Quick save · ${new Date(now).toLocaleString()}`,
    runId: await getRunId(),
    windows,
    windowCount: windows.length,
    tabCount: countTabs(windows),
    sig: signature(windows),
  });
}

let badgeFlashTimer: ReturnType<typeof setTimeout> | null = null;

function notifyContextAction(message: string, ok = true): void {
  void chrome.runtime.sendMessage({ type: "kibo:toast", message }).catch(() => {});
  if (chrome.action?.setBadgeText) {
    if (badgeFlashTimer) clearTimeout(badgeFlashTimer);
    void chrome.action.setBadgeBackgroundColor?.({ color: ok ? "#16A34A" : "#D9383A" }).catch(() => {});
    void chrome.action.setBadgeText({ text: ok ? "✓" : "!" }).catch(() => {});
    badgeFlashTimer = setTimeout(() => {
      badgeFlashTimer = null;
      void updateBadge();
    }, 2200);
  }
}

chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  const s = await getSettings();
  const id = String(info.menuItemId || "");
  try {
    if (id === "st-save-snapshot") {
      await saveAllWindowsAsSession(s);
      notifyContextAction("Saved all open windows as a session.");
    } else if (id === "st-send-tab") {
      await collapseTabsToCollection("currentTab", s);
      void setupContextMenus();
      notifyContextAction("Moved tab to a new collection.");
    } else if (id === "st-send-except-this") {
      await collapseTabsToCollection("exceptCurrent", s);
      void setupContextMenus();
      notifyContextAction("Moved other tabs to a new collection.");
    } else if (id === "st-send-left") {
      await collapseTabsToCollection("leftTabs", s);
      void setupContextMenus();
      notifyContextAction("Moved left tabs to a new collection.");
    } else if (id === "st-send-right") {
      await collapseTabsToCollection("rightTabs", s);
      void setupContextMenus();
      notifyContextAction("Moved right tabs to a new collection.");
    } else if (id === "st-send-group") {
      await collapseTabsToCollection("currentGroup", s);
      void setupContextMenus();
      notifyContextAction("Moved tab group to a new collection.");
    } else if (id === "st-send-window") {
      await collapseTabsToCollection("currentWindow", s);
      void setupContextMenus();
      notifyContextAction("Moved window to a new collection.");
    } else if (id === "st-send-all-windows") {
      await collapseTabsToCollection("allWindows", s);
      void setupContextMenus();
      notifyContextAction("Moved all windows to a new collection.");
    } else if (id === "st-nuke-all") {
      await collapseTabsToCollection("nukeAll", s);
      void setupContextMenus();
      notifyContextAction("Saved and closed all windows.");
    } else if (id === "st-save-link") {
      const linkUrl = info.linkUrl || "";
      if (linkUrl && isRestorable(linkUrl)) {
        let linkText = (info as { linkText?: string }).linkText?.trim() || "";
        if (!linkText && tab?.id != null && (await chrome.permissions.contains({ permissions: ["scripting"] }).catch(() => false))) {
          const res = await chrome.scripting
            .executeScript({
              target: { tabId: tab.id },
              func: (targetHref: string) => {
                for (const a of document.links) {
                  if (a.href === targetHref && a.textContent?.trim()) return a.textContent.trim();
                }
                return "";
              },
              args: [linkUrl],
            })
            .catch(() => []);
          linkText = String(res[0]?.result || "").trim();
        }
        await handlers.addTabsToCollection({ tabs: [{ url: linkUrl, title: linkText || linkUrl }] });
        notifyContextAction("Saved link to a new collection.");
      } else {
        notifyContextAction("Link cannot be saved.", false);
      }
    } else if (id === "st-save-selection") {
      const text = (info.selectionText || "").trim();
      const pageUrl = info.pageUrl || tab?.url || "";
      if (text) {
        const col = await handlers.createCollection({ title: `Note · ${extractDomain(pageUrl) || "Selection"}` });
        col.items.push({
          id: uid(),
          itemType: "note",
          url: isRestorable(pageUrl) ? pageUrl : "",
          title: text.slice(0, 120),
          notes: text.slice(0, 2000),
          addedAt: Date.now(),
        });
        await handlers.saveCollection({ col });
        notifyContextAction("Saved selection as note.");
      }
    } else if (id === "st-save-image") {
      const srcUrl = info.srcUrl || "";
      if (srcUrl && isRestorable(srcUrl)) {
        await handlers.addTabsToCollection({ tabs: [{ url: srcUrl, title: `Image · ${extractDomain(srcUrl) || "Saved"}` }] });
        notifyContextAction("Saved image to a new collection.");
      }
    } else if (id === "st-keep-only") {
      if (tab?.id != null) {
        const res = await handlers.keepOnlyTabs({ keepTabIds: [tab.id], windowId: tab.windowId });
        notifyContextAction(res.closedCount ? `Kept this tab & saved ${res.closedCount} others.` : "Saved other tabs.");
      }
    } else if (id === "st-discard-left") {
      const count = await discardTabsByScope("lefts", tab?.windowId);
      notifyContextAction(count ? `Slept ${count} left tab${count === 1 ? "" : "s"}.` : "No tabs to sleep.");
    } else if (id === "st-discard-right") {
      const count = await discardTabsByScope("rights", tab?.windowId);
      notifyContextAction(count ? `Slept ${count} right tab${count === 1 ? "" : "s"}.` : "No tabs to sleep.");
    } else if (id === "st-discard-others") {
      const count = await discardTabsByScope("otherWindows", tab?.windowId);
      notifyContextAction(count ? `Slept ${count} tab${count === 1 ? "" : "s"} in other windows.` : "No tabs to sleep.");
    } else if (id === "st-suspend-tab") {
      if (tab && (await suspendTab(tab, s))) {
        notifyContextAction("Tab suspended.");
      } else {
        notifyContextAction("Could not suspend this tab.", false);
      }
    } else if (id === "st-sleep-idle") {
      const count = await checkIdleTabs(true);
      notifyContextAction(count > 0 ? `Slept ${count} idle tab${count === 1 ? "" : "s"}.` : "No idle tabs to sleep.");
    } else if (id === "st-group-domain") {
      const res = await handlers.groupWindowByDomain({ windowId: tab?.windowId });
      notifyContextAction(
        res.ungrouped
          ? `Ungrouped ${res.ungrouped} tab${res.ungrouped === 1 ? "" : "s"}.`
          : res.groupCount
            ? `Grouped ${res.grouped} tabs into ${res.groupCount} domain group${res.groupCount === 1 ? "" : "s"}.`
            : "No domain groups created."
      );
    } else if (id === "st-dedupe-tabs") {
      const res = (await handlers.dedupeOpenTabs()) as { closed?: number };
      notifyContextAction(
        res?.closed ? `Closed ${res.closed} duplicate tab${res.closed === 1 ? "" : "s"}.` : "No duplicate open tabs found."
      );
    } else if (id === "st-open-sidepanel") {
      const winId = tab?.windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      if (winId != null && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId: winId });
      }
    } else if (id === "st-exclude-domain") {
      const rawUrl = info.pageUrl || tab?.url || "";
      const host = extractDomain(rawUrl);
      if (host) {
        const pattern = `*://${host}/*`;
        if (!s.ignoreUrlPatterns.includes(pattern)) {
          await saveSettings({ ignoreUrlPatterns: [...s.ignoreUrlPatterns, pattern] });
          notifyContextAction(`Excluded ${host} from Kibo.`);
        } else {
          notifyContextAction(`${host} is already excluded.`);
        }
      }
    } else if (id.startsWith("st-send-tab-col:")) {
      await collapseTabsToCollection("currentTab", s, id.slice("st-send-tab-col:".length));
      void setupContextMenus();
      notifyContextAction("Moved tab to collection.");
    } else if (id.startsWith("st-send-win-col:")) {
      await collapseTabsToCollection("currentWindow", s, id.slice("st-send-win-col:".length));
      void setupContextMenus();
      notifyContextAction("Moved window to collection.");
    } else if (id === "st-open-dashboard") {
      await openOrFocusDashboard();
    } else if (id === "st-open-settings") {
      await chrome.runtime.openOptionsPage();
    }
  } catch (err) {
    notifyContextAction(String((err as Error)?.message || "Action failed."), false);
  }
});

chrome.commands?.onCommand.addListener(async (cmd) => {
  const s = await getSettings();
  if (cmd === "open-dashboard") {
    await openOrFocusDashboard();
  } else if (cmd === "save-all-windows") {
    await saveAllWindowsAsSession(s);
  } else if (cmd === "collapse-current-window") {
    await collapseTabsToCollection("currentWindow", s).catch(() => {});
  } else if (cmd === "nuke-all-windows") {
    await collapseTabsToCollection("nukeAll", s).catch(() => {});
  } else if (cmd === "switch-previous-tab") {
    await switchToPreviousActiveTab();
  } else if (cmd === "toggle-collapse-groups") {
    await handlers.toggleCollapseAllGroups();
  } else if (cmd === "group-by-domain") {
    await handlers.groupWindowByDomain();
  } else if (cmd === "dedupe-open-tabs") {
    await handlers.dedupeOpenTabs();
  } else if (cmd === "sleep-idle-tabs") {
    await checkIdleTabs(true);
  }
});

function escapeOmniboxXml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

chrome.omnibox?.onInputChanged?.addListener((text, suggest) => {
  const q = text.trim();
  if (!q) {
    suggest([]);
    return;
  }
  void handlers
    .searchAll({ q })
    .then((hits) => {
      const results = (hits as SearchHit[]).slice(0, 6).map((hit) => {
        const title = escapeOmniboxXml((hit.tab.title || hit.tab.url).slice(0, 80));
        const parent = escapeOmniboxXml(hit.parentTitle.slice(0, 40));
        const domain = escapeOmniboxXml(extractDomain(hit.tab.url));
        const badge = hit.source === "open" ? "Open" : hit.source === "collection" ? "Collection" : "Saved";
        const content =
          hit.source === "open" && hit.tab.id != null
            ? `st-focus:${hit.tab.id}:${hit.tab.url}`
            : hit.tab.url;
        return {
          content,
          description: `<match>${title}</match> <dim>— ${badge} · ${parent} (${domain})</dim>`,
        };
      });
      suggest(results);
    })
    .catch(() => suggest([]));
});

chrome.omnibox?.onInputEntered.addListener(async (text) => {
  const trimmed = text.trim();
  if (trimmed.startsWith("st-focus:")) {
    const rest = trimmed.slice("st-focus:".length);
    const sepIdx = rest.indexOf(":");
    const tabId = sepIdx > 0 ? Number(rest.slice(0, sepIdx)) : undefined;
    const url = sepIdx >= 0 ? rest.slice(sepIdx + 1) : "";
    if (url) {
      await handlers.focusOpenTab({ tabId: Number.isNaN(tabId) ? undefined : tabId, url });
      return;
    }
  }
  if (isRestorable(trimmed)) {
    await handlers.openUrl({ url: trimmed, active: true });
    return;
  }
  const q = encodeURIComponent(trimmed);
  await openOrFocusDashboard(`dashboard.html${q ? `?q=${q}` : ""}`);
});

import { createRpcHandlers } from "./handlers.ts";
import type { RpcHandlerMap } from "../shared/rpc.ts";

const handlers: RpcHandlerMap = createRpcHandlers({
  setupSidePanelBehavior,
  setupAlarms,
  setupContextMenus,
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.target === "offscreen" || msg?.target === "sidepanel") return false;
  if (typeof msg?.cmd !== "string") return false;
  (async () => {
    const cmd = typeof msg?.cmd === "string" ? msg.cmd : "";
    if (!Object.hasOwn(handlers, cmd)) throw new Error(`Unknown command: ${cmd}`);
    const fn = handlers[cmd as keyof RpcHandlerMap] as (m: unknown) => Promise<unknown>;
    return fn(msg);
  })().then(
    (r) => reply({ ok: true, r }),
    (e) => reply({ ok: false, error: String((e as Error)?.message || e) })
  );
  return true;
});

// Initialize runId immediately when the service worker wakes
void getRunId();
void updateBadge();
