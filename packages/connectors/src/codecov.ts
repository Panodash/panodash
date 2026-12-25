import { fetchWithTimeout } from '@panodash/core/http';
import type { ConnectorDefinition, StreamFetchResult } from '@panodash/widget-sdk';
import { parseGitHubRepo } from './github';

export type CoverageInterval = '1d' | '7d';
export type CoverageTone = 'neutral' | 'good' | 'danger';

export interface CodecovCoverageMeasurement {
  timestamp: string;
  min: number;
  max: number;
  avg: number;
}

interface CodecovCoverageResponse {
  count: number;
  results: CodecovCoverageMeasurement[];
}

export interface CoverageSignal {
  current: number | null;
  previous: number | null;
  delta: number | null;
  tone: CoverageTone;
}

const CODECOV_API_ROOT = 'https://api.codecov.io';

function normalizeCoveragePoints(points: CodecovCoverageMeasurement[]): CodecovCoverageMeasurement[] {
  return points
    .filter(
      (point) =>
        Number.isFinite(point.avg) &&
        Number.isFinite(point.min) &&
        Number.isFinite(point.max) &&
        Number.isFinite(Date.parse(point.timestamp)),
    )
    .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));
}

export function coverageSignal(points: CodecovCoverageMeasurement[]): CoverageSignal {
  const ordered = normalizeCoveragePoints(points);
  const current = ordered.at(-1)?.avg ?? null;
  const previous = ordered.at(-2)?.avg ?? null;
  if (current === null || previous === null) {
    return { current, previous, delta: null, tone: 'neutral' };
  }
  const delta = current - previous;
  const tone: CoverageTone = delta > 0.05 ? 'good' : delta < -0.05 ? 'danger' : 'neutral';
  return { current, previous, delta, tone };
}

export function coverageDeltaLabel(delta: number | null): string {
  if (delta === null) return 'Baseline';
  if (Math.abs(delta) < 0.05) return 'No change';
  return `${delta > 0 ? '+' : '−'}${Math.abs(delta).toFixed(1)} pp`;
}

export function coverageSparkline(points: CodecovCoverageMeasurement[]): string {
  const ordered = normalizeCoveragePoints(points);
  if (ordered.length === 0) return '';
  const values = ordered.map((point) => point.avg);
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const range = maximum - minimum || 1;
  return ordered
    .map((point, index) => {
      const x = ordered.length === 1 ? 50 : (index / (ordered.length - 1)) * 100;
      const y = 25 - ((point.avg - minimum) / range) * 22;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

export const codecovConnector: ConnectorDefinition = {
  id: 'codecov',
  name: 'Codecov',
  category: 'developer',
  description: 'Repository test coverage trend from Codecov (GitHub, GitLab, or Bitbucket).',
  icon: '◎',
  auth: {
    kind: 'secret',
    secretLabel: 'Codecov API access token',
    placeholder: 'Optional for public repositories',
    required: false,
    help: 'Public repositories usually work without a token; private repositories need a Codecov API token.',
  },
  configFields: [],
  defaultConfig: {},
  permissionOrigins: () => [`${CODECOV_API_ROOT}/*`],
  streams: [
    {
      id: 'coverage-trend',
      name: 'Coverage trend',
      description: 'Percentage test coverage over time for a repository and branch.',
      facets: ['metric'],
      configFields: [
        {
          key: 'service',
          label: 'Git host',
          type: 'select',
          options: [
            { value: 'github', label: 'GitHub' },
            { value: 'gitlab', label: 'GitLab' },
            { value: 'bitbucket', label: 'Bitbucket' },
          ],
        },
        { key: 'repository', label: 'Repository', type: 'text', required: true, placeholder: 'owner/repo' },
        { key: 'branch', label: 'Branch (optional)', type: 'text', placeholder: 'main' },
        {
          key: 'interval',
          label: 'Bucket interval',
          type: 'select',
          options: [
            { value: '1d', label: 'Daily' },
            { value: '7d', label: 'Weekly' },
          ],
        },
        { key: 'lookbackDays', label: 'Look back (days)', type: 'number', min: 7, max: 365, step: 7 },
      ],
      defaultConfig: { service: 'github', repository: '', branch: '', interval: '1d', lookbackDays: 30 },
      defaultName: (config) => {
        const repo = parseGitHubRepo(config.repository);
        return repo ? `${repo.repo} coverage` : 'Codecov coverage';
      },
      defaultPollMinutes: 60,
      fetch: async ({ stream, getSecret, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
        const rawRepo = String(stream.config.repository ?? '').trim();
        const parsed = parseGitHubRepo(rawRepo);
        const parts = parsed ? [parsed.owner, parsed.repo] : rawRepo.split('/').filter(Boolean);
        if (parts.length < 2) {
          return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
        }
        const [owner, repo] = parts;
        const service =
          stream.config.service === 'gitlab' || stream.config.service === 'bitbucket'
            ? stream.config.service
            : 'github';
        const interval: CoverageInterval = stream.config.interval === '7d' ? '7d' : '1d';
        const lookbackDays = Math.min(365, Math.max(7, Number(stream.config.lookbackDays) || 30));
        const startDate = new Date(Date.now() - lookbackDays * 86_400_000).toISOString();
        const params = new URLSearchParams({ interval, start_date: startDate, page_size: '100' });
        const branch = String(stream.config.branch ?? '').trim();
        if (branch) params.set('branch', branch);

        const token = await getSecret();
        const path = `/api/v2/${service}/${encodeURIComponent(owner)}/repos/${encodeURIComponent(repo)}/totals/?${params}`;
        const send = (secret?: string) =>
          fetchFn(`${CODECOV_API_ROOT}${path}`, {
            headers: { Accept: 'application/json', ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
          });
        let res = await send(token);
        if ((res.status === 401 || res.status === 403) && token) res = await send();
        if (res.status === 401 || res.status === 403) {
          return { fetchedAt: Date.now(), error: 'Codecov requires an API token for this repository', errorCode: 'auth' };
        }
        if (!res.ok) return { fetchedAt: Date.now(), error: `Codecov HTTP ${res.status}`, errorCode: 'http' };

        const data = (await res.json()) as CodecovCoverageResponse;
        const signal = coverageSignal(data.results ?? []);
        if (signal.current === null) {
          return { fetchedAt: Date.now(), error: 'No Codecov coverage points found in this window', errorCode: 'parse' };
        }
        return {
          fetchedAt: Date.now(),
          metric: { value: signal.current, unit: '%', decimals: 1, direction: 'up-good' },
          meta: { delta: signal.delta, previous: signal.previous, tone: signal.tone },
        };
      },
    },
  ],
};
