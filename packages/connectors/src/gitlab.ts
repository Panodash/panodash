import { fetchWithTimeout } from '@panodash/core/http';
import type {
  ConnectorDefinition,
  FeedRecord,
  SemanticTone,
  StreamDefinition,
  StreamFetchResult,
} from '@panodash/widget-sdk';
import { ageLabel, ageTone, formatCycleDuration, issueTriageSignal, milestoneSignal } from './github';

export const DEFAULT_GITLAB_ORIGIN = 'https://gitlab.com';

export interface GitLabProject {
  origin: string;
  fullPath: string;
  project: string;
  webUrl: string;
}

export function parseGitLabOrigin(value: unknown): string | null {
  const input = String(value ?? '').trim() || DEFAULT_GITLAB_ORIGIN;
  try {
    const url = new URL(input.includes('://') ? input : `https://${input}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function parseGitLabProject(
  value: unknown,
  defaultOrigin = DEFAULT_GITLAB_ORIGIN,
): GitLabProject | null {
  let input = String(value ?? '').trim();
  if (!input) return null;
  let origin = parseGitLabOrigin(defaultOrigin) ?? DEFAULT_GITLAB_ORIGIN;
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    origin = url.origin;
    input = url.pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    // namespace/project form
  }
  input = input.replace(/\.git$/i, '');
  if (input.includes('/-/')) return null;
  const segments = input.split('/');
  if (
    segments.length < 2 ||
    segments.some((segment) => !segment || !/^[A-Za-z0-9_.-]+$/.test(segment))
  ) {
    return null;
  }
  const project = segments.at(-1)!;
  return {
    origin,
    fullPath: segments.join('/'),
    project,
    webUrl: `${origin}/${segments.join('/')}`,
  };
}

export function gitlabProjectPath(project: GitLabProject, suffix = ''): string {
  return `/projects/${encodeURIComponent(project.fullPath)}${suffix}`;
}

export function gitlabProjectPermissionOrigins(
  config: Record<string, unknown>,
  defaultOrigin = DEFAULT_GITLAB_ORIGIN,
): string[] {
  const project = parseGitLabProject(config.repository, defaultOrigin);
  return project ? [`${project.origin}/*`] : [];
}

export function gitlabHostPermissionOrigins(config: Record<string, unknown>): string[] {
  const origin = parseGitLabOrigin(config.host);
  return origin ? [`${origin}/*`] : [];
}

export function gitlabProjectNameFromUrl(url: string): string {
  try {
    const path = new URL(url).pathname;
    const marker = path.indexOf('/-/');
    return (marker >= 0 ? path.slice(1, marker) : path.slice(1)).replace(/\.git$/i, '');
  } catch {
    return '';
  }
}

export class GitLabApiError extends Error {
  constructor(
    message: string,
    readonly errorCode: 'auth' | 'http',
  ) {
    super(message);
  }
}

export async function gitlabApi<T>(
  path: string,
  options: { origin?: string; token?: string; requiresAuth?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const origin = parseGitLabOrigin(options.origin) ?? DEFAULT_GITLAB_ORIGIN;
  const token = options.token?.trim() || undefined;
  if (options.requiresAuth && !token) {
    throw new GitLabApiError('Add a GitLab token to this connection in Data sources', 'auth');
  }
  const request = (secret?: string) =>
    fetchWithTimeout(`${origin}/api/v4${path}`, {
      signal: options.signal,
      headers: { Accept: 'application/json', ...(secret ? { 'PRIVATE-TOKEN': secret } : {}) },
    });
  let response = await request(token);
  if (response.status === 401 && token && !options.requiresAuth) response = await request();
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { message?: string | Record<string, string[]>; error?: string }
      | null;
    if (response.status === 401 || response.status === 403) {
      throw new GitLabApiError(
        token ? 'GitLab rejected the saved token — replace it in Data sources' : 'Add a GitLab token in Data sources',
        'auth',
      );
    }
    if (response.status === 404) {
      throw new GitLabApiError('Project not found, or the GitLab token cannot access it', 'http');
    }
    const detail =
      typeof body?.message === 'string'
        ? body.message
        : typeof body?.error === 'string'
          ? body.error
          : '';
    throw new GitLabApiError(`GitLab HTTP ${response.status}${detail ? `: ${detail}` : ''}`, 'http');
  }
  return response.json() as Promise<T>;
}

function gitlabErrorResult(error: unknown): StreamFetchResult {
  if (error instanceof GitLabApiError) {
    return { fetchedAt: Date.now(), error: error.message, errorCode: error.errorCode };
  }
  throw error;
}

// ---- Pure Helpers (preserving existing test surface) ----

export interface GitLabPipeline {
  id: number;
  iid: number;
  status: string;
  ref: string;
  web_url: string;
  name?: string | null;
  created_at: string;
  updated_at: string;
}

export type GitLabBranchHealthState = 'passing' | 'running' | 'failing' | 'unknown';

export function pipelineHealth(status: string | undefined): GitLabBranchHealthState {
  if (status === 'success' || status === 'skipped') return 'passing';
  if (['failed', 'canceled', 'canceling'].includes(status ?? '')) return 'failing';
  if (
    ['created', 'waiting_for_resource', 'preparing', 'waiting_for_callback', 'pending', 'running', 'manual', 'scheduled'].includes(
      status ?? '',
    )
  ) {
    return 'running';
  }
  return 'unknown';
}

export function pipelineFailureItems(pipelines: GitLabPipeline[], maxItems: number, now = Date.now()): FeedRecord[] {
  return pipelines.slice(0, Math.max(1, maxItems)).map((p) => ({
    id: String(p.id),
    title: p.name || `Pipeline #${p.iid || p.id}`,
    url: p.web_url,
    subtitle: `${p.ref} · #${p.iid || p.id}`,
    badge: ageLabel(p.created_at, now),
    tone: 'danger',
    timestamp: Date.parse(p.created_at) || undefined,
  }));
}

export interface GitLabMergeRequest {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  web_url: string;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  draft?: boolean;
  work_in_progress?: boolean;
  changes_count?: string | null;
  author?: { id: number; username: string };
  references?: { full?: string };
}

export function mergeRequestItems(
  requests: GitLabMergeRequest[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return requests.slice(0, Math.max(1, maxItems)).map((request) => ({
    id: String(request.id),
    title: request.title,
    url: request.web_url,
    subtitle: `${gitlabProjectNameFromUrl(request.web_url)} · !${request.iid}`,
    badge: ageLabel(request.created_at, now),
    tone: ageTone(request.created_at, now),
    timestamp: Date.parse(request.created_at) || undefined,
  }));
}

export interface GitLabContributorMergeRequest extends GitLabMergeRequest {
  author: { id: number; username: string };
}

export function contributorMergeRequestItems(
  requests: GitLabContributorMergeRequest[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return requests.slice(0, Math.max(1, maxItems)).map((request) => ({
    id: String(request.id),
    title: request.title,
    url: request.web_url,
    subtitle: `@${request.author.username} · !${request.iid}${request.draft || request.work_in_progress ? ' · Draft' : ''}`,
    badge: ageLabel(request.created_at, now),
    tone: request.draft || request.work_in_progress ? 'neutral' : ageTone(request.created_at, now),
    timestamp: Date.parse(request.created_at) || undefined,
  }));
}

export interface GitLabIssue {
  id: number;
  iid: number;
  title: string;
  web_url: string;
  created_at: string;
  labels: string[];
}

export function unassignedIssueItems(issues: GitLabIssue[], maxItems: number, now = Date.now()): FeedRecord[] {
  return issues.slice(0, Math.max(1, maxItems)).map((issue) => ({
    id: String(issue.id),
    title: issue.title,
    url: issue.web_url,
    subtitle: `#${issue.iid}${issue.labels[0] ? ` · ${issue.labels[0]}` : ''}`,
    badge: ageLabel(issue.created_at, now),
    tone: ageTone(issue.created_at, now),
    timestamp: Date.parse(issue.created_at) || undefined,
  }));
}

interface ReleaseAsset {
  format?: string;
  name?: string;
  url: string;
  link_type?: string;
}

export interface GitLabRelease {
  tag_name: string;
  name: string | null;
  created_at: string;
  released_at: string;
  upcoming_release?: boolean;
  historical_release?: boolean;
  assets: {
    count: number;
    sources: ReleaseAsset[];
    links: Array<ReleaseAsset & { id: number }>;
  };
  _links?: { self?: string };
}

export function releaseAssetItems(release: GitLabRelease, maxItems: number): FeedRecord[] {
  const links: FeedRecord[] = release.assets.links.map((asset) => ({
    id: `link-${asset.id}`,
    title: asset.name || 'Release asset',
    url: asset.url,
    subtitle: asset.link_type && asset.link_type !== 'other' ? asset.link_type : 'linked asset',
    badge: 'asset',
    tone: 'neutral',
  }));
  const sources: FeedRecord[] = release.assets.sources.map((asset) => ({
    id: `source-${asset.format ?? asset.url}`,
    title: `Source code (${asset.format ?? 'archive'})`,
    url: asset.url,
    subtitle: 'generated source archive',
    badge: asset.format ?? 'source',
    tone: 'neutral',
  }));
  return [...links, ...sources].slice(0, Math.max(1, maxItems));
}

export type GitLabTodoScope = 'attention' | 'all';

export interface GitLabTodo {
  id: number;
  action_name: string;
  target_type: string;
  target: { title?: string; iid?: number };
  target_url: string;
  body: string;
  state: 'pending' | 'done';
  created_at: string;
  updated_at: string;
  project?: { path_with_namespace?: string };
}

const ATTENTION_ACTIONS = new Set([
  'assigned',
  'mentioned',
  'approval_required',
  'unmergeable',
  'directly_addressed',
  'build_failed',
]);

export function todoMatchesScope(todo: GitLabTodo, scope: GitLabTodoScope): boolean {
  return todo.state === 'pending' && (scope === 'all' || ATTENTION_ACTIONS.has(todo.action_name));
}

export function todoItems(todos: GitLabTodo[], maxItems: number, now = Date.now()): FeedRecord[] {
  return todos.slice(0, Math.max(1, maxItems)).map((todo) => ({
    id: String(todo.id),
    title: todo.target.title || todo.body || todo.target_type,
    url: todo.target_url,
    subtitle: `${todo.project?.path_with_namespace ?? todo.target_type} · ${todo.action_name.replaceAll('_', ' ').replace(/^\w/, (l) => l.toUpperCase())}`,
    badge: ageLabel(todo.updated_at || todo.created_at, now),
    tone: ageTone(todo.updated_at || todo.created_at, now),
    timestamp: Date.parse(todo.updated_at || todo.created_at) || undefined,
  }));
}

// ---- Streams ----

const projectField = {
  key: 'repository',
  label: 'Project',
  type: 'text' as const,
  required: true,
  placeholder: 'namespace/project or full GitLab URL',
};

const gitlabStreams: StreamDefinition[] = [
  {
    id: 'project-stars',
    name: 'Project stars',
    description: 'Star count for a GitLab project (gitlab.com or self-managed).',
    facets: ['metric'],
    configFields: [projectField],
    defaultConfig: { repository: '' },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      const base = p ? `${p.project} stars` : 'GitLab stars';
      return conn ? `${conn.name}: ${base}` : base;
    },
    defaultPollMinutes: 60,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const data = await gitlabApi<{ star_count: number; forks_count?: number }>(
          gitlabProjectPath(project),
          { origin: project.origin, token },
        );
        return {
          fetchedAt: Date.now(),
          metric: { value: data.star_count, direction: 'up-good' },
          metrics: typeof data.forks_count === 'number' ? { forks: { value: data.forks_count, direction: 'up-good' } } : undefined,
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
    subMetrics: [{ key: 'forks', label: 'Forks', direction: 'up-good' }],
  },
  {
    id: 'review-queue',
    name: 'Review queue',
    description: 'Open merge requests awaiting your review on this GitLab instance.',
    facets: ['feed', 'metric'],
    quickAddDefault: true,
    configFields: [{ key: 'maxItems', label: 'Max MRs', type: 'number', min: 1, max: 20, step: 1 }],
    defaultConfig: { maxItems: 10 },
    defaultName: (_config, conn) => (conn ? `${conn.name}: Review queue` : 'GitLab review queue'),
    defaultPollMinutes: 15,
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = parseGitLabOrigin(connection?.config.host) ?? DEFAULT_GITLAB_ORIGIN;
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 10));
      try {
        const token = await getSecret();
        const query = new URLSearchParams({
          scope: 'reviews_for_me',
          state: 'opened',
          non_archived: 'true',
          order_by: 'created_at',
          sort: 'asc',
          per_page: '100',
        });
        const items = await gitlabApi<GitLabMergeRequest[]>(`/merge_requests?${query}`, {
          origin,
          token,
          requiresAuth: true,
        });
        return {
          fetchedAt: Date.now(),
          metric: { value: items.length, direction: 'down-good' },
          feed: mergeRequestItems(items, maxItems),
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'my-mrs',
    name: 'My open MRs',
    description: 'Open merge requests authored by you on this GitLab instance.',
    facets: ['feed', 'metric'],
    configFields: [{ key: 'maxItems', label: 'Max MRs', type: 'number', min: 1, max: 20, step: 1 }],
    defaultConfig: { maxItems: 8 },
    defaultName: (_config, conn) => (conn ? `${conn.name}: My MRs` : 'My GitLab MRs'),
    defaultPollMinutes: 15,
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = parseGitLabOrigin(connection?.config.host) ?? DEFAULT_GITLAB_ORIGIN;
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 8));
      try {
        const token = await getSecret();
        const query = new URLSearchParams({
          scope: 'created_by_me',
          state: 'opened',
          order_by: 'created_at',
          sort: 'asc',
          per_page: '100',
        });
        const items = await gitlabApi<GitLabMergeRequest[]>(`/merge_requests?${query}`, {
          origin,
          token,
          requiresAuth: true,
        });
        return {
          fetchedAt: Date.now(),
          metric: { value: items.length, direction: 'neutral' },
          feed: mergeRequestItems(items, maxItems),
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'branch-health',
    name: 'Branch pipeline health',
    description: 'Passing, running, or failing status for the latest pipeline on a branch.',
    facets: ['status'],
    configFields: [
      projectField,
      { key: 'branch', label: 'Branch', type: 'text', required: true, placeholder: 'main' },
    ],
    defaultConfig: { repository: '', branch: 'main' },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} (${String(config.branch || 'main')})` : 'GitLab branch health';
    },
    defaultPollMinutes: 10,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      const branch = String(stream.config.branch ?? '').trim() || 'main';
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const pipelines = await gitlabApi<GitLabPipeline[]>(
          gitlabProjectPath(project, `/pipelines?ref=${encodeURIComponent(branch)}&order_by=id&sort=desc&per_page=1`),
          { origin: project.origin, token },
        );
        const latest = pipelines[0];
        const health = pipelineHealth(latest?.status);
        const map: Record<GitLabBranchHealthState, { state: SemanticTone; label: string }> = {
          passing: { state: 'good', label: 'Passing' },
          running: { state: 'warning', label: 'Running' },
          failing: { state: 'danger', label: 'Failing' },
          unknown: { state: 'neutral', label: 'No pipelines' },
        };
        return {
          fetchedAt: Date.now(),
          status: {
            state: map[health].state,
            label: map[health].label,
            detail: latest ? `${branch} · #${latest.iid || latest.id}` : `${branch} · no recent pipeline`,
            url: latest?.web_url ?? `${project.webUrl}/-/pipelines`,
          },
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'milestone',
    name: 'Milestone progress',
    description: 'Completion percentage and due-date awareness for an active GitLab milestone.',
    facets: ['progress', 'metric'],
    configFields: [
      projectField,
      { key: 'milestoneId', label: 'Milestone ID (blank = first active)', type: 'number', min: 1, step: 1 },
    ],
    defaultConfig: { repository: '', milestoneId: '' },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} milestone` : 'GitLab milestone';
    },
    defaultPollMinutes: 30,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const milestones = await gitlabApi<
          Array<{ id: number; title: string; due_date: string | null; web_url: string }>
        >(gitlabProjectPath(project, '/milestones?state=active&per_page=20'), { origin: project.origin, token });
        const wanted = Number(stream.config.milestoneId);
        const ms = Number.isInteger(wanted) && wanted > 0 ? milestones.find((m) => m.id === wanted) : milestones[0];
        if (!ms) return { fetchedAt: Date.now(), error: 'No active milestones found', errorCode: 'parse' };
        const issues = await gitlabApi<Array<{ state: string }>>(
          gitlabProjectPath(project, `/milestones/${ms.id}/issues?per_page=100`),
          { origin: project.origin, token },
        );
        const closed = issues.filter((i) => i.state === 'closed').length;
        const open = issues.length - closed;
        const sig = milestoneSignal(open, closed, ms.due_date ? `${ms.due_date}T23:59:59Z` : null);
        return {
          fetchedAt: Date.now(),
          metric: { value: sig.progress, unit: '%', direction: 'up-good' },
          progress: {
            completed: closed,
            total: open + closed,
            percent: sig.progress,
            label: `${project.project}: ${ms.title}`,
            dueLabel: sig.dueLabel,
            tone: sig.tone,
            url: ms.web_url,
          },
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'pipeline-failures',
    name: 'Pipeline failures',
    description: 'Failed GitLab pipelines over a recent lookback window.',
    facets: ['feed', 'metric'],
    configFields: [
      projectField,
      { key: 'branch', label: 'Branch (optional)', type: 'text', placeholder: 'main' },
      { key: 'windowHours', label: 'Look back (hours)', type: 'number', min: 1, max: 168, step: 1 },
      { key: 'maxItems', label: 'Max failures', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', branch: '', windowHours: 24, maxItems: 6 },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} pipeline failures` : 'Pipeline failures';
    },
    defaultPollMinutes: 15,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      const windowHours = Math.min(168, Math.max(1, Number(stream.config.windowHours) || 24));
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      const start = new Date(Date.now() - windowHours * 3_600_000).toISOString();
      const query = new URLSearchParams({ status: 'failed', updated_after: start, order_by: 'updated_at', sort: 'desc', per_page: '100' });
      if (String(stream.config.branch ?? '').trim()) query.set('ref', String(stream.config.branch).trim());
      try {
        const token = await getSecret();
        const pipelines = await gitlabApi<GitLabPipeline[]>(
          gitlabProjectPath(project, `/pipelines?${query}`),
          { origin: project.origin, token },
        );
        return {
          fetchedAt: Date.now(),
          metric: { value: pipelines.length, direction: 'down-good' },
          feed: pipelineFailureItems(pipelines, maxItems),
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'issue-triage',
    name: 'Issue triage',
    description: 'Oldest unassigned open GitLab issues and unassigned count.',
    facets: ['feed', 'metric'],
    subMetrics: [{ key: 'openTotal', label: 'Total open issues', direction: 'neutral' }],
    configFields: [
      projectField,
      { key: 'maxItems', label: 'Max issues', type: 'number', min: 1, max: 20, step: 1 },
      { key: 'alertThreshold', label: 'Alert threshold', type: 'number', min: 1, max: 10000, step: 1 },
    ],
    defaultConfig: { repository: '', maxItems: 6, alertThreshold: 5 },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} triage` : 'GitLab issue triage';
    },
    defaultPollMinutes: 30,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      const alertThreshold = Math.max(1, Number(stream.config.alertThreshold) || 5);
      const base = gitlabProjectPath(project, '/issues');
      try {
        const token = await getSecret();
        const [open, unassigned] = await Promise.all([
          gitlabApi<GitLabIssue[]>(`${base}?state=opened&per_page=100`, { origin: project.origin, token }),
          gitlabApi<GitLabIssue[]>(`${base}?state=opened&assignee_id=None&order_by=created_at&sort=asc&per_page=100`, { origin: project.origin, token }),
        ]);
        const sig = issueTriageSignal(open.length, unassigned.length, alertThreshold);
        return {
          fetchedAt: Date.now(),
          metric: { value: unassigned.length, direction: 'down-good' },
          metrics: { openTotal: { value: open.length, direction: 'neutral' } },
          feed: unassignedIssueItems(unassigned, maxItems),
          meta: { unassignedPercent: sig.unassignedPercent, tone: sig.tone },
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'release-assets',
    name: 'Release assets',
    description: 'Latest GitLab release asset count and direct asset links.',
    facets: ['metric', 'feed'],
    configFields: [
      projectField,
      { key: 'maxItems', label: 'Max assets', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', maxItems: 6 },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} release` : 'GitLab release';
    },
    defaultPollMinutes: 60,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      try {
        const token = await getSecret();
        const releases = await gitlabApi<GitLabRelease[]>(
          gitlabProjectPath(project, '/releases?order_by=released_at&sort=desc&per_page=20'),
          { origin: project.origin, token },
        );
        const rel = releases.find((r) => !r.upcoming_release);
        if (!rel) return { fetchedAt: Date.now(), metric: { value: 0, direction: 'neutral' }, feed: [] };
        return {
          fetchedAt: Date.now(),
          metric: { value: rel.assets.count, direction: 'neutral' },
          feed: releaseAssetItems(rel, maxItems),
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'first-time-contributors',
    name: 'First-time contributors',
    description: 'Open merge requests from first-time project contributors.',
    facets: ['feed', 'metric'],
    configFields: [
      projectField,
      {
        key: 'includeDrafts',
        label: 'Draft MRs',
        type: 'select',
        options: [
          { value: 'no', label: 'Ready MRs only' },
          { value: 'yes', label: 'Include drafts' },
        ],
      },
      { key: 'maxItems', label: 'Max MRs', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', includeDrafts: 'no', maxItems: 6 },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} first-timers` : 'GitLab first-timers';
    },
    defaultPollMinutes: 30,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      const includeDrafts = stream.config.includeDrafts === 'yes';
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      try {
        const token = await getSecret();
        const open = await gitlabApi<GitLabContributorMergeRequest[]>(
          gitlabProjectPath(project, '/merge_requests?state=opened&order_by=created_at&sort=asc&per_page=100'),
          { origin: project.origin, token },
        );
        const candidates = open.filter((r) => includeDrafts || !(r.draft || r.work_in_progress));
        const firstTimers: GitLabContributorMergeRequest[] = [];
        for (const mr of candidates.slice(0, 20)) {
          const prior = await gitlabApi<GitLabMergeRequest[]>(
            `/projects/${mr.project_id}/merge_requests?state=merged&author_id=${mr.author.id}&per_page=1`,
            { origin: project.origin, token },
          );
          if (prior.length === 0) firstTimers.push(mr);
        }
        return {
          fetchedAt: Date.now(),
          metric: { value: firstTimers.length, direction: 'neutral' },
          feed: contributorMergeRequestItems(firstTimers, maxItems),
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'cycle-time',
    name: 'MR cycle time',
    description: 'Average merge-request cycle time (hours) over a lookback window.',
    facets: ['metric', 'feed'],
    subMetrics: [
      { key: 'medianHours', label: 'Median (h)', unit: 'h', decimals: 1, direction: 'down-good' },
      { key: 'mergedCount', label: 'Merged MRs', decimals: 0, direction: 'up-good' },
    ],
    configFields: [
      projectField,
      { key: 'windowDays', label: 'Look back (days)', type: 'number', min: 1, max: 365, step: 1 },
      { key: 'maxItems', label: 'Slow merges to list', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', windowDays: 30, maxItems: 5 },
    defaultName: (config, conn) => {
      const p = parseGitLabProject(config.repository, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN));
      return p ? `${p.project} MR cycle time` : 'MR cycle time';
    },
    defaultPollMinutes: 30,
    permissionOrigins: (config, conn) =>
      gitlabProjectPermissionOrigins(config, String(conn?.config.host ?? DEFAULT_GITLAB_ORIGIN)),
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = String(connection?.config.host ?? DEFAULT_GITLAB_ORIGIN);
      const project = parseGitLabProject(stream.config.repository, origin);
      if (!project) return { fetchedAt: Date.now(), error: 'Enter a valid GitLab project path or URL', errorCode: 'parse' };
      const windowDays = Math.min(365, Math.max(1, Number(stream.config.windowDays) || 30));
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 5));
      const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
      try {
        const token = await getSecret();
        const mrs = await gitlabApi<GitLabMergeRequest[]>(
          gitlabProjectPath(project, `/merge_requests?state=merged&updated_after=${encodeURIComponent(since)}&per_page=100`),
          { origin: project.origin, token },
        );
        const withHours = mrs
          .map((mr) => {
            if (!mr.merged_at) return null;
            const h = (Date.parse(mr.merged_at) - Date.parse(mr.created_at)) / 3_600_000;
            return Number.isFinite(h) && h >= 0 ? { mr, hours: h } : null;
          })
          .filter((x): x is { mr: GitLabMergeRequest; hours: number } => x !== null);
        const sortedDurations = withHours.map((x) => x.hours).sort((a, b) => a - b);
        const avg = sortedDurations.length
          ? Math.round((sortedDurations.reduce((a, b) => a + b, 0) / sortedDurations.length) * 10) / 10
          : 0;
        const mid = Math.floor(sortedDurations.length / 2);
        const median = sortedDurations.length
          ? Math.round(
              (sortedDurations.length % 2 === 0
                ? (sortedDurations[mid - 1] + sortedDurations[mid]) / 2
                : sortedDurations[mid]) * 10,
            ) / 10
          : 0;
        const slowest: FeedRecord[] = [...withHours]
          .sort((a, b) => b.hours - a.hours)
          .slice(0, maxItems)
          .map(({ mr, hours }) => ({
            id: String(mr.id),
            title: mr.title,
            url: mr.web_url,
            subtitle: `!${mr.iid}`,
            badge: formatCycleDuration(hours),
            tone: hours >= 96 ? 'danger' : hours >= 48 ? 'warning' : 'good',
            timestamp: Date.parse(mr.merged_at ?? mr.updated_at) || undefined,
          }));
        return {
          fetchedAt: Date.now(),
          metric: {
            value: avg,
            display: withHours.length > 0 ? formatCycleDuration(avg) : '—',
            unit: 'h',
            decimals: 1,
            direction: 'down-good',
          },
          metrics: {
            medianHours: { value: median, unit: 'h', decimals: 1, direction: 'down-good' },
            mergedCount: { value: withHours.length, decimals: 0, direction: 'up-good' },
          },
          feed: slowest,
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
  {
    id: 'todos',
    name: 'Pending to-dos',
    description: 'Pending GitLab to-dos (assignments, mentions, approvals, failed builds).',
    facets: ['feed', 'metric'],
    configFields: [
      {
        key: 'scope',
        label: 'To-do scope',
        type: 'select',
        options: [
          { value: 'attention', label: 'Assignments, mentions, approvals, and failures' },
          { value: 'all', label: 'All pending to-dos' },
        ],
      },
      { key: 'maxItems', label: 'Max to-dos', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { scope: 'attention', maxItems: 8 },
    defaultName: (_config, conn) => (conn ? `${conn.name}: To-dos` : 'GitLab to-dos'),
    defaultPollMinutes: 10,
    fetch: async ({ stream, connection, getSecret }): Promise<StreamFetchResult> => {
      const origin = parseGitLabOrigin(connection?.config.host) ?? DEFAULT_GITLAB_ORIGIN;
      const scope: GitLabTodoScope = stream.config.scope === 'all' ? 'all' : 'attention';
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 8));
      try {
        const token = await getSecret();
        const items = await gitlabApi<GitLabTodo[]>('/todos?state=pending&per_page=100', {
          origin,
          token,
          requiresAuth: true,
        });
        const matched = items.filter((t) => todoMatchesScope(t, scope));
        return {
          fetchedAt: Date.now(),
          metric: { value: matched.length, direction: 'down-good' },
          feed: todoItems(matched, maxItems),
        };
      } catch (err) {
        return gitlabErrorResult(err);
      }
    },
  },
];

export const gitlabConnector: ConnectorDefinition = {
  id: 'gitlab',
  name: 'GitLab',
  category: 'developer',
  description: 'GitLab.com or self-managed instances — stars, review queue, MRs, pipelines, milestones, triage, and to-dos.',
  icon: '🦊',
  auth: {
    kind: 'secret',
    secretLabel: 'GitLab personal access token (optional for public projects)',
    placeholder: 'glpat-…',
    required: false,
    help: 'Add separate GitLab connections for gitlab.com and each self-managed instance. Grant read_api access.',
  },
  configFields: [
    {
      key: 'host',
      label: 'GitLab host',
      type: 'url',
      required: true,
      placeholder: DEFAULT_GITLAB_ORIGIN,
      help: 'Use https://gitlab.com or your self-managed GitLab origin.',
    },
  ],
  defaultConfig: { host: DEFAULT_GITLAB_ORIGIN },
  permissionOrigins: (config) => gitlabHostPermissionOrigins(config),
  testConnection: async ({ connection, getSecret }) => {
    const origin = parseGitLabOrigin(connection?.config.host) ?? DEFAULT_GITLAB_ORIGIN;
    const token = await getSecret();
    if (!token) return { ok: true, detail: `Public access on ${origin}` };
    try {
      const user = await gitlabApi<{ username: string }>('/user', { origin, token, requiresAuth: true });
      return { ok: true, detail: `Signed in as @${user.username} on ${origin}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  },
  streams: gitlabStreams,
};
