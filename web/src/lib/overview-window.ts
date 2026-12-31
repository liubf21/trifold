import {
  DEFAULT_RECENT_DONE_HOURS,
  parseRecentDoneHours,
  type RecentDoneWindowHours,
} from '../../../shared/global-inbox.ts';
import { tr, type Message } from './i18n.ts';

const STORAGE_WINDOW_KEY = 'trifold-overview-recent-hours';
const WINDOW_EVENT = 'trifold-overview-window';

function readSavedRecentDoneHours(): RecentDoneWindowHours {
  if (typeof localStorage === 'undefined') return DEFAULT_RECENT_DONE_HOURS;
  try {
    return parseRecentDoneHours(localStorage.getItem(STORAGE_WINDOW_KEY));
  } catch {
    return DEFAULT_RECENT_DONE_HOURS;
  }
}

let recentHoursPreference: RecentDoneWindowHours = readSavedRecentDoneHours();

export function recentDoneWindowHours(): RecentDoneWindowHours {
  return recentHoursPreference;
}

export function setRecentDoneWindowHours(hours: number): RecentDoneWindowHours {
  const next = parseRecentDoneHours(hours);
  recentHoursPreference = next;
  if (typeof localStorage !== 'undefined') {
    try {
      if (next === DEFAULT_RECENT_DONE_HOURS) localStorage.removeItem(STORAGE_WINDOW_KEY);
      else localStorage.setItem(STORAGE_WINDOW_KEY, String(next));
    } catch {
      // In-memory preference still applies for the lifetime of the page.
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(WINDOW_EVENT));
  }
  return next;
}

export function subscribeRecentDoneWindow(refresh: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key !== null && e.key !== STORAGE_WINDOW_KEY) return;
    recentHoursPreference = readSavedRecentDoneHours();
    refresh();
  };
  window.addEventListener(WINDOW_EVENT, refresh);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(WINDOW_EVENT, refresh);
    window.removeEventListener('storage', onStorage);
  };
}

const RECENT_WINDOW_LABELS: Record<RecentDoneWindowHours, Message> = {
  1: '1 小时',
  2: '2 小时',
  6: '6 小时',
  24: '24 小时',
  72: '3 天',
  168: '7 天',
};

export function recentWindowLabel(hours: RecentDoneWindowHours): string {
  return tr(RECENT_WINDOW_LABELS[hours]);
}
