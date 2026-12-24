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
import { getStreamSnapshot, setStreamSnapshot } from './storage';

const hasPermissionsApi =
  typeof chrome !== 'undefined' && !!chrome.permissions;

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

/**
 * Fetch a DataStream's latest snapshot, cache it under `stream-snapshot:<id>`,
 * and append numeric primary & sub-metric values to IndexedDB history.
 * Shared by both the new-tab page and the MV3 background service worker.
 */
export async function refreshStream(
  stream: DataStream,
  connection?: ConnectionInstance,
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

  let snap: StreamSnapshot;
  try {
    const result = await streamDef.fetch({
      stream,
      connection,
      getSecret: () =>
        connection ? getConnectionSecret(connection.id) : Promise.resolve(undefined),
    });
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
      error: err instanceof Error ? err.message : String(err),
      errorCode: 'network',
    };
    await setStreamSnapshot(stream.id, snap);
    return snap;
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

/** Refresh a stream if it is active, pollable, and older than its poll cadence. */
export async function refreshStreamIfStale(
  stream: DataStream,
  connection?: ConnectionInstance,
  slackMs = 0,
): Promise<StreamSnapshot | null> {
  if (stream.paused || stream.pollMinutes <= 0) {
    return (await getStreamSnapshot(stream.id)) ?? null;
  }
  const streamDef = getStreamDefinition(stream.connectorId, stream.streamType);
  if (!streamDef?.fetch) return null;

  const pollMs = Math.max(1, stream.pollMinutes) * 60 * 1000;
  const prev = await getStreamSnapshot(stream.id);
  if (prev && Date.now() - prev.fetchedAt < pollMs - slackMs) return prev;
  return refreshStream(stream, connection);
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
