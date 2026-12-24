import { describe, expect, it } from 'vitest';
import { extractGmailLabelCount, extractGmailThreadCount } from '@panodash/connectors/gmail';

describe('Gmail response parsing', () => {
  it('extracts unread inbox, all unread, and starred counts from label metadata', () => {
    expect(extractGmailLabelCount({ threadsUnread: 7, messagesUnread: 12 }, 'unreadInbox')).toBe(7);
    expect(extractGmailLabelCount({ threadsTotal: 42 }, 'unreadAll')).toBe(42);
    expect(extractGmailLabelCount({ threadsTotal: 9 }, 'starred')).toBe(9);
    expect(extractGmailLabelCount({}, 'unreadInbox')).toBe(0);
  });

  it('counts matching threads and flags truncated results when nextPageToken is present', () => {
    expect(extractGmailThreadCount({ threads: [{ id: '1' }, { id: '2' }] })).toEqual({ value: 2 });
    expect(extractGmailThreadCount({ threads: [] })).toEqual({ value: 0 });
    expect(
      extractGmailThreadCount({
        threads: Array.from({ length: 100 }, (_, i) => ({ id: String(i) })),
        nextPageToken: 'next',
      }),
    ).toEqual({ value: 100, display: '100+' });
  });
});
