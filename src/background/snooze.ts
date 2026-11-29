import { isRestorable, uid } from "../shared/core.ts";
import type { SnoozedTabRecord, TabGroupColor } from "../shared/types.ts";

const SNOOZE_KEY = "snoozedTabs";
export const SNOOZE_ALARM_PREFIX = "snooze:";

export async function listSnoozedTabs(): Promise<SnoozedTabRecord[]> {
  const data = await chrome.storage.local.get(SNOOZE_KEY);
  const list = Array.isArray(data[SNOOZE_KEY]) ? (data[SNOOZE_KEY] as SnoozedTabRecord[]) : [];
  return list.sort((a, b) => a.wakeAt - b.wakeAt);
}

async function saveSnoozedTabs(list: SnoozedTabRecord[]): Promise<void> {
  await chrome.storage.local.set({ [SNOOZE_KEY]: list });
}

export async function snoozeTab(params: {
  tabId: number;
  wakeAt: number;
  label?: string;
  groupTitle?: string;
  groupColor?: TabGroupColor;
}): Promise<SnoozedTabRecord> {
  const tab = await chrome.tabs.get(params.tabId);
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
}

export async function wakeSnoozedTab(id: string): Promise<boolean> {
  const list = await listSnoozedTabs();
  const target = list.find((item) => item.id === id);
  if (!target) return false;

  await chrome.alarms.clear(`${SNOOZE_ALARM_PREFIX}${id}`).catch(() => {});
  const remaining = list.filter((item) => item.id !== id);
  await saveSnoozedTabs(remaining);

  const created = await chrome.tabs.create({ url: target.url, active: false }).catch(() => null);
  if (created?.id != null && target.groupTitle) {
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
  return Boolean(created);
}

export async function cancelSnoozedTab(id: string): Promise<boolean> {
  await chrome.alarms.clear(`${SNOOZE_ALARM_PREFIX}${id}`).catch(() => {});
  const list = await listSnoozedTabs();
  const next = list.filter((item) => item.id !== id);
  await saveSnoozedTabs(next);
  return next.length !== list.length;
}

export async function wakeDueSnoozedTabs(): Promise<number> {
  const now = Date.now();
  const list = await listSnoozedTabs();
  let woke = 0;
  for (const item of list) {
    if (item.wakeAt <= now) {
      if (await wakeSnoozedTab(item.id)) woke++;
    }
  }
  return woke;
}
