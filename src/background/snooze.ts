import { isRestorable, uid } from "../shared/core.ts";
import { getSettings } from "../shared/db.ts";
import type { SnoozedTabRecord, TabGroupColor } from "../shared/types.ts";

const SNOOZE_KEY = "snoozedTabs";
export const SNOOZE_ALARM_PREFIX = "snooze:";

let snoozeLock: Promise<unknown> = Promise.resolve();
function withSnoozeLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = snoozeLock.then(fn, fn);
  snoozeLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export async function listSnoozedTabs(): Promise<SnoozedTabRecord[]> {
  const data = await chrome.storage.local.get(SNOOZE_KEY);
  const list = Array.isArray(data[SNOOZE_KEY]) ? (data[SNOOZE_KEY] as SnoozedTabRecord[]) : [];
  return list.sort((a, b) => a.wakeAt - b.wakeAt);
}

async function saveSnoozedTabs(list: SnoozedTabRecord[]): Promise<void> {
  await chrome.storage.local.set({ [SNOOZE_KEY]: list });
}

export function snoozeTab(params: {
  tabId: number;
  wakeAt: number;
  label?: string;
  groupTitle?: string;
  groupColor?: TabGroupColor;
}): Promise<SnoozedTabRecord> {
  return withSnoozeLock(async () => {
    const [tab, settings] = await Promise.all([chrome.tabs.get(params.tabId), getSettings()]);
    if (tab.incognito && settings.incognitoPolicy !== "include") {
      throw new Error("Incognito tabs cannot be snoozed under your current incognito policy.");
    }
    const url = tab.pendingUrl || tab.url || "";
    if (!isRestorable(url)) {
      throw new Error("Only web tabs can be snoozed.");
    }
    const record: SnoozedTabRecord = {
      id: uid(),
      url,
      title: tab.title || url,
      favIconUrl: tab.favIconUrl,
      wakeAt: params.wakeAt,
      snoozedAt: Date.now(),
      label: params.label,
      groupTitle: params.groupTitle,
      groupColor: params.groupColor,
    };
    const list = await listSnoozedTabs();
    list.push(record);
    await saveSnoozedTabs(list);

    // Schedule chrome.alarms (minimum 1 minute delay in Chrome)
    await chrome.alarms.create(`${SNOOZE_ALARM_PREFIX}${record.id}`, {
      when: Math.max(params.wakeAt, Date.now() + 60_000),
    });

    if (tab.id != null) {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
    return record;
  });
}

export function wakeSnoozedTab(id: string): Promise<boolean> {
  return withSnoozeLock(async () => {
    const list = await listSnoozedTabs();
    const target = list.find((item) => item.id === id);
    if (!target) return false;

    const created = await chrome.tabs.create({ url: target.url, active: false }).catch(() => null);
    if (!created) return false;

    await chrome.alarms.clear(`${SNOOZE_ALARM_PREFIX}${id}`).catch(() => {});
    const remaining = list.filter((item) => item.id !== id);
    await saveSnoozedTabs(remaining);

    if (created.id != null && target.groupTitle) {
      try {
        const gid = await chrome.tabs.group({ tabIds: [created.id] });
        await chrome.tabGroups.update(gid, {
          title: target.groupTitle,
          color: target.groupColor || "grey",
        });
      } catch {
        // ignore if tabGroups unsupported
      }
    }
    return true;
  });
}

export function cancelSnoozedTab(id: string): Promise<boolean> {
  return withSnoozeLock(async () => {
    await chrome.alarms.clear(`${SNOOZE_ALARM_PREFIX}${id}`).catch(() => {});
    const list = await listSnoozedTabs();
    const next = list.filter((item) => item.id !== id);
    await saveSnoozedTabs(next);
    return next.length !== list.length;
  });
}

export async function wakeDueSnoozedTabs(): Promise<number> {
  const now = Date.now();
  const list = await listSnoozedTabs();
  let woke = 0;
  for (const item of list) {
    if (item.wakeAt <= now) {
      if (await wakeSnoozedTab(item.id)) woke++;
    } else {
      const alarmName = `${SNOOZE_ALARM_PREFIX}${item.id}`;
      const existing = await chrome.alarms.get(alarmName).catch(() => null);
      if (!existing) {
        await chrome.alarms.create(alarmName, {
          when: Math.max(item.wakeAt, now + 60_000),
        });
      }
    }
  }
  return woke;
}
