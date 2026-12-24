import type {
  ConnectionInstance,
  DashboardSettings,
  DataStream,
  StreamSnapshot,
  WidgetInstance,
} from '@panodash/widget-sdk';
import { DEFAULT_BRAND_COLORS } from './theme';

/**
 * Key-value storage over chrome.storage.local, with a localStorage fallback
 * so `npm run dev` works in a plain browser tab.
 */

const hasChrome =
  typeof chrome !== 'undefined' && !!chrome.storage && !!chrome.storage.local;

type Listener = (key: string, value: unknown) => void;
const listeners = new Set<Listener>();

if (hasChrome) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, change] of Object.entries(changes)) {
      for (const fn of listeners) fn(key, change.newValue);
    }
  });
}

export async function storageGet<T>(key: string): Promise<T | undefined> {
  if (hasChrome) {
    const result = await chrome.storage.local.get(key);
    return result[key] as T | undefined;
  }
  const raw = localStorage.getItem(key);
  return raw === null ? undefined : (JSON.parse(raw) as T);
}

export async function storageSet(key: string, value: unknown): Promise<void> {
  if (hasChrome) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  localStorage.setItem(key, JSON.stringify(value));
  for (const fn of listeners) fn(key, value);
}

export async function storageRemove(key: string): Promise<void> {
  if (hasChrome) {
    await chrome.storage.local.remove(key);
    return;
  }
  localStorage.removeItem(key);
  for (const fn of listeners) fn(key, undefined);
}

/** Every stored key, optionally narrowed to one prefix. */
export async function storageKeys(prefix = ''): Promise<string[]> {
  const keys = hasChrome
    ? Object.keys(await chrome.storage.local.get(null))
    : Object.keys(localStorage);
  return keys.filter((key) => key.startsWith(prefix));
}

export function storageSubscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- Typed accessors ----

const SETTINGS_KEY = 'settings';

/** A store build sets `VITE_PANODASH_DEFAULT_BRIDGE_URL`. An empty or
 * missing value leaves the extension with no bridge, which is the
 * self-hosted and GitHub-release build. */
export function bakedBridgeUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

/** A saved dashboard does not inherit a store build's preselected bridge.
 * Missing settings use `fallback`. A saved object with no `bridgeUrl`
 * means the person removed it, or the profile predates the field. */
export function resolveBridgeUrl(
  stored: object | undefined,
  fallback: string | undefined,
): string | undefined {
  if (!stored) return fallback;
  if (!Object.prototype.hasOwnProperty.call(stored, 'bridgeUrl')) return undefined;
  const value = (stored as { bridgeUrl?: unknown }).bridgeUrl;
  return typeof value === 'string' ? bakedBridgeUrl(value) : undefined;
}

const defaultBridgeUrl = bakedBridgeUrl(
  (import.meta.env as { VITE_PANODASH_DEFAULT_BRIDGE_URL?: string }).VITE_PANODASH_DEFAULT_BRIDGE_URL,
);

export const SEED_WEATHER_STREAM_ID = 'str-seed-weather';

export const DEFAULT_SETTINGS: DashboardSettings = {
  version: 2,
  theme: 'system',
  colors: DEFAULT_BRAND_COLORS,
  connections: [],
  streams: [
    {
      // Weather works keylessly (Open-Meteo origins ship in the manifest),
      // so first run only asks for a city — typed straight into the tile.
      id: SEED_WEATHER_STREAM_ID,
      connectorId: 'open-meteo',
      streamType: 'weather',
      name: 'Weather',
      config: { location: '', unit: 'celsius' },
      pollMinutes: 30,
      createdAt: 0,
    },
  ],
  widgets: [
    {
      id: 'w-seed-clock',
      widgetType: 'clock',
      size: { w: 2, h: 1 },
      options: { name: '', hour12: 'auto' },
      bindings: {},
    },
    {
      id: 'w-seed-weather',
      widgetType: 'weather',
      size: { w: 1, h: 1 },
      options: {},
      bindings: { streamIds: [SEED_WEATHER_STREAM_ID] },
    },
  ],
  ...(defaultBridgeUrl ? { bridgeUrl: defaultBridgeUrl } : {}),
};

