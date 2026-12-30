import type { ConnectorDefinition, StreamFetchResult } from '@panodash/widget-sdk';
import { fetchWithTimeout } from '@panodash/core/http';
import { parseFeed } from '@panodash/core/rss';
import { timeAgo } from '@panodash/core/format';

export const rssConnector: ConnectorDefinition = {
  id: 'rss',
  name: 'RSS / Atom',
  category: 'general',
  description: 'Headlines from any RSS 2.0 or Atom feed — blogs, releases, Hacker News, status pages.',
  icon: '📰',
  auth: { kind: 'none' },
  configFields: [],
  defaultConfig: {},
  streams: [
    {
      id: 'feed',
      name: 'RSS / Atom feed',
      description: 'Subscribe to an RSS or Atom URL as a mergeable feed stream.',
      facets: ['feed', 'metric'],
      configFields: [
        {
          key: 'url',
          label: 'Feed URL',
          type: 'url',
          required: true,
          placeholder: 'https://news.ycombinator.com/rss',
        },
        { key: 'maxItems', label: 'Max items per poll', type: 'number', min: 1, max: 30, step: 1 },
      ],
      presets: [
        { label: 'Hacker News', config: { url: 'https://news.ycombinator.com/rss', maxItems: 10 } },
      ],
      defaultConfig: { url: '', maxItems: 10 },
      defaultName: (config) => {
        try {
          return new URL(String(config.url)).hostname.replace(/^www\./, '');
        } catch {
          return 'RSS feed';
        }
      },
      defaultPollMinutes: 30,
      permissionOrigins: (config) => {
        try {
          const url = new URL(String(config.url));
          if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
          return [`${url.origin}/*`];
        } catch {
          return [];
        }
      },
      fetch: async ({ stream, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
        const url = String(stream.config.url ?? '').trim();
        if (!url) return { fetchedAt: Date.now(), error: 'Enter an RSS or Atom feed URL', errorCode: 'parse' };
        const res = await fetchFn(url, {
          headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
        });
        if (!res.ok) return { fetchedAt: Date.now(), error: `HTTP ${res.status}`, errorCode: 'http' };
        const parsed = parseFeed(await res.text());
        if (parsed.items.length === 0) {
          return {
            fetchedAt: Date.now(),
            error: 'No items found — is this an RSS/Atom feed?',
            errorCode: 'parse',
          };
        }
        const max = Math.max(1, Number(stream.config.maxItems) || 10);
        return {
          fetchedAt: Date.now(),
          metric: { value: parsed.items.length, direction: 'neutral' },
          feed: parsed.items.slice(0, max).map((item) => ({
            id: item.id,
            title: item.title,
            url: item.link,
            subtitle: item.date ? timeAgo(item.date) : undefined,
            timestamp: item.date,
          })),
          meta: { feedTitle: parsed.title },
        };
      },
    },
  ],
};
