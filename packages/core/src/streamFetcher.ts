import {
  seriesKeyFor,
  type ConnectionInstance,
  type DataStream,
  type Direction,
  type StreamSnapshot,
} from '@panodash/widget-sdk';
import { getConnector, getStreamDefinition } from '@panodash/widget-sdk/registry';
import { getConnectionSecret } from './connections';
import { addSample, recordSample } from './history';
import {
  createScopedFetch,
  createTimeoutError,
  DEFAULT_FETCH_TIMEOUT_MS,
  isTimeoutError,
  STREAM_REFRESH_TIMEOUT_MS,
} from './http';
import { getStreamSnapshot, setStreamSnapshot } from './storage';

const hasPermissionsApi =
  typeof chrome !== 'undefined' && !!chrome.permissions;

/** Deduplicates concurrent refreshes for the same stream within one JS context. */
const inFlight = new Map<string, Promise<StreamSnapshot | null>>();

export interface RefreshStreamOptions {
  /** Maximum total duration for a stream refresh before aborting with a timeout error. */
  timeoutMs?: number;
}

function dedupeInFlight(
  streamId: string,
  work: () => Promise<StreamSnapshot | null>,
): Promise<StreamSnapshot | null> {
  const existing = inFlight.get(streamId);
  if (existing) return existing;
  const promise = work().finally(() => {
    if (inFlight.get(streamId) === promise) inFlight.delete(streamId);
  });
  inFlight.set(streamId, promise);
  return promise;
}

/**
 * Serialize refreshes for the same stream across open new-tab pages and the MV3
 * background service worker via Web Locks when available.
 */
async function withStreamLock<T>(streamId: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(`panodash:stream:${streamId}`, { mode: 'exclusive' }, fn);
  }
  return fn();
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Collect all unique Chrome host permission origin patterns needed by a connection + stream. */
export function connectionPermissionOrigins(connection: ConnectionInstance): string[] {
  const connector = getConnector(connection.connectorId);
  return [...new Set(connector?.permissionOrigins?.(connection.config) ?? [])];
}

export function streamPermissionOrigins(
  stream: DataStream,
  connection?: ConnectionInstance,
): string[] {
  const connector = getConnector(stream.connectorId);
  const streamDef = getStreamDefinition(stream.connectorId, stream.streamType);
  const origins = [
    ...(connection ? connectionPermissionOrigins(connection) : connector?.permissionOrigins?.({}) ?? []),
    ...(streamDef?.permissionOrigins?.(stream.config, connection) ?? []),
  ];
  return [...new Set(origins)];
}

export async function hasOriginsPermission(origins: string[]): Promise<boolean> {
  if (origins.length === 0 || !hasPermissionsApi) return true;
  return chrome.permissions.contains({ origins });
}

/** Must be called inside a user gesture (e.g. a Save or Grant click handler). */
export async function requestOriginsPermission(origins: string[]): Promise<boolean> {
  if (origins.length === 0 || !hasPermissionsApi) return true;
  try {
    return await chrome.permissions.request({ origins });
  } catch {
    return false;
  }
}

export async function hasStreamPermission(
  stream: DataStream,
  connection?: ConnectionInstance,
): Promise<boolean> {
  return hasOriginsPermission(streamPermissionOrigins(stream, connection));
}

export async function requestStreamPermission(
  stream: DataStream,
  connection?: ConnectionInstance,
): Promise<boolean> {
  return requestOriginsPermission(streamPermissionOrigins(stream, connection));
}

