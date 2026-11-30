import {
  computeWindowHash,
  countTabs,
  deduplicateWindows,
  extractDomain,
  findDuplicateOpenTabGroups,
  findDuplicateOpenTabIds,
  findMatchingSavedSession,
  hasContent,
  isGenericMultiTenantDomain,
  isRestorable,
  matchesSearchQuery,
  metaOf,
  normalizeUrlForDedupe,
  parseSearchQuery,
  signature,
  uid,
} from "../shared/core.ts";
import {
  clearSyncTombstones,
  deleteCollection,
  deleteSnapshots,
  forEachSnapshotDesc,
  getAllCollections,
  getAllSnapshots,
  getBootMetrics,
  getCollection,
  getMetaIndex,
  getRecovery,
  getSettings,
  getSnapshot,
  getSnapshotsByKind,
  putCollection,
  putSnapshot,
  recordSyncTombstones,
  restoreCollection as restoreCollectionFromDb,
  restoreSnapshots,
  saveSettings,
} from "../shared/db.ts";
import {
  CATEGORY_COLOR_MAP,
  applyHeuristicsToItems,
  classifyWithOnDeviceAi,
  computeTabOverload,
  getCategoryCorrections,
  getOnDeviceAiStatus,
  recordCategoryCorrection,
  type ClassifiableTab,
} from "../shared/auto-organize.ts";
import { cancelSnoozedTab, listSnoozedTabs, snoozeTab, wakeSnoozedTab } from "./snooze.ts";
import {
  collectionToSnapshot,
  exportAsBookmarksHtml,
  exportAsCsv,
  exportAsJson,
  exportAsMarkdown,
  exportAsOneTabText,
} from "../shared/import-export.ts";
import { checkForUpdates } from "./updates.ts";
import type { RpcHandlerMap } from "../shared/rpc.ts";
import type {
  AppStateSummary,
  CollectionRecord,
  SearchHit,
  SessionSnapshot,
  Settings,
  TabGroupColor,
} from "../shared/types.ts";
import { getRunId, pruneSnapshots } from "./autosave.ts";
import {
  deleteDriveBackup,
  deleteLocalBackup,
  downloadDriveBackup,
  driveSignIn,
  driveSignOut,
  driveSyncNow,
  getDriveBackupInfo,
  hasSessionDrivePassword,
  importFromRawText,
  listLocalBackups,
  listPinnedBookmarks,
  maybeAutoSyncDrive,
  pinToBookmarksBar,
  setSessionDrivePassword,
  showLocalBackup,
  syncCollectionsToBookmarks,
  unpinFromBookmarksBar,
  writeLocalBackup,
} from "./backups-sync.ts";
import { captureWindows, collapseTabsToCollection } from "./capture.ts";
import { clearRecovery, startupCheck, updateBadge } from "./recovery.ts";
import { restoreCollection, restoreSnapshot } from "./restore.ts";
import {
  checkIdleTabs,
  discardTabsByScope,
  getSessionWhitelist,
  incrementLocalStats,
  toggleSessionWhitelistDomain,
} from "./suspender.ts";

export interface HandlerDeps {
  setupSidePanelBehavior: (settings: Settings) => Promise<void>;
  setupAlarms: () => Promise<void>;
  setupContextMenus: () => Promise<void>;
}

