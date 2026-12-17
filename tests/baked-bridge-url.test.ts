import { describe, expect, it } from 'vitest';
import { bakedBridgeUrl, DEFAULT_SETTINGS, resolveBridgeUrl } from '@panodash/core/storage';

describe('store-build bridge URL', () => {
  it('ignores an empty build-time value', () => {
    expect(bakedBridgeUrl(undefined)).toBeUndefined();
    expect(bakedBridgeUrl('')).toBeUndefined();
    expect(bakedBridgeUrl('  ')).toBeUndefined();
    expect(DEFAULT_SETTINGS.bridgeUrl).toBeUndefined();
  });

  it('keeps a non-empty build-time value', () => {
    expect(bakedBridgeUrl(' https://panodash-bridge-dev.onrender.com ')).toBe(
      'https://panodash-bridge-dev.onrender.com',
    );
  });

  it('uses the fallback only when nothing has been saved', () => {
    const fallback = 'https://panodash-bridge-dev.onrender.com';
    expect(resolveBridgeUrl(undefined, fallback)).toBe(fallback);
    expect(resolveBridgeUrl({ version: 1 }, fallback)).toBeUndefined();
    expect(resolveBridgeUrl({ bridgeUrl: fallback }, fallback)).toBe(fallback);
    expect(resolveBridgeUrl({ bridgeUrl: '' }, fallback)).toBeUndefined();
  });
});
