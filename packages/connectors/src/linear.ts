import { fetchWithTimeout } from '@panodash/core/http';
import type { ConnectorDefinition, FeedRecord, StreamFetchResult } from '@panodash/widget-sdk';

interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  priority: number;
  priorityLabel: string;
  updatedAt?: string;
  state: { name: string };
}

const QUERY = `{
  viewer {
    assignedIssues(
      first: 50
      filter: { state: { type: { nin: ["completed", "canceled"] } } }
    ) {
      nodes { id identifier title url priority priorityLabel updatedAt state { name } }
    }
  }
}`;

/** Linear priority: 1 urgent … 4 low, 0 none. Sort urgent first, none last. */
export function priorityRank(priority: number): number {
  return priority === 0 ? 5 : priority;
}

export const linearConnector: ConnectorDefinition = {
  id: 'linear',
  name: 'Linear',
  category: 'productivity',
  description: 'Your assigned Linear issues and open-queue count over time.',
  icon: '📋',
  auth: {
    kind: 'secret',
    secretLabel: 'Linear personal API key',
    required: true,
    help: 'Create a key in Linear → Settings → Security & access → API keys. Stored locally only.',
  },
  configFields: [],
  defaultConfig: {},
  permissionOrigins: () => ['https://api.linear.app/*'],
  streams: [
    {
      id: 'assigned-issues',
      name: 'Assigned issues',
      description: 'Open issues assigned to you sorted by priority, plus queue size metric.',
      facets: ['feed', 'metric'],
      quickAddDefault: true,
      configFields: [
        { key: 'maxItems', label: 'Max issues per poll', type: 'number', min: 1, max: 25, step: 1 },
      ],
      defaultConfig: { maxItems: 10 },
      defaultName: (_config, conn) => (conn ? `${conn.name}: Assigned issues` : 'Linear issues'),
      defaultPollMinutes: 15,
      fetch: async ({ stream, getSecret, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
        const apiKey = await getSecret();
        if (!apiKey) {
          return { fetchedAt: Date.now(), error: 'Add your Linear API key in Data sources', errorCode: 'auth' };
        }
        const res = await fetchFn('https://api.linear.app/graphql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: apiKey },
          body: JSON.stringify({ query: QUERY }),
        });
        if (!res.ok) {
          const isAuth = res.status === 400 || res.status === 401;
          return {
            fetchedAt: Date.now(),
            error: `Linear HTTP ${res.status}${isAuth ? ' — check your API key' : ''}`,
            errorCode: isAuth ? 'auth' : 'http',
          };
        }
        const payload = (await res.json()) as {
          data?: { viewer?: { assignedIssues?: { nodes?: LinearIssue[] } } };
          errors?: { message: string }[];
        };
        if (payload.errors?.length) {
          return { fetchedAt: Date.now(), error: payload.errors[0].message, errorCode: 'http' };
        }
        const nodes = payload.data?.viewer?.assignedIssues?.nodes ?? [];
        const sorted = [...nodes].sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
        const max = Math.max(1, Number(stream.config.maxItems) || 10);
        const feed: FeedRecord[] = sorted.slice(0, max).map((issue) => ({
          id: issue.id,
          title: issue.title,
          url: issue.url,
          subtitle: `${issue.identifier} · ${issue.state.name}`,
          badge: issue.priority === 0 ? undefined : issue.priorityLabel,
          tone: issue.priority === 1 ? 'danger' : issue.priority === 2 ? 'warning' : 'neutral',
          priority: priorityRank(issue.priority),
          timestamp: issue.updatedAt ? Date.parse(issue.updatedAt) : undefined,
        }));
        return {
          fetchedAt: Date.now(),
          metric: { value: nodes.length, direction: 'down-good' },
          feed,
        };
      },
    },
  ],
};