export function normalizeSettings(stored?: Partial<DashboardSettings>): DashboardSettings {
  if (!stored) return DEFAULT_SETTINGS;
  const storedColors = stored.colors as Partial<typeof DEFAULT_BRAND_COLORS> | undefined;
  const colors = storedColors && 'ink950' in storedColors
    ? { ...DEFAULT_BRAND_COLORS, ...storedColors }
    : DEFAULT_BRAND_COLORS;
  const isV2 = stored.version === 2;
  return {
    version: 2,
    theme: stored.theme ?? DEFAULT_SETTINGS.theme,
    colors,
    bridgeUrl: resolveBridgeUrl(stored, undefined),
    connections: isV2 && Array.isArray(stored.connections) ? stored.connections : DEFAULT_SETTINGS.connections,
    streams: isV2 && Array.isArray(stored.streams) ? stored.streams : DEFAULT_SETTINGS.streams,
    widgets: isV2 && Array.isArray(stored.widgets) ? stored.widgets : DEFAULT_SETTINGS.widgets,
  };
}

export async function getSettings(): Promise<DashboardSettings> {
  const stored = await storageGet<Partial<DashboardSettings>>(SETTINGS_KEY);
  return normalizeSettings(stored);
}

export async function saveSettings(settings: DashboardSettings): Promise<void> {
  await storageSet(SETTINGS_KEY, settings);
}

export function onSettingsChange(fn: (s: DashboardSettings) => void): () => void {
  return storageSubscribe((key, value) => {
    if (key === SETTINGS_KEY && value) {
      fn(normalizeSettings(value as Partial<DashboardSettings>));
    }
  });
}

// ---- Stream Snapshot Cache ----

export function streamSnapshotKey(streamId: string): string {
  return `stream-snapshot:${streamId}`;
}

export async function getStreamSnapshot(streamId: string): Promise<StreamSnapshot | undefined> {
  return storageGet<StreamSnapshot>(streamSnapshotKey(streamId));
}

export async function setStreamSnapshot(streamId: string, snap: StreamSnapshot): Promise<void> {
  await storageSet(streamSnapshotKey(streamId), snap);
}

export async function removeStreamSnapshot(streamId: string): Promise<void> {
  await storageRemove(streamSnapshotKey(streamId));
}

export function onStreamSnapshotChange(
  streamId: string,
  fn: (snap: StreamSnapshot | undefined) => void,
): () => void {
  const targetKey = streamSnapshotKey(streamId);
  return storageSubscribe((key, value) => {
    if (key === targetKey) {
      fn(value as StreamSnapshot | undefined);
    }
  });
}

// ---- IDs & Lookups ----

function randomToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function newConnectionId(): string {
  return `conn-${randomToken()}`;
}

export function newStreamId(): string {
  return `str-${randomToken()}`;
}

export function newWidgetId(): string {
  return `w-${randomToken()}`;
}

export function findConnection(
  settings: DashboardSettings,
  id: string | undefined,
): ConnectionInstance | undefined {
  if (!id) return undefined;
  return settings.connections.find((c) => c.id === id);
}

export function findStream(
  settings: DashboardSettings,
  id: string | undefined,
): DataStream | undefined {
  if (!id) return undefined;
  return settings.streams.find((s) => s.id === id);
}

export function findWidget(
  settings: DashboardSettings,
  id: string,
): WidgetInstance | undefined {
  return settings.widgets.find((w) => w.id === id);
}

/** Every unique streamId referenced by a widget across series and streamIds bindings. */
export function widgetReferencedStreamIds(widget: WidgetInstance): string[] {
  const ids = new Set<string>();
  for (const s of widget.bindings.series ?? []) {
    if (s.streamId) ids.add(s.streamId);
  }
  for (const id of widget.bindings.streamIds ?? []) {
    if (id) ids.add(id);
  }
  return [...ids];
}
