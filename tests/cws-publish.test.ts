import { describe, expect, it, vi } from 'vitest';
import {
  extractChannelVersions,
  formatCwsError,
  publishToChromeWebStore,
  validateItemConfig,
} from '../scripts/cws-lib.mjs';

const PUBLISHER_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const ITEM_ID = 'abcdefghijklmnopabcdefghijklmnop';
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('validateItemConfig & helpers', () => {
  it('accepts valid publisher UUID, 32-char a-p item ID, and manifest version', () => {
    expect(() =>
      validateItemConfig({ publisherId: PUBLISHER_ID, itemId: ITEM_ID, version: '1.0.0' }),
    ).not.toThrow();
    expect(() =>
      validateItemConfig({ publisherId: '', itemId: ITEM_ID, version: '1.0.0' }),
    ).toThrow(/CWS_PUBLISHER_ID/);
    expect(() =>
      validateItemConfig({ publisherId: PUBLISHER_ID, itemId: 'not-valid', version: '1.0.0' }),
    ).toThrow(/CWS_EXTENSION_ID/);
    expect(() =>
      validateItemConfig({ publisherId: PUBLISHER_ID, itemId: ITEM_ID, version: 'v1.0.0' }),
    ).toThrow(/manifest version/);
  });

  it('extracts distribution channel versions and formats AIP-193 errors cleanly', () => {
    expect(
      extractChannelVersions({
        state: 'PUBLISHED',
        distributionChannels: [{ deployPercentage: 100, crxVersion: '1.0.0' }],
      }),
    ).toEqual(['1.0.0']);
    expect(extractChannelVersions(undefined)).toEqual([]);

    const formatted = formatCwsError(
      403,
      JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'Publisher does not own item',
          details: [{ reason: 'PUBLISHER_CONDITION_NOT_MET' }],
        },
      }),
    );
    expect(formatted).toContain('HTTP 403');
    expect(formatted).toContain('PERMISSION_DENIED');
    expect(formatted).toContain('PUBLISHER_CONDITION_NOT_MET');
    expect(formatted).toContain('service account');
  });
});