async function executeRefreshStream(
  stream: DataStream,
  connection?: ConnectionInstance,
  options?: RefreshStreamOptions,
): Promise<StreamSnapshot | null> {
  const streamDef = getStreamDefinition(stream.connectorId, stream.streamType);
  if (!streamDef?.fetch) return null;

  const prev = await getStreamSnapshot(stream.id);

  if (!(await hasStreamPermission(stream, connection))) {
    const snap: StreamSnapshot = {
      ...prev,
      streamId: stream.id,
      fetchedAt: Date.now(),
      error: 'Panodash needs permission to reach this site',
      errorCode: 'permission',
    };
    await setStreamSnapshot(stream.id, snap);
    return snap;
  }

  const timeoutMs = options?.timeoutMs ?? STREAM_REFRESH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(createTimeoutError());
  }, timeoutMs);

  let snap: StreamSnapshot;
  try {
    const scopedFetch = createScopedFetch(
      controller.signal,
      Math.min(DEFAULT_FETCH_TIMEOUT_MS, timeoutMs),
    );
    const result = await raceWithAbort(
      streamDef.fetch({
        stream,
        connection,
        getSecret: () =>
          connection ? getConnectionSecret(connection.id) : Promise.resolve(undefined),
        signal: controller.signal,
        fetch: scopedFetch,
      }),
      controller.signal,
    );
    if (result.error) {
      snap = {
        ...prev,
        ...result,
        streamId: stream.id,
      };
    } else {
      snap = {
        ...result,
        streamId: stream.id,
      };
    }
  } catch (err) {
    snap = {
      ...prev,
      streamId: stream.id,
      fetchedAt: Date.now(),
      error: isTimeoutError(err)
        ? 'Request timed out — upstream took too long to respond'
        : err instanceof Error
          ? err.message
          : String(err),
      errorCode: 'network',
    };
    await setStreamSnapshot(stream.id, snap);
    return snap;
  } finally {
    clearTimeout(timer);
  }

  await setStreamSnapshot(stream.id, snap);

  if (!snap.error) {
    if (snap.metric && Number.isFinite(snap.metric.value)) {
      await recordSample(stream.id, snap.metric.value, snap.fetchedAt);
    }
    if (snap.metrics) {
      for (const [subKey, reading] of Object.entries(snap.metrics)) {
        if (reading && Number.isFinite(reading.value)) {
          await recordSample(seriesKeyFor(stream.id, subKey), reading.value, snap.fetchedAt);
        }
      }
    }
  }

  return snap;
}

/**
 * Fetch a DataStream's latest snapshot, cache it under `stream-snapshot:<id>`,
 * and append numeric primary & sub-metric values to IndexedDB history.
 * Shared by both the new-tab page and the MV3 background service worker.
 */
export async function refreshStream(
  stream: DataStream,
  connection?: ConnectionInstance,
  options?: RefreshStreamOptions,
): Promise<StreamSnapshot | null> {
  const streamDef = getStreamDefinition(stream.connectorId, stream.streamType);
  if (!streamDef?.fetch) return null;

  return dedupeInFlight(stream.id, () =>
    withStreamLock(stream.id, () => executeRefreshStream(stream, connection, options)),
  );
}

/** Refresh a stream if it is active, pollable, and older than its poll cadence. */
export async function refreshStreamIfStale(
  stream: DataStream,
  connection?: ConnectionInstance,
  slackMs = 0,
  options?: RefreshStreamOptions,
): Promise<StreamSnapshot | null> {
  if (stream.paused || stream.pollMinutes <= 0) {
    return (await getStreamSnapshot(stream.id)) ?? null;
  }
  const streamDef = getStreamDefinition(stream.connectorId, stream.streamType);
  if (!streamDef?.fetch) return null;

  const pollMs = Math.max(1, stream.pollMinutes) * 60 * 1000;
  const prev = await getStreamSnapshot(stream.id);
  if (prev && Date.now() - prev.fetchedAt < pollMs - slackMs) return prev;

  return dedupeInFlight(stream.id, () =>
    withStreamLock(stream.id, async () => {
      // Re-check after acquiring the cross-tab/service-worker lock in case
      // another context already refreshed this stream while we waited.
      const latest = await getStreamSnapshot(stream.id);
      if (latest && Date.now() - latest.fetchedAt < pollMs - slackMs) return latest;
      return executeRefreshStream(stream, connection, options);
    }),
  );
}

/** Record a manual numeric reading straight to a local stream's history and snapshot. */
export async function recordManualStreamValue(
  stream: DataStream,
  value: number,
  t = Date.now(),
): Promise<StreamSnapshot> {
  await addSample(stream.id, value, t);
  const unit = typeof stream.config.unit === 'string' && stream.config.unit.trim() ? stream.config.unit.trim() : undefined;
  const rawDecimals = stream.config.decimals;
  const decimals =
    rawDecimals !== '' && rawDecimals !== undefined && Number.isFinite(Number(rawDecimals))
      ? Math.max(0, Math.min(4, Math.round(Number(rawDecimals))))
      : undefined;
  const direction =
    stream.config.direction === 'up-good' || stream.config.direction === 'down-good'
      ? (stream.config.direction as Direction)
      : 'neutral';
  const snap: StreamSnapshot = {
    streamId: stream.id,
    fetchedAt: t,
    metric: { value, unit, decimals, direction },
  };
  await setStreamSnapshot(stream.id, snap);
  return snap;
}