export function createRpcHandlers(deps: HandlerDeps): RpcHandlerMap {
  const { setupSidePanelBehavior, setupAlarms, setupContextMenus } = deps;

  return {
    async state(): Promise<AppStateSummary> {
      const [settings, metrics, recovery, idx, cols, tabs, wins, scriptingGranted] = await Promise.all([
        getSettings(),
        getBootMetrics(),
        getRecovery(),
        getMetaIndex(),
        getAllCollections(),
        chrome.tabs.query({ windowType: "normal" }),
        chrome.windows.getAll({ windowTypes: ["normal"] }),
        chrome.permissions?.contains?.({ permissions: ["scripting"] }).catch(() => false) ?? Promise.resolve(false),
      ]);
      const sleepingTabs = tabs.filter(
        (t) => t.discarded || (t.url || "").startsWith(chrome.runtime.getURL("suspend.html"))
      ).length;

      return {
        settings,
        lastSaveAt: (metrics.lastSaveAt as number) || null,
        lastBackupAt: (metrics.lastBackupAt as number) || null,
        lastBackupError: (metrics.lastBackupError as string) || null,
        lastSyncAt: (metrics.lastSyncAt as number) || null,
        lastSyncError: (metrics.lastSyncError as string) || null,
        driveConnected: Boolean(metrics.driveToken),
        driveEmail: (metrics.driveEmail as string) || null,
        driveE2EUnlocked: settings.driveEncryptE2E ? await hasSessionDrivePassword() : true,
        scriptingPermissionGranted: Boolean(scriptingGranted),
        recovery,
        counts: {
          auto: idx.filter((m) => m.kind === "auto" || m.kind === "windowClose" || m.kind === "browserExit").length,
          named: idx.filter((m) => m.kind === "named" || m.kind === "imported").length,
          collections: cols.length,
          openWindows: wins.length,
          openTabs: tabs.length,
          sleepingTabs,
        },
      };
    },

    async listSnapshots() {
      return (await getMetaIndex()).filter((m) => m.deletedAt == null).sort((a, b) => b.t - a.t);
    },

    async getSnapshot({ id }) {
      return getSnapshot(id);
    },

    async getOpenWindows() {
      const settings = await getSettings();
      return captureWindows(settings, true, true);
    },

    async checkSaveMatch({ windowId } = {}) {
      const settings = await getSettings();
      let windows = await captureWindows(settings, true);
      if (windowId != null) {
        windows = windows.filter((w) => w.id === windowId);
      }
      const clean = windows.map(({ id: _id, ...rest }) => ({
        ...rest,
        tabs: rest.tabs.map(({ id: _tid, ...t }) => t),
      }));
      const named = await getSnapshotsByKind("named");
      const { exact, closest } = findMatchingSavedSession(clean, named);
      return {
        exact: exact ? metaOf(exact) : null,
        closest: closest ? { meta: metaOf(closest.snap), overlap: closest.overlap } : null,
      };
    },

    async saveNamed({ name, tags = [], startupRegistered = false, windowId, replaceId }) {
      const settings = await getSettings();
      let captured = await captureWindows(settings, true);
      if (windowId != null) {
        captured = captured.filter((w) => w.id === windowId);
      }
      const windows = captured.map(({ id: _id, ...rest }) => ({
        ...rest,
        tabs: rest.tabs.map(({ id: _tid, ...t }) => t),
      }));
      if (!windows.length) throw new Error("No open tabs to save.");
      const now = Date.now();

      if (replaceId) {
        const existing = await getSnapshot(replaceId);
        if (!existing) throw new Error("Session to update not found.");
        existing.windows = windows;
        existing.windowCount = windows.length;
        existing.tabCount = countTabs(windows);
        existing.sig = signature(windows);
        existing.updatedAt = now;
        if (name && name.trim()) existing.name = name.trim().slice(0, 120);
        const meta = await putSnapshot(existing);
        void maybeAutoSyncDrive(settings);
        return meta;
      }

      const snap: SessionSnapshot = {
        id: uid(),
        t: now,
        updatedAt: now,
        kind: "named",
        name: String(name || "").trim().slice(0, 120) || new Date(now).toLocaleString(),
        runId: "",
        deviceName: settings.deviceName || undefined,
        tags,
        startupRegistered,
        windows,
        windowCount: windows.length,
        tabCount: countTabs(windows),
        sig: signature(windows),
      };
      const meta = await putSnapshot(snap);
      void maybeAutoSyncDrive(settings);
      return meta;
    },

    async promoteSnapshot({ id, name }) {
      const s = await getSnapshot(id);
      if (!s) throw new Error("Session not found");
      s.kind = "named";
      s.name = String(name || s.name || "").trim().slice(0, 120) || new Date(s.t).toLocaleString();
      s.updatedAt = Date.now();
      return putSnapshot(s);
    },

    async updateSnapshot({ id, patch }) {
      const s = await getSnapshot(id);
      if (!s) throw new Error("Session not found");
      if (typeof patch?.name === "string") s.name = patch.name.trim().slice(0, 120);
      if (Array.isArray(patch?.tags)) {
        s.tags = patch.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter(Boolean);
      }
      if (typeof patch?.startupRegistered === "boolean") s.startupRegistered = patch.startupRegistered;
      if (typeof patch?.lastOpenedAt === "number" && Number.isFinite(patch.lastOpenedAt)) {
        s.lastOpenedAt = patch.lastOpenedAt;
      }
      if (Array.isArray(patch?.windows)) {
        s.windows = patch.windows;
        s.windowCount = patch.windows.length;
        s.tabCount = countTabs(patch.windows);
        s.sig = signature(patch.windows);
      }
      s.updatedAt = Date.now();
      await putSnapshot(s);
      return s;
    },

    async deduplicateSnapshot({ id }) {
      const s = await getSnapshot(id);
      if (!s) throw new Error("Session not found");
      const { windows, removed } = deduplicateWindows(s.windows);
      s.windows = windows;
      s.windowCount = windows.length;
      s.tabCount = countTabs(windows);
      s.sig = signature(windows);
      s.updatedAt = Date.now();
      await putSnapshot(s);
      return { removed, tabCount: s.tabCount };
    },

    async deleteSnapshots({ ids }) {
      await deleteSnapshots(ids);
      await recordSyncTombstones(ids);
      for (const id of ids) {
        void unpinFromBookmarksBar({ type: "session", id }).catch(() => {});
      }
      const settings = await getSettings();
      void maybeAutoSyncDrive(settings);
      return true;
    },

    async mergeSnapshots({ ids, name }) {
      if (!Array.isArray(ids) || ids.length < 2) {
        throw new Error("Select at least 2 sessions to merge.");
      }
      const loaded = (await Promise.all(ids.map((id) => getSnapshot(id)))).filter(
        (s): s is SessionSnapshot => Boolean(s)
      );
      if (loaded.length < 2) throw new Error("Selected sessions could not be found.");
      const windows = loaded.flatMap((s) => s.windows).filter((w) => w.tabs.length > 0);
      const now = Date.now();
      const merged: SessionSnapshot = {
        id: uid(),
        t: now,
        updatedAt: now,
        kind: "named",
        name: (name || "").trim() || `Merged (${loaded.map((s) => s.name || "Session").slice(0, 2).join(" + ")})`.slice(0, 80),
        runId: await getRunId(),
        windows,
        windowCount: windows.length,
        tabCount: countTabs(windows),
        sig: signature(windows),
        tags: Array.from(new Set(loaded.flatMap((s) => s.tags || []))),
      };
      return putSnapshot(merged);
    },

    async restoreSnapshot({ id, windowIndex = null, skipOpen, allowDuplicates = false, modeOverride }) {
      const snap = await getSnapshot(id);
      if (!snap) throw new Error("Session not found");
      const rec = await getRecovery();
      if (rec && rec.id === id) await clearRecovery();
      const res = await restoreSnapshot(snap, { windowIndex, skipOpen, allowDuplicates, modeOverride });
      snap.lastOpenedAt = Date.now();
      await putSnapshot(snap).catch(() => {});
      return res;
    },

    async dedupeOpenTabs() {
      const s = await getSettings();
      const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
      const ids = findDuplicateOpenTabIds(
        wins.map((w) => ({ tabs: w.tabs || [] })),
        { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules }
      );
      if (ids.length > 0) {
        await chrome.tabs.remove(ids).catch(() => {});
        void incrementLocalStats({ dupesClosedCount: ids.length });
      }
      return { closed: ids.length };
    },

    async groupWindowByDomain({ windowId } = {}) {
      if (typeof chrome?.tabs?.group !== "function") {
        throw new Error("Tab groups API is not available in this browser.");
      }
      const s = await getSettings();
      const targetWinId = windowId ?? (await chrome.windows.getLastFocused()).id;
      if (targetWinId == null) return { grouped: 0, groupCount: 0 };
      const suspendPrefix = chrome.runtime.getURL("suspend.html");
      const tabs = await chrome.tabs.query({ windowId: targetWinId });
      const existingGroupedIds = tabs
        .filter((t) => t.id != null && !t.pinned && typeof t.groupId === "number" && t.groupId >= 0)
        .map((t) => t.id as number);
      if (existingGroupedIds.length > 0 && typeof chrome?.tabs?.ungroup === "function") {
        await chrome.tabs.ungroup(existingGroupedIds as [number, ...number[]]);
        return { grouped: 0, groupCount: 0, ungrouped: existingGroupedIds.length };
      }
      const existingGroups =
        typeof chrome?.tabGroups?.query === "function"
          ? await chrome.tabGroups.query({ windowId: targetWinId }).catch(() => [])
          : [];
      await chrome.storage?.session
        ?.set({
          lastAutoGroupSnapshot: {
            windowId: targetWinId,
            groups: existingGroups.map((g) => ({ id: g.id, title: g.title, color: g.color, collapsed: g.collapsed })),
            tabs: tabs
              .filter((t) => t.id != null && !t.pinned)
              .map((t) => ({ id: t.id!, index: t.index, groupId: t.groupId ?? -1 })),
          },
        })
        .catch(() => {});

      const compiledRules = (s.regexGroupRules || [])
        .map((r) => {
          try {
            return { ...r, re: new RegExp(r.pattern, "i") };
          } catch {
            return null;
          }
        })
        .filter((r): r is NonNullable<typeof r> => Boolean(r));

      const byDomain = new Map<string, { ids: number[]; color?: TabGroupColor }>();
      for (const t of tabs) {
        if (t.id == null || t.pinned) continue;
        let u = t.pendingUrl || t.url || "";
        if (u.startsWith(suspendPrefix)) {
          const hashIdx = u.indexOf("#");
          if (hashIdx >= 0) {
            const orig = new URLSearchParams(u.slice(hashIdx + 1)).get("url");
            if (orig) u = orig;
          }
        }
        if (!isRestorable(u)) continue;
        const ruleHit = compiledRules.find((r) => r.re.test(u) || r.re.test(t.title || ""));
        let groupKey = ruleHit ? ruleHit.title : extractDomain(u);
        if (!ruleHit && isGenericMultiTenantDomain(groupKey)) {
          try {
            const seg = new URL(u).pathname.split("/").filter(Boolean)[0];
            if (seg && seg.length <= 24) groupKey = `${groupKey}/${seg}`;
          } catch {
            // keep domain
          }
        }
        const entry = byDomain.get(groupKey) || { ids: [], color: ruleHit?.color };
        entry.ids.push(t.id);
        byDomain.set(groupKey, entry);
      }
      let grouped = 0;
      let groupCount = 0;
      let lastError: unknown = null;
      for (const [domain, { ids, color }] of byDomain.entries()) {
        if (ids.length < 2) continue;
        try {
          const gid = await chrome.tabs.group({
            tabIds: ids as [number, ...number[]],
          });
          if (typeof chrome?.tabGroups?.update === "function" && typeof gid === "number") {
            const upd: chrome.tabGroups.UpdateProperties = { title: domain };
            if (color) upd.color = color;
            else if (s.autoTabGroupColor !== "random") upd.color = s.autoTabGroupColor;
            await chrome.tabGroups.update(gid, upd).catch(() => {});
          }
          grouped += ids.length;
          groupCount += 1;
        } catch (err) {
          lastError = err;
        }
      }
      if (grouped === 0 && lastError) {
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
      }
      return { grouped, groupCount };
    },

    async focusOpenTab({ windowId, url, tabId }) {
      if (tabId != null) {
        const target = await chrome.tabs.get(tabId).catch(() => null);
        if (target?.id != null) {
          if (target.windowId != null) await chrome.windows.update(target.windowId, { focused: true }).catch(() => {});
          await chrome.tabs.update(target.id, { active: true }).catch(() => {});
          return true;
        }
      }
      const tabs = await chrome.tabs.query(windowId != null ? { windowId } : { windowType: "normal" });
      const match = tabs.find((t) => (t.pendingUrl || t.url) === url);
      if (match?.id != null) {
        if (match.windowId != null) await chrome.windows.update(match.windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(match.id, { active: true }).catch(() => {});
        return true;
      }
      await chrome.tabs.create({ url });
      return true;
    },

    async closeOpenTab({ windowId, url, tabId }) {
      if (tabId != null) {
        const removed = await chrome.tabs.remove(tabId).then(() => true).catch(() => false);
        if (removed) return true;
      }
      const tabs = await chrome.tabs.query(windowId != null ? { windowId } : { windowType: "normal" });
      const match = tabs.find((t) => (t.pendingUrl || t.url) === url);
      if (match?.id != null) {
        await chrome.tabs.remove(match.id).catch(() => {});
        return true;
      }
      return false;
    },

    async pinToBookmarksBar({ type, id, title }) {
      return pinToBookmarksBar({ type, id, title });
    },

    async unpinFromBookmarksBar({ type, id }) {
      return unpinFromBookmarksBar({ type, id });
    },

    async listPinnedBookmarks() {
      return listPinnedBookmarks();
    },

    async dismissRecovery() {
      await clearRecovery();
      return true;
    },

    async checkRecoveryNow() {
      return startupCheck(true);
    },

    async collapse({ scope, targetCollectionId, windowId, closeTabs }) {
      const s = await getSettings();
      const effectiveSettings = typeof closeTabs === "boolean" ? { ...s, closeTabsAfterCapture: closeTabs } : s;
      const res = await collapseTabsToCollection(scope, effectiveSettings, targetCollectionId, windowId);
      void syncCollectionsToBookmarks().catch(() => {});
      void setupContextMenus();
      void maybeAutoSyncDrive(s);
      return res;
    },

    async listCollections() {
      return (await getAllCollections()).filter((c) => c.deletedAt == null);
    },

    async saveCollection({ col }) {
      const saved = await putCollection({ ...col, updatedAt: Date.now() });
      void syncCollectionsToBookmarks().catch(() => {});
      void setupContextMenus();
      const settings = await getSettings();
      void maybeAutoSyncDrive(settings);
      return saved;
    },

    async createCollection({ title, kind = "group", parentFolderId = null, color = "blue" }) {
      const now = Date.now();
      const col: CollectionRecord = {
        id: uid(),
        parentFolderId: parentFolderId ?? null,
        kind: kind || "group",
        title: String(title || "New Collection").trim().slice(0, 120),
        color: color || "blue",
        createdAt: now,
        updatedAt: now,
        order: 0,
        tags: [],
        items: [],
      };
      const saved = await putCollection(col);
      void setupContextMenus();
      return saved;
    },

    async addTabsToCollection({ collectionId, title, tabs }) {
      const now = Date.now();
      const valid = (tabs || []).filter((t) => t.url && isRestorable(t.url));
      if (!valid.length) throw new Error("No restorable tabs selected.");

      let col: CollectionRecord | null = collectionId ? await getCollection(collectionId) : null;
      if (!col) {
        col = {
          id: uid(),
          parentFolderId: null,
          kind: "group",
          title: String(title || "").trim().slice(0, 120) || `Selected Tabs · ${new Date(now).toLocaleTimeString()}`,
          color: "#0B87C9",
          createdAt: now,
          updatedAt: now,
          order: 0,
          tags: [],
          items: [],
        };
      }

      const existingUrls = new Set(col.items.map((i) => i.url));
      let added = 0;
      for (const t of valid) {
        if (existingUrls.has(t.url)) continue;
        existingUrls.add(t.url);
        col.items.push({
          id: uid(),
          url: t.url,
          title: String(t.title || t.url).slice(0, 500),
          favIconUrl: t.favIconUrl,
          pinned: t.pinned,
          addedAt: now,
        });
        added++;
      }
      col.updatedAt = now;
      const saved = await putCollection(col);
      void syncCollectionsToBookmarks().catch(() => {});
      void setupContextMenus();
      const settings = await getSettings();
      void maybeAutoSyncDrive(settings);
      return { collection: saved, added };
    },

    async deleteCollection({ id }) {
      await deleteCollection(id);
      await recordSyncTombstones([id]);
      void unpinFromBookmarksBar({ type: "collection", id }).catch(() => {});
      void syncCollectionsToBookmarks().catch(() => {});
      void setupContextMenus();
      const settings = await getSettings();
      void maybeAutoSyncDrive(settings);
      return true;
    },

    async restoreCollection({ id, actionOverride, modeOverride }) {
      const col = await getCollection(id);
      if (!col) throw new Error("Collection not found");
      const res = await restoreCollection(col, { actionOverride, modeOverride });
      const refreshed = await getCollection(id);
      if (refreshed) {
        refreshed.lastOpenedAt = Date.now();
        await putCollection(refreshed).catch(() => {});
      }
      return res;
    },

    async saveWindowAsSpace({ title, windowId } = {}) {
      const settings = await getSettings();
      const curWin = windowId != null
        ? await chrome.windows.get(windowId, { populate: true }).catch(() => null)
        : await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
      if (!curWin?.id) throw new Error("No active window found.");
      const tabs = (curWin.tabs || [])
        .filter((t) => {
          const u = t.pendingUrl || t.url || "";
          return isRestorable(u) && !u.startsWith(chrome.runtime.getURL(""));
        })
        .map((t) => ({
          id: uid(),
          url: t.pendingUrl || t.url || "",
          title: t.title || t.url || "",
          favIconUrl: t.favIconUrl,
          pinned: t.pinned,
          addedAt: Date.now(),
        }));
      if (!tabs.length) throw new Error("No restorable tabs in this window.");
      const now = Date.now();
      const col: CollectionRecord = {
        id: uid(),
        parentFolderId: null,
        kind: "group",
        title: String(title || "").trim().slice(0, 120) || `Collection · ${new Date(now).toLocaleTimeString()}`,
        color: settings.autoTabGroupColor === "random" ? "#0B87C9" : settings.autoTabGroupColor,
        trackingWindowId: curWin.id,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
        order: 0,
        tags: [],
        items: tabs,
      };
      const saved = await putCollection(col);
      void syncCollectionsToBookmarks().catch(() => {});
      return saved;
    },

    async switchSpace({ collectionId }) {
      const target = await getCollection(collectionId);
      if (!target) throw new Error("Collection not found");
      const curWin = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
      if (!curWin?.id) throw new Error("No active window found.");

      const settings = await getSettings();
      const ownPrefix = chrome.runtime.getURL("");
      const allCols = await getAllCollections();
      const activeSpace = allCols.find((c) => c.trackingWindowId === curWin.id);
      const restorableCurTabs = (curWin.tabs || []).filter((t) => {
        const u = t.pendingUrl || t.url || "";
        return isRestorable(u) && !u.startsWith(ownPrefix);
      });

      if (activeSpace && activeSpace.id !== target.id) {
        const existingQueues = new Map<string, CollectionRecord["items"]>();
        const archivedItems: CollectionRecord["items"] = [];
        for (const item of activeSpace.items) {
          if (item.archived) {
            archivedItems.push(item);
            continue;
          }
          const list = existingQueues.get(item.url) || [];
          list.push(item);
          existingQueues.set(item.url, list);
        }
        const nextActive = restorableCurTabs.map((t) => {
          const url = t.pendingUrl || t.url || "";
          const prev = existingQueues.get(url)?.shift();
          const title = t.title || url;
          if (prev) {
            return { ...prev, title, favIconUrl: t.favIconUrl ?? prev.favIconUrl, pinned: t.pinned };
          }
          return {
            id: uid(),
            url,
            title,
            favIconUrl: t.favIconUrl,
            pinned: t.pinned,
            addedAt: Date.now(),
          };
        });
        if (nextActive.length) activeSpace.items = [...nextActive, ...archivedItems];
        activeSpace.trackingWindowId = null;
        activeSpace.updatedAt = Date.now();
        await putCollection(activeSpace);
      } else if (!activeSpace && restorableCurTabs.length > 0) {
        const captured = (await captureWindows(settings, true)).filter((w) => w.id === curWin.id);
        const cleanWins = captured.map(({ id: _id, ...rest }) => ({
          ...rest,
          tabs: rest.tabs.map(({ id: _tid, ...t }) => t),
        }));
        if (cleanWins.length && hasContent(cleanWins)) {
          const now = Date.now();
          await putSnapshot({
            id: uid(),
            t: now,
            updatedAt: now,
            kind: "windowClose",
            name: `Before switching to ${target.title}`.slice(0, 120),
            runId: await getRunId(),
            deviceName: settings.deviceName || undefined,
            windows: cleanWins,
            windowCount: cleanWins.length,
            tabCount: countTabs(cleanWins),
            sig: signature(cleanWins),
          });
        }
      }

      target.trackingWindowId = curWin.id;
      target.lastOpenedAt = Date.now();
      await putCollection(target);

      const res = await restoreCollection(target, {
        actionOverride: "keep",
        modeOverride: "currentWindow",
        skipOpen: false,
      });
      void syncCollectionsToBookmarks().catch(() => {});
      return res;
    },

    async searchAll({ q }): Promise<SearchHit[]> {
      const parsed = parseSearchQuery(q);
      if (!parsed.orBranches.length) return [];
      const hits: SearchHit[] = [];
      const seen = new Set<string>();

      const settings = await getSettings();
      const openWins = await captureWindows(settings, true, true);
      openWins.forEach((w, wi) => {
        for (const t of w.tabs) {
          if (matchesSearchQuery(parsed, t.title, t.url, "open", `window ${wi + 1}`) && !seen.has(t.url)) {
            seen.add(t.url);
            hits.push({
              source: "open",
              id: String(w.id ?? wi),
              parentTitle: `Open · Window ${wi + 1}`,
              t: Date.now(),
              kind: "open",
              windowIndex: wi,
              tab: t,
              windowId: w.id,
              tabId: t.id,
            });
          }
        }
      });

      await forEachSnapshotDesc((s) => {
        if (s.deletedAt != null) return;
        s.windows.forEach((w, wi) => {
          for (const t of w.tabs) {
            const extra = `${s.name} ${(s.tags || []).join(" ")}`;
            if (matchesSearchQuery(parsed, t.title, t.url, "snapshot", extra) && !seen.has(t.url)) {
              seen.add(t.url);
              hits.push({
                source: "snapshot",
                id: s.id,
                parentTitle: s.name || new Date(s.t).toLocaleString(),
                t: s.t,
                kind: s.kind,
                windowIndex: wi,
                tab: t,
              });
            }
          }
        });
        if (hits.length >= 250) return false;
      });

      const cols = await getAllCollections();
      for (const c of cols) {
        if (c.deletedAt != null) continue;
        for (const item of c.items) {
          if (item.archived) continue;
          const extra = `${item.notes || ""} ${c.title} ${c.tags.join(" ")} ${(item.tags || []).join(" ")}`;
          if (matchesSearchQuery(parsed, item.title, item.url, "collection", extra)) {
            hits.push({
              source: "collection",
              id: c.id,
              parentTitle: c.title,
              t: c.updatedAt,
              kind: "collection",
              tab: { url: item.url, title: item.title, favIconUrl: item.favIconUrl, pinned: item.pinned },
            });
          }
        }
      }

      if (settings.searchIncludeHistory && chrome.history?.search && hits.length < 280) {
        const hasHistory = await chrome.permissions.contains({ permissions: ["history"] }).catch(() => false);
        if (hasHistory) {
          const plainText = q.replace(/-?[tus]:\S+/gi, "").replace(/\bOR\b/g, "").trim();
          const hist = await chrome.history.search({ text: plainText, maxResults: 30 }).catch(() => []);
          for (const h of hist) {
            if (!h.url || seen.has(h.url)) continue;
            if (matchesSearchQuery(parsed, h.title || h.url, h.url, "history")) {
              seen.add(h.url);
              hits.push({
                source: "history",
                id: h.id,
                parentTitle: "Browser History",
                t: h.lastVisitTime || Date.now(),
                kind: "history",
                tab: { url: h.url, title: h.title || h.url },
              });
            }
          }
        }
      }
      return hits.slice(0, 300);
    },

    async sleepIdleNow() {
      const count = await checkIdleTabs(true);
      return { count };
    },

    async openUrl({ url, active }) {
      const cleanUrl = String(url || "").trim();
      if (!cleanUrl || /^(javascript|vbscript|data):/i.test(cleanUrl)) {
        throw new Error("This address is restricted by the browser and can't be opened here.");
      }
      const targetUrl = isRestorable(cleanUrl)
        ? cleanUrl
        : chrome.runtime.getURL(`replaced.html#${new URLSearchParams({ url: cleanUrl }).toString()}`);
      const s = await getSettings();
      const shouldActivate =
        active !== undefined
          ? active
          : s.urlClickInClosedSession === "focused"
            ? true
            : s.urlClickInClosedSession === "closed"
              ? false
              : s.switchToOpenedTab;
      const createOpts: chrome.tabs.CreateProperties = { url: targetUrl, active: shouldActivate };
      if (s.openNextToActive) {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        if (activeTab && typeof activeTab.index === "number") {
          createOpts.index = activeTab.index + 1;
          createOpts.windowId = activeTab.windowId;
        }
      }
      await chrome.tabs.create(createOpts);
      return true;
    },

    async exportData({ format, ids, collectionIds }) {
      const [all, allCols] = await Promise.all([getAllSnapshots(), getAllCollections()]);
      if (collectionIds?.length) {
        const pickedCols = allCols.filter((c) => collectionIds.includes(c.id));
        if (format === "json") return exportAsJson([], pickedCols);
        const colSnaps = pickedCols.map(collectionToSnapshot);
        if (format === "html") return exportAsBookmarksHtml(colSnaps);
        if (format === "csv") return exportAsCsv(colSnaps);
        if (format === "markdown") return exportAsMarkdown(colSnaps);
        return exportAsOneTabText(colSnaps);
      }

      const selected = ids?.length ? all.filter((s) => ids.includes(s.id)) : all;
      const includeCols = !ids?.length;
      if (format === "json") return exportAsJson(selected, includeCols ? allCols : undefined);

      const exportSnaps = includeCols
        ? [...selected, ...allCols.filter((c) => c.kind === "group" && !c.archived && c.items.length > 0).map(collectionToSnapshot)]
        : selected;
      if (format === "html") return exportAsBookmarksHtml(exportSnaps);
      if (format === "csv") return exportAsCsv(exportSnaps);
      if (format === "markdown") return exportAsMarkdown(exportSnaps);
      return exportAsOneTabText(exportSnaps);
    },

    async importData({ text, password }) {
      const res = await importFromRawText(text, password);
      void syncCollectionsToBookmarks().catch(() => {});
      void setupContextMenus();
      const settings = await getSettings();
      void maybeAutoSyncDrive(settings);
      return res;
    },

    async setSettings({ patch }) {
      const next = await saveSettings(patch);
      await chrome.storage.local.set({ settingsUpdatedAt: Date.now() }).catch(() => {});
      if (patch && "driveEncryptE2E" in patch && !next.driveEncryptE2E) {
        await setSessionDrivePassword(null);
      }
      const keys = Object.keys(patch || {});
      if (keys.includes("toolbarClickAction")) {
        await setupSidePanelBehavior(next);
      }
      if (keys.includes("contextMenuEnabled") || keys.includes("contextMenuItems")) {
        await setupContextMenus();
      }
      const alarmKeys = [
        "autoSaveEnabled",
        "autoSaveIntervalMin",
        "localBackupSchedule",
        "dailySleepEnabled",
        "dailySleepTime",
        "driveSyncEnabled",
        "driveAutoSync",
        "driveEncryptE2E",
      ];
      if (keys.length === 0 || keys.some((k) => alarmKeys.includes(k))) {
        await setupAlarms();
      }
      const retentionKeys = [
        "historyDays",
        "maxAutoSnapshots",
        "thinAfter2hHourly",
        "thinAfter48hDaily",
        "maxWindowCloseSaves",
        "maxBrowserExitSaves",
        "purgeUnnamedClosedDays",
      ];
      if (keys.length === 0 || keys.some((k) => retentionKeys.includes(k))) {
        await pruneSnapshots();
      }
      if (keys.length === 0 || keys.includes("showBadgeAlert") || keys.includes("showTabCountBadge")) {
        await updateBadge();
      }
      if (patch && patch.mirrorToBookmarks) {
        void syncCollectionsToBookmarks().catch(() => {});
      }
      void maybeAutoSyncDrive(next);
      return next;
    },

    async backupNow() {
      return writeLocalBackup();
    },

    async listLocalBackups() {
      return listLocalBackups();
    },

    async showLocalBackup({ id }) {
      await showLocalBackup(id);
      return true;
    },

    async deleteLocalBackup({ id }) {
      await deleteLocalBackup(id);
      return true;
    },

    async driveSignIn({ clientId, clientSecret }) {
      const res = await driveSignIn(clientId, clientSecret);
      await saveSettings({
        driveClientId: clientId.trim(),
        ...(clientSecret !== undefined ? { driveClientSecret: clientSecret.trim() } : {}),
        driveSyncEnabled: true,
      });
      return res;
    },

    async driveSignOut() {
      await driveSignOut();
      await saveSettings({ driveSyncEnabled: false });
      return true;
    },

    async driveSyncNow({ password } = {}) {
      return driveSyncNow(password);
    },

    async getDriveBackupInfo() {
      return getDriveBackupInfo();
    },

    async downloadDriveBackup() {
      return downloadDriveBackup();
    },

    async deleteDriveBackup() {
      return deleteDriveBackup();
    },

    async openSidePanel() {
      const win = await chrome.windows.getLastFocused();
      if (win.id != null && chrome.sidePanel?.open) {
        await chrome.sidePanel.open({ windowId: win.id });
      }
      return true;
    },

    async storageStats() {
      const bytes = (await chrome.storage.local.getBytesInUse?.(null).catch(() => null)) ?? null;
      const est = await navigator.storage?.estimate?.().catch(() => null);
      return { extensionLocalBytes: bytes, indexedDbBytes: est?.usage ?? null };
    },

    async compressAllFavicons() {
      const snaps = await getAllSnapshots();
      let updatedSnapshots = 0;
      for (const snap of snaps) {
        let changed = false;
        const nextWins = snap.windows.map((w) => ({
          ...w,
          tabs: w.tabs.map((t) => {
            if (t.favIconUrl && t.favIconUrl.startsWith("data:") && t.favIconUrl.length > 512) {
              changed = true;
              const copy = { ...t };
              delete copy.favIconUrl;
              return copy;
            }
            return t;
          }),
        }));
        if (changed) {
          await putSnapshot({ ...snap, windows: nextWins, updatedAt: Date.now() });
          updatedSnapshots += 1;
        }
      }

      const cols = await getAllCollections();
      let updatedCollections = 0;
      for (const col of cols) {
        let changed = false;
        const nextItems = col.items.map((it) => {
          if (it.favIconUrl && it.favIconUrl.startsWith("data:") && it.favIconUrl.length > 512) {
            changed = true;
            const copy = { ...it };
            delete copy.favIconUrl;
            return copy;
          }
          return it;
        });
        if (changed) {
          await putCollection({ ...col, items: nextItems, updatedAt: Date.now() });
          updatedCollections += 1;
        }
      }
      return { updatedSnapshots, updatedCollections };
    },

    async importReadingList() {
      const rl = (chrome as unknown as { readingList?: { query: (q: Record<string, unknown>) => Promise<Array<{ url: string; title: string; creationTime?: number }>> } }).readingList;
      if (!rl?.query) {
        throw new Error("Allow Reading List permission in Chrome to import Reading List items.");
      }
      const entries = await rl.query({});
      const valid = entries.filter((e) => isRestorable(e.url));
      if (valid.length === 0) {
        return { imported: 0, collectionId: null };
      }
      const now = Date.now();
      const existingCols = await getAllCollections();
      const existing = existingCols.find((c) => c.kind === "group" && c.title === "Chrome Reading List");
      if (existing) {
        const seenUrls = new Set(existing.items.map((i) => i.url));
        const additions = valid
          .filter((e) => !seenUrls.has(e.url))
          .map((e) => ({
            id: uid(),
            url: e.url,
            title: e.title || e.url,
            addedAt: e.creationTime || now,
          }));
        if (additions.length === 0) {
          return { imported: 0, collectionId: existing.id };
        }
        await putCollection({
          ...existing,
          updatedAt: now,
          items: [...existing.items, ...additions],
        });
        return { imported: additions.length, collectionId: existing.id };
      }
      const col: CollectionRecord = {
        id: uid(),
        parentFolderId: null,
        kind: "group",
        title: "Chrome Reading List",
        color: "#0EA5E9",
        createdAt: now,
        updatedAt: now,
        order: 0,
        tags: ["reading-list"],
        items: valid.map((e) => ({
          id: uid(),
          url: e.url,
          title: e.title || e.url,
          addedAt: e.creationTime || now,
        })),
      };
      await putCollection(col);
      return { imported: col.items.length, collectionId: col.id };
    },

    async checkForUpdates() {
      return await checkForUpdates();
    },

    async applyPendingUpdate() {
      chrome.runtime.reload();
      return { ok: true };
    },

    async listRecentlyClosed() {
      const granted = chrome.permissions?.contains
        ? await chrome.permissions.contains({ permissions: ["sessions"] }).catch(() => false)
        : Boolean(chrome.sessions?.getRecentlyClosed);
      if (!granted || !chrome.sessions?.getRecentlyClosed) {
        return { granted: false, items: [] };
      }
      const sessions = await chrome.sessions.getRecentlyClosed({ maxResults: 25 }).catch(() => []);
      const items = sessions
        .map((entry) => {
          if (entry.tab) {
            return {
              sessionId: entry.tab.sessionId || "",
              lastModified: entry.lastModified * 1000,
              isWindow: false,
              title: entry.tab.title || entry.tab.url || "Closed tab",
              url: entry.tab.url || "",
              tabCount: 1,
            };
          }
          if (entry.window) {
            const tabs = entry.window.tabs || [];
            return {
              sessionId: entry.window.sessionId || "",
              lastModified: entry.lastModified * 1000,
              isWindow: true,
              title: `Closed window (${tabs.length} ${tabs.length === 1 ? "tab" : "tabs"})`,
              url: tabs[0]?.url || "",
              tabCount: tabs.length,
            };
          }
          return null;
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x && x.sessionId));
      return { granted: true, items };
    },

    async restoreRecentlyClosed({ sessionId }) {
      if (!chrome.sessions?.restore) {
        throw new Error("Sessions API is not available.");
      }
      await chrome.sessions.restore(sessionId);
      return { ok: true };
    },

    async listTrash() {
      const [metas, cols] = await Promise.all([getMetaIndex(), getAllCollections()]);
      return {
        snapshots: metas.filter((m) => m.deletedAt != null).sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)),
        collections: cols.filter((c) => c.deletedAt != null).sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)),
      };
    },

    async restoreFromTrash({ kind, ids }) {
      if (kind === "snapshot") {
        await restoreSnapshots(ids);
      } else {
        for (const id of ids) {
          await restoreCollectionFromDb(id);
        }
      }
      await clearSyncTombstones(ids);
      return true;
    },

    async emptyTrash() {
      const [metas, cols] = await Promise.all([getMetaIndex(), getAllCollections()]);
      const snapIds = metas.filter((m) => m.deletedAt != null).map((m) => m.id);
      const colIds = cols.filter((c) => c.deletedAt != null).map((c) => c.id);
      if (snapIds.length > 0) await deleteSnapshots(snapIds, true);
      for (const id of colIds) await deleteCollection(id, true);
      return { snapshots: snapIds.length, collections: colIds.length };
    },

    async snoozeTab(req) {
      return snoozeTab(req);
    },

    async listSnoozedTabs() {
      return listSnoozedTabs();
    },

    async wakeSnoozedTab({ id }) {
      return wakeSnoozedTab(id);
    },

    async cancelSnoozedTab({ id }) {
      return cancelSnoozedTab(id);
    },

    async groupByCategory({ windowId, useAi = true } = {}) {
      const targetWinId =
        windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      const tabs = await chrome.tabs.query(targetWinId != null ? { windowId: targetWinId } : { currentWindow: true });
      const candidates: ClassifiableTab[] = [];
      for (const t of tabs) {
        if (t.id == null || t.pinned) continue;
        const u = t.pendingUrl || t.url || "";
        if (!isRestorable(u)) continue;
        candidates.push({ id: t.id, url: u, title: t.title || u });
      }
      if (candidates.length === 0) return { grouped: 0, groupCount: 0, usedAi: false };

      const corrections = await getCategoryCorrections();
      const byCategory = new Map<string, number[]>();
      const remaining: ClassifiableTab[] = [];

      for (const tab of candidates) {
        const domain = extractDomain(tab.url).toLowerCase();
        const corr =
          corrections.find((c) => c.url === tab.url) ||
          corrections.find((c) => c.domain === domain);
        if (corr) {
          const list = byCategory.get(corr.correctedCategory) || [];
          list.push(tab.id);
          byCategory.set(corr.correctedCategory, list);
        } else {
          remaining.push(tab);
        }
      }

      const { matched, unmatched } = applyHeuristicsToItems(remaining);
      for (const m of matched) {
        const list = byCategory.get(m.target) || [];
        list.push(m.item.id);
        byCategory.set(m.target, list);
      }

      let usedAi = false;
      if (useAi && unmatched.length > 0) {
        const aiMap = await classifyWithOnDeviceAi(unmatched);
        if (aiMap.size > 0) usedAi = true;
        for (const tab of unmatched) {
          const cat = aiMap.get(tab.id);
          if (cat) {
            const list = byCategory.get(cat) || [];
            list.push(tab.id);
            byCategory.set(cat, list);
          }
        }
      }

      let grouped = 0;
      let groupCount = 0;
      for (const [category, ids] of byCategory.entries()) {
        if (ids.length < 2) continue;
        try {
          const gid = await chrome.tabs.group({
            tabIds: ids as [number, ...number[]],
          });
          if (typeof chrome?.tabGroups?.update === "function" && typeof gid === "number") {
            const color = CATEGORY_COLOR_MAP[category];
            await chrome.tabGroups
              .update(gid, color ? { title: category, color } : { title: category })
              .catch(() => {});
          }
          grouped += ids.length;
          groupCount += 1;
        } catch {
          // ignore individual group errors
        }
      }
      return { grouped, groupCount, usedAi };
    },

    async recordCategoryCorrection({ url, originalCategory, correctedCategory }) {
      await recordCategoryCorrection(url, originalCategory, correctedCategory);
      return true;
    },

    async getOnDeviceAiStatus() {
      return { status: await getOnDeviceAiStatus() };
    },

    async getTabOverload({ windowId } = {}) {
      const targetWinId =
        windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      const tabs = await chrome.tabs.query(targetWinId != null ? { windowId: targetWinId } : { currentWindow: true });
      return computeTabOverload(tabs);
    },

    async findDuplicateOpenTabs() {
      const s = await getSettings();
      const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
      return findDuplicateOpenTabGroups(
        wins.map((w) => ({ id: w.id, tabs: w.tabs || [] })),
        { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules }
      );
    },

    async closeTabIds({ tabIds }) {
      const valid = tabIds.filter((id) => typeof id === "number");
      if (valid.length > 0) {
        await chrome.tabs.remove(valid).catch(() => {});
        void incrementLocalStats({ dupesClosedCount: valid.length });
      }
      return { closed: valid.length };
    },

    async groupByLastAccess({ windowId } = {}) {
      if (typeof chrome?.tabs?.group !== "function") {
        throw new Error("Tab groups API is not available in this browser.");
      }
      const targetWinId = windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      if (targetWinId == null) return { grouped: 0, groupCount: 0 };
      const tabs = await chrome.tabs.query({ windowId: targetWinId });
      const existingGroups =
        typeof chrome?.tabGroups?.query === "function"
          ? await chrome.tabGroups.query({ windowId: targetWinId }).catch(() => [])
          : [];
      await chrome.storage?.session
        ?.set({
          lastAutoGroupSnapshot: {
            windowId: targetWinId,
            groups: existingGroups.map((g) => ({ id: g.id, title: g.title, color: g.color, collapsed: g.collapsed })),
            tabs: tabs
              .filter((t) => t.id != null && !t.pinned)
              .map((t) => ({ id: t.id!, index: t.index, groupId: t.groupId ?? -1 })),
          },
        })
        .catch(() => {});

      const now = Date.now();
      const buckets: Array<{ label: string; color: TabGroupColor; ids: number[] }> = [
        { label: "Active (< 1h)", color: "green", ids: [] },
        { label: "Today (< 24h)", color: "blue", ids: [] },
        { label: "Older (1–7d)", color: "yellow", ids: [] },
        { label: "Stale (> 7d)", color: "grey", ids: [] },
      ];
      for (const t of tabs) {
        if (t.id == null || t.pinned) continue;
        const u = t.pendingUrl || t.url || "";
        if (!isRestorable(u)) continue;
        const lastAcc = (t as { lastAccessed?: number }).lastAccessed ?? now;
        const ageMs = now - lastAcc;
        if (ageMs < 3600_000) buckets[0].ids.push(t.id);
        else if (ageMs < 86400_000) buckets[1].ids.push(t.id);
        else if (ageMs < 7 * 86400_000) buckets[2].ids.push(t.id);
        else buckets[3].ids.push(t.id);
      }
      let grouped = 0;
      let groupCount = 0;
      for (const b of buckets) {
        if (b.ids.length < 2) continue;
        try {
          const gid = await chrome.tabs.group({ tabIds: b.ids as [number, ...number[]] });
          if (typeof chrome?.tabGroups?.update === "function" && typeof gid === "number") {
            await chrome.tabGroups.update(gid, { title: b.label, color: b.color }).catch(() => {});
          }
          grouped += b.ids.length;
          groupCount++;
        } catch {
          // ignore
        }
      }
      return { grouped, groupCount };
    },

    async toggleCollapseAllGroups({ windowId } = {}) {
      if (typeof chrome?.tabGroups?.query !== "function") return { collapsed: false, count: 0 };
      const targetWinId = windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      const groups = await chrome.tabGroups.query(targetWinId != null ? { windowId: targetWinId } : {});
      if (!groups.length) return { collapsed: false, count: 0 };
      const anyExpanded = groups.some((g) => !g.collapsed);
      const nextCollapsed = anyExpanded;
      for (const g of groups) {
        await chrome.tabGroups.update(g.id, { collapsed: nextCollapsed }).catch(() => {});
      }
      return { collapsed: nextCollapsed, count: groups.length };
    },

    async undoLastAutoGroup({ windowId } = {}) {
      const res = (await chrome.storage?.session?.get("lastAutoGroupSnapshot").catch(() => ({}))) as
        | {
            lastAutoGroupSnapshot?: {
              windowId: number;
              groups?: Array<{ id: number; title?: string; color?: TabGroupColor; collapsed?: boolean }>;
              tabs: Array<{ id: number; index: number; groupId: number }>;
            };
          }
        | undefined;
      const snap = res?.lastAutoGroupSnapshot;
      if (!snap || (windowId != null && snap.windowId !== windowId)) return { restored: false };

      const ungroupedIds = snap.tabs.filter((t) => t.groupId < 0).map((t) => t.id);
      if (ungroupedIds.length > 0) {
        await chrome.tabs.ungroup(ungroupedIds as [number, ...number[]]).catch(() => {});
      }

      const byOldGroup = new Map<number, number[]>();
      for (const item of snap.tabs) {
        if (item.groupId >= 0) {
          const list = byOldGroup.get(item.groupId) || [];
          list.push(item.id);
          byOldGroup.set(item.groupId, list);
        }
      }
      const groupMeta = new Map((snap.groups || []).map((g) => [g.id, g]));
      for (const [oldGid, tabIds] of byOldGroup.entries()) {
        try {
          await chrome.tabs.group({ tabIds: tabIds as [number, ...number[]], groupId: oldGid });
        } catch {
          const newGid = await chrome.tabs.group({ tabIds: tabIds as [number, ...number[]] }).catch(() => null);
          const meta = groupMeta.get(oldGid);
          if (typeof newGid === "number" && meta && typeof chrome?.tabGroups?.update === "function") {
            await chrome.tabGroups
              .update(newGid, { title: meta.title, color: meta.color, collapsed: meta.collapsed })
              .catch(() => {});
          }
        }
      }

      for (const item of snap.tabs) {
        await chrome.tabs.move(item.id, { index: item.index }).catch(() => {});
      }
      await chrome.storage?.session?.remove("lastAutoGroupSnapshot").catch(() => {});
      return { restored: true };
    },

    async renameOpenTab({ tabId, title }) {
      const hasScripting = await chrome.permissions.contains({ permissions: ["scripting"] }).catch(() => false);
      if (!hasScripting) throw new Error("Scripting permission is required to rename live tabs.");
      const clean = String(title || "").trim().slice(0, 120);
      if (!clean) return { ok: false };
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (newTitle: string) => {
          document.title = newTitle;
        },
        args: [clean],
      });
      return { ok: true };
    },

    async keepOnlyTabs({ keepTabIds, windowId }) {
      const s = await getSettings();
      const targetWinId = windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      if (targetWinId == null) return { closedCount: 0 };
      const tabs = await chrome.tabs.query({ windowId: targetWinId });
      const keepSet = new Set(keepTabIds);
      const toClose = tabs.filter((t) => {
        if (t.id == null || keepSet.has(t.id) || t.pinned) return false;
        const u = t.pendingUrl || t.url || "";
        return isRestorable(u) && !u.startsWith(chrome.runtime.getURL(""));
      });
      if (!toClose.length) return { closedCount: 0 };
      const now = Date.now();
      const col = await putCollection({
        id: uid(),
        parentFolderId: null,
        kind: "group",
        title: `Saved · ${new Date(now).toLocaleTimeString()}`,
        color: "#0EA5E9",
        createdAt: now,
        updatedAt: now,
        order: 0,
        tags: ["keep-only"],
        items: toClose.map((t) => ({
          id: uid(),
          url: t.pendingUrl || t.url || "",
          title: t.title || t.url || "",
          favIconUrl: t.favIconUrl,
          addedAt: now,
        })),
      });
      const ids = toClose.map((t) => t.id!).filter((id) => typeof id === "number");
      if (s.closeTabsAfterCapture && ids.length > 0) {
        await chrome.tabs.remove(ids).catch(() => {});
      }
      void incrementLocalStats({ tabsSavedCount: toClose.length });
      return { closedCount: s.closeTabsAfterCapture ? ids.length : 0, collectionId: col.id };
    },

    async mergeOpenTabsToCollection({ collectionId, closeTabs = true, windowId }) {
      const col = await getCollection(collectionId);
      if (!col) throw new Error("Collection not found");
      const s = await getSettings();
      const targetWinId = windowId ?? (await chrome.windows.getLastFocused().catch(() => null))?.id;
      if (targetWinId == null) return { added: 0, closed: 0 };
      const tabs = await chrome.tabs.query({ windowId: targetWinId });
      const existingNorms = new Set(
        col.items.map((it) => normalizeUrlForDedupe(it.url, { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules }))
      );
      const addedItems: CollectionRecord["items"] = [];
      const closeIds: number[] = [];
      const now = Date.now();
      for (const t of tabs) {
        if (t.id == null || t.pinned) continue;
        const u = t.pendingUrl || t.url || "";
        if (!isRestorable(u) || u.startsWith(chrome.runtime.getURL(""))) continue;
        const norm = normalizeUrlForDedupe(u, { stripTracking: s.dedupeStripTrackingParams, rules: s.dedupeUrlRules });
        if (!existingNorms.has(norm)) {
          existingNorms.add(norm);
          addedItems.push({
            id: uid(),
            url: u,
            title: t.title || u,
            favIconUrl: t.favIconUrl,
            addedAt: now,
          });
        }
        closeIds.push(t.id);
      }
      if (addedItems.length > 0) {
        await putCollection({ ...col, items: [...col.items, ...addedItems], updatedAt: now });
        void incrementLocalStats({ tabsSavedCount: addedItems.length });
      }
      if (closeTabs && closeIds.length > 0) {
        await chrome.tabs.remove(closeIds).catch(() => {});
      }
      return { added: addedItems.length, closed: closeTabs ? closeIds.length : 0 };
    },

    async pauseSuspender({ minutes }) {
      const pausedUntil = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
      await saveSettings({ suspenderPausedUntil: pausedUntil });
      return { pausedUntil };
    },

    async getSessionWhitelist() {
      return getSessionWhitelist();
    },

    async toggleSessionWhitelist({ domain }) {
      return toggleSessionWhitelistDomain(domain);
    },

    async discardTabsScope({ scope, windowId }) {
      return { count: await discardTabsByScope(scope, windowId) };
    },

    async getWindowMeta() {
      const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] }).catch(() => []);
      const res = (await chrome.storage.local.get("windowMetaByHash")) as {
        windowMetaByHash?: Record<string, { name?: string; color?: string; updatedAt: number }>;
      };
      const byHash = res.windowMetaByHash || {};
      const out: Record<string, { name?: string; color?: string }> = {};
      for (const w of wins) {
        if (w.id == null) continue;
        const urls = (w.tabs || []).map((t) => t.pendingUrl || t.url || "").filter(isRestorable);
        const hash = computeWindowHash(urls);
        if (byHash[hash]) out[String(w.id)] = { name: byHash[hash].name, color: byHash[hash].color };
      }
      return out;
    },

    async setWindowMeta({ windowId, name, color }) {
      const win = await chrome.windows.get(windowId, { populate: true }).catch(() => null);
      if (!win) return false;
      const urls = (win.tabs || []).map((t) => t.pendingUrl || t.url || "").filter(isRestorable);
      const hash = computeWindowHash(urls);
      const res = (await chrome.storage.local.get("windowMetaByHash")) as {
        windowMetaByHash?: Record<string, { name?: string; color?: string; updatedAt: number }>;
      };
      const byHash = { ...(res.windowMetaByHash || {}) };
      if (!name?.trim() && !color) {
        delete byHash[hash];
      } else {
        byHash[hash] = { name: name?.trim().slice(0, 60), color, updatedAt: Date.now() };
      }
      await chrome.storage.local.set({ windowMetaByHash: byHash });
      return true;
    },

    async getLocalStats() {
      const res = (await chrome.storage.local.get("localStats")) as { localStats?: import("../shared/types").LocalStats };
      return res.localStats || { tabsSavedCount: 0, tabsSuspendedCount: 0, dupesClosedCount: 0 };
    },
  };
}