describe('publishToChromeWebStore', () => {
  it('uploads and publishes via Chrome Web Store API v2 when a newer version is built', async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
      if (url.endsWith(':fetchStatus')) {
        return jsonResponse({
          publishedItemRevisionStatus: {
            state: 'PUBLISHED',
            distributionChannels: [{ deployPercentage: 100, crxVersion: '0.9.0' }],
          },
        });
      }
      if (url.endsWith(':upload')) {
        return jsonResponse({ uploadState: 'SUCCEEDED', crxVersion: '1.0.0' });
      }
      if (url.endsWith(':publish')) {
        return jsonResponse({ state: 'PENDING_REVIEW' });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const result = await publishToChromeWebStore({
      publisherId: PUBLISHER_ID,
      itemId: ITEM_ID,
      accessToken: 'tok_test',
      zipBytes: ZIP_BYTES,
      version: '1.0.0',
      fetchImpl,
      log: () => {},
    });

    expect(result.outcome).toBe('submitted');
    expect(result.state).toBe('PENDING_REVIEW');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET https://chromewebstore.googleapis.com/v2/publishers/${PUBLISHER_ID}/items/${ITEM_ID}:fetchStatus`,
      `POST https://chromewebstore.googleapis.com/upload/v2/publishers/${PUBLISHER_ID}/items/${ITEM_ID}:upload`,
      `POST https://chromewebstore.googleapis.com/v2/publishers/${PUBLISHER_ID}/items/${ITEM_ID}:publish`,
    ]);
    expect(JSON.parse(String(calls[2].body))).toEqual({ publishType: 'DEFAULT_PUBLISH' });
  });

  it('polls :fetchStatus when :upload returns IN_PROGRESS before submitting', async () => {
    let statusCalls = 0;
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(':fetchStatus')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return jsonResponse({
            publishedItemRevisionStatus: {
              state: 'PUBLISHED',
              distributionChannels: [{ crxVersion: '0.9.0' }],
            },
          });
        }
        return jsonResponse({
          lastAsyncUploadState: statusCalls === 2 ? 'IN_PROGRESS' : 'SUCCEEDED',
        });
      }
      if (url.endsWith(':upload')) {
        return jsonResponse({ uploadState: 'IN_PROGRESS' });
      }
      if (url.endsWith(':publish')) {
        return jsonResponse({ state: 'PENDING_REVIEW' });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const result = await publishToChromeWebStore({
      publisherId: PUBLISHER_ID,
      itemId: ITEM_ID,
      accessToken: 'tok_test',
      zipBytes: ZIP_BYTES,
      version: '1.0.0',
      pollIntervalMs: 1,
      fetchImpl,
      sleep,
      log: () => {},
    });

    expect(result.outcome).toBe('submitted');
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('skips cleanly when the target version is already published or already submitted', async () => {
    const fetchPublished = vi.fn(async () =>
      jsonResponse({
        publishedItemRevisionStatus: {
          state: 'PUBLISHED',
          distributionChannels: [{ crxVersion: '1.0.0' }],
        },
      }),
    ) as unknown as typeof fetch;

    const alreadyPub = await publishToChromeWebStore({
      publisherId: PUBLISHER_ID,
      itemId: ITEM_ID,
      accessToken: 'tok_test',
      zipBytes: ZIP_BYTES,
      version: '1.0.0',
      fetchImpl: fetchPublished,
      log: () => {},
    });
    expect(alreadyPub.outcome).toBe('skipped');
    expect(alreadyPub.reason).toBe('already-published');
    expect(fetchPublished).toHaveBeenCalledTimes(1);

    const fetchSubmitted = vi.fn(async () =>
      jsonResponse({
        submittedItemRevisionStatus: {
          state: 'PENDING_REVIEW',
          distributionChannels: [{ crxVersion: '1.0.0' }],
        },
      }),
    ) as unknown as typeof fetch;

    const alreadySub = await publishToChromeWebStore({
      publisherId: PUBLISHER_ID,
      itemId: ITEM_ID,
      accessToken: 'tok_test',
      zipBytes: ZIP_BYTES,
      version: '1.0.0',
      fetchImpl: fetchSubmitted,
      log: () => {},
    });
    expect(alreadySub.outcome).toBe('skipped');
    expect(alreadySub.reason).toBe('already-submitted');
  });

  it('supports dry-run and draft-only uploads, and refuses conflicting pending submissions', async () => {
    const fetchDry = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;
    const dry = await publishToChromeWebStore({
      publisherId: PUBLISHER_ID,
      itemId: ITEM_ID,
      accessToken: 'tok_test',
      zipBytes: ZIP_BYTES,
      version: '1.0.0',
      dryRun: true,
      fetchImpl: fetchDry,
      log: () => {},
    });
    expect(dry.outcome).toBe('dry-run');
    expect(fetchDry).toHaveBeenCalledTimes(1);

    const fetchDraft = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(':fetchStatus')) return jsonResponse({});
      if (url.endsWith(':upload')) return jsonResponse({ uploadState: 'SUCCEEDED' });
      throw new Error(`Should not call ${url}`);
    }) as unknown as typeof fetch;

    const draft = await publishToChromeWebStore({
      publisherId: PUBLISHER_ID,
      itemId: ITEM_ID,
      accessToken: 'tok_test',
      zipBytes: ZIP_BYTES,
      version: '1.0.0',
      publish: false,
      fetchImpl: fetchDraft,
      log: () => {},
    });
    expect(draft.outcome).toBe('uploaded');

    const fetchConflict = vi.fn(async () =>
      jsonResponse({
        submittedItemRevisionStatus: {
          state: 'PENDING_REVIEW',
          distributionChannels: [{ crxVersion: '0.9.9' }],
        },
      }),
    ) as unknown as typeof fetch;

    await expect(
      publishToChromeWebStore({
        publisherId: PUBLISHER_ID,
        itemId: ITEM_ID,
        accessToken: 'tok_test',
        zipBytes: ZIP_BYTES,
        version: '1.0.0',
        fetchImpl: fetchConflict,
        log: () => {},
      }),
    ).rejects.toThrow(/PENDING_REVIEW/);
  });
});
