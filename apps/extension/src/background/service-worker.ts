/**
 * Background service worker: keeps every active DataStream's local time series
 * alive even when no new tab is open. Polls streams independently of widgets
 * (never double-polling when multiple widgets reference the same stream).
 */
import { registerBuiltins } from '@panodash/connectors';
import { findConnection, getSettings } from '@panodash/core/storage';
import { refreshStreamIfStale } from '@panodash/core/streamFetcher';
import { pruneSamples } from '@panodash/core/history';

registerBuiltins();

const POLL_ALARM = 'panodash-poll';
const PRUNE_ALARM = 'panodash-prune';
const TICK_MINUTES = 5;

function ensureAlarms(): void {
  void chrome.alarms.clearAll().then(() => {
    chrome.alarms.create(POLL_ALARM, { periodInMinutes: TICK_MINUTES });
    chrome.alarms.create(PRUNE_ALARM, { periodInMinutes: 24 * 60 });
  });
}

chrome.runtime.onInstalled.addListener(ensureAlarms);
chrome.runtime.onStartup.addListener(ensureAlarms);

async function pollDueStreams(): Promise<void> {
  const settings = await getSettings();
  await Promise.allSettled(
    settings.streams.map(async (stream) => {
      if (stream.paused || stream.pollMinutes <= 0) return;
      const connection = findConnection(settings, stream.connectionId);
      // 30s slack so a poll due "in a moment" doesn't slip a whole 5-minute tick.
      await refreshStreamIfStale(stream, connection, 30_000);
    }),
  );
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) void pollDueStreams();
  else if (alarm.name === PRUNE_ALARM) void pruneSamples();
});
