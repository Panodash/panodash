import type { ConnectorDefinition, Direction, StreamFetchResult } from '@panodash/widget-sdk';
import { fetchWithTimeout } from '@panodash/core/http';
import { extractPath, toNumber } from '@panodash/core/jsonpath';

export function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (name) headers[name] = value;
  }
  return headers;
}

function resolveEndpointUrl(baseUrl: unknown, rawUrl: unknown): string | null {
  const pathOrUrl = String(rawUrl ?? '').trim();
  const base = String(baseUrl ?? '').trim();
  if (!pathOrUrl) return null;
  try {
    const resolved = base ? new URL(pathOrUrl, base.endsWith('/') ? base : `${base}/`) : new URL(pathOrUrl);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

export const restApiConnector: ConnectorDefinition = {
  id: 'rest-api',
  name: 'REST API',
  category: 'general',
  description: 'Track numbers from any JSON endpoint using dot-path extraction.',
  icon: '🔌',
  auth: {
    kind: 'secret',
    secretLabel: 'Default request headers (optional)',
    placeholder: 'Authorization: Bearer YOUR_TOKEN',
    required: false,
    help: 'One "Name: value" per line. Stored once in the local vault and reused across every stream on this connection.',
  },
  configFields: [
    {
      key: 'baseUrl',
      label: 'Base URL (optional)',
      type: 'url',
      placeholder: 'https://api.example.com',
      help: 'Optional base URL prepended to relative stream paths.',
    },
  ],
  defaultConfig: { baseUrl: '' },
  permissionOrigins: (config) => {
    const base = String(config.baseUrl ?? '').trim();
    if (!base) return [];
    try {
      const url = new URL(base);
      return url.protocol === 'https:' || url.protocol === 'http:' ? [`${url.origin}/*`] : [];
    } catch {
      return [];
    }
  },
  streams: [
    {
      id: 'json-metric',
      name: 'JSON API metric',
      description: 'Fetch a JSON endpoint and extract a number at a dot path.',
      facets: ['metric'],
      configFields: [
        {
          key: 'url',
          label: 'Request URL or path',
          type: 'text',
          required: true,
          placeholder: 'https://api.example.com/stats or /v1/stats',
        },
        {
          key: 'valuePath',
          label: 'Value path',
          type: 'text',
          placeholder: 'data.followers_count',
          help: 'Dot path to the number inside the JSON response. Leave empty if the response is a bare number.',
        },
        {
          key: 'method',
          label: 'Method',
          type: 'select',
          options: [
            { value: 'GET', label: 'GET' },
            { value: 'POST', label: 'POST' },
          ],
        },
        {
          key: 'body',
          label: 'Request body (POST)',
          type: 'textarea',
          placeholder: '{"query": "…"}',
          visibleWhen: { key: 'method', equals: 'POST' },
        },
        { key: 'unit', label: 'Unit', type: 'text', placeholder: '$, followers…' },
        { key: 'decimals', label: 'Decimal places', type: 'number', min: 0, max: 4, step: 1 },
        {
          key: 'direction',
          label: 'A rising number is…',
          type: 'select',
          options: [
            { value: 'up-good', label: 'Good news' },
            { value: 'down-good', label: 'Bad news' },
            { value: 'neutral', label: 'Neutral' },
          ],
        },
      ],
      defaultConfig: {
        url: '',
        method: 'GET',
        body: '',
        valuePath: '',
        unit: '',
        decimals: 0,
        direction: 'up-good',
      },
      presets: [
        {
          label: 'Bitcoin price (USD)',
          config: {
            url: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',
            valuePath: 'bitcoin.usd',
            unit: '$',
            decimals: 0,
            direction: 'neutral',
          },
        },
        {
          label: 'GitHub followers',
          config: {
            url: 'https://api.github.com/users/USERNAME',
            valuePath: 'followers',
            unit: '',
            decimals: 0,
            direction: 'up-good',
          },
        },
      ],
      defaultName: (config, conn) => {
        const path = String(config.valuePath ?? '').trim();
        if (conn && path) return `${conn.name}: ${path}`;
        return path || 'REST API metric';
      },
      defaultPollMinutes: 30,
      permissionOrigins: (config, conn) => {
        const resolved = resolveEndpointUrl(conn?.config.baseUrl, config.url);
        if (!resolved) return [];
        return [`${new URL(resolved).origin}/*`];
      },
      fetch: async ({ stream, connection, getSecret, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
        const url = resolveEndpointUrl(connection?.config.baseUrl, stream.config.url);
        if (!url) {
          return { fetchedAt: Date.now(), error: 'Enter a valid HTTP(S) request URL', errorCode: 'parse' };
        }
        const secretHeaders = (await getSecret()) ?? '';
        const method = stream.config.method === 'POST' ? 'POST' : 'GET';
        const body = method === 'POST' && stream.config.body ? String(stream.config.body) : undefined;
        const res = await fetchFn(url, {
          method,
          headers: parseHeaderLines(secretHeaders),
          body,
        });
        if (!res.ok) {
          return { fetchedAt: Date.now(), error: `HTTP ${res.status}`, errorCode: res.status === 401 ? 'auth' : 'http' };
        }
        let data: unknown;
        try {
          data = await res.json();
        } catch {
          return { fetchedAt: Date.now(), error: 'Response is not JSON', errorCode: 'parse' };
        }
        const valuePath = String(stream.config.valuePath ?? '');
        const raw = extractPath(data, valuePath);
        const value = toNumber(raw);
        const unit = String(stream.config.unit ?? '').trim() || undefined;
        const decimals = Number.isFinite(Number(stream.config.decimals))
          ? Math.max(0, Math.min(4, Math.round(Number(stream.config.decimals))))
          : undefined;
        const direction = (stream.config.direction as Direction) ?? 'neutral';

        if (value !== undefined) {
          return { fetchedAt: Date.now(), metric: { value, unit, decimals, direction } };
        }
        if (raw === undefined) {
          return { fetchedAt: Date.now(), error: `Nothing at path '${valuePath}'`, errorCode: 'parse' };
        }
        const display = (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 60);
        return { fetchedAt: Date.now(), metric: { value: Number.NaN, display, unit, direction } };
      },
    },
  ],
};
