import { formatValue } from '@panodash/core/format';
import { fetchWithTimeout } from '@panodash/core/http';
import type {
  ConnectorDefinition,
  FeedRecord,
  SemanticTone,
  StreamDefinition,
  StreamFetchResult,
} from '@panodash/widget-sdk';

const API_ROOT = 'https://api.github.com';
const API_VERSION = '2026-03-10';

export interface GitHubRepo {
  owner: string;
  repo: string;
  fullName: string;
}

export function parseGitHubRepo(value: unknown): GitHubRepo | null {
  let input = String(value ?? '').trim();
  if (!input) return null;
  try {
    const url = new URL(input);
    if (url.hostname.toLowerCase() !== 'github.com') return null;
    input = url.pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    // owner/repo form
  }
  const [owner, rawRepo, ...rest] = input.split('/');
  const repo = rawRepo?.replace(/\.git$/i, '');
  if (!owner || !repo || rest.length > 0 || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return null;
  }
  return { owner, repo, fullName: `${owner}/${repo}` };
}

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly errorCode: 'auth' | 'http',
  ) {
    super(message);
  }
}

export async function githubApi<T>(
  path: string,
  options: { token?: string; requiresAuth?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const token = options.token?.trim() || undefined;
  if (options.requiresAuth && !token) {
    throw new GitHubApiError('Add a GitHub token to this connection in Data sources', 'auth');
  }
  const request = (secret?: string) =>
    fetchWithTimeout(`${API_ROOT}${path}`, {
      signal: options.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': API_VERSION,
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
    });
  let res = await request(token);
  if (res.status === 401 && token && !options.requiresAuth) {
    res = await request();
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    if (res.status === 401) {
      throw new GitHubApiError('GitHub rejected the saved token — replace it in Data sources', 'auth');
    }
    if (res.status === 404) {
      throw new GitHubApiError('Repository not found, or the GitHub token cannot access it', 'http');
    }
    const detail = body?.message && body.message !== 'Not Found' ? `: ${body.message}` : '';
    throw new GitHubApiError(`GitHub HTTP ${res.status}${detail}`, 'http');
  }
  return res.json() as Promise<T>;
}

function githubErrorResult(error: unknown): StreamFetchResult {
  if (error instanceof GitHubApiError) {
    return { fetchedAt: Date.now(), error: error.message, errorCode: error.errorCode };
  }
  throw error;
}

export function ageLabel(createdAt: string, now = Date.now()): string {
  const elapsed = Math.max(0, now - Date.parse(createdAt));
  const hours = Math.floor(elapsed / 3_600_000);
  if (hours < 1) return '<1h';
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function ageTone(createdAt: string, now = Date.now()): 'neutral' | 'warning' | 'danger' {
  const elapsed = Math.max(0, now - Date.parse(createdAt));
  if (elapsed >= 48 * 3_600_000) return 'danger';
  if (elapsed >= 8 * 3_600_000) return 'warning';
  return 'neutral';
}

// ---- Branch Health ----

export interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

export type BranchHealthState = 'passing' | 'running' | 'failing' | 'unknown';

const FAILING_CONCLUSIONS = new Set([
  'action_required',
  'cancelled',
  'failure',
  'stale',
  'startup_failure',
  'timed_out',
]);

export function branchHealth(checks: GitHubCheckRun[]): {
  state: BranchHealthState;
  failing: GitHubCheckRun[];
  pending: GitHubCheckRun[];
} {
  const failing = checks.filter((check) => check.conclusion && FAILING_CONCLUSIONS.has(check.conclusion));
  const pending = checks.filter((check) => check.status !== 'completed' || check.conclusion === null);
  const state: BranchHealthState =
    checks.length === 0 ? 'unknown' : failing.length > 0 ? 'failing' : pending.length > 0 ? 'running' : 'passing';
  return { state, failing, pending };
}

// ---- Review Queue ----

export interface GitHubSearchIssue {
  id: number;
  number: number;
  title: string;
  html_url: string;
  repository_url: string;
  created_at: string;
  user?: { login?: string };
}

export function reviewFeedItems(
  issues: GitHubSearchIssue[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return issues.slice(0, Math.max(1, maxItems)).map((issue) => {
    const repository = issue.repository_url.split('/').slice(-2).join('/');
    return {
      id: String(issue.id),
      title: issue.title,
      url: issue.html_url,
      subtitle: `${repository} · #${issue.number}`,
      badge: ageLabel(issue.created_at, now),
      tone: ageTone(issue.created_at, now),
      timestamp: Date.parse(issue.created_at) || undefined,
    };
  });
}

// ---- My PRs ----

export interface MyPullRequest {
  id: string;
  number: number;
  title: string;
  url: string;
  repository: string;
  isDraft: boolean;
  createdAt: string;
  additions: number;
  deletions: number;
  firstReviewAt?: string;
}

export type AttentionTone = SemanticTone;

export function startOfWeekDate(now = Date.now()): string {
  const date = new Date(now);
  const day = date.getUTCDay();
  const daysSinceMonday = (day + 6) % 7;
  date.setUTCDate(date.getUTCDate() - daysSinceMonday);
  return date.toISOString().slice(0, 10);
}

function durationLabel(milliseconds: number): string {
  const hours = Math.max(0, Math.floor(milliseconds / 3_600_000));
  if (hours < 1) return '<1h';
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function reviewSignal(
  pull: Pick<MyPullRequest, 'createdAt' | 'firstReviewAt' | 'isDraft'>,
  warningHours: number,
  now = Date.now(),
): { label: string; tone: AttentionTone } {
  if (pull.isDraft) return { label: 'Draft', tone: 'neutral' };
  if (pull.firstReviewAt) {
    return {
      label: `Reviewed in ${durationLabel(Date.parse(pull.firstReviewAt) - Date.parse(pull.createdAt))}`,
      tone: 'good',
    };
  }
  const elapsedHours = Math.max(0, now - Date.parse(pull.createdAt)) / 3_600_000;
  const threshold = Math.max(1, warningHours);
  return {
    label: `Waiting ${ageLabel(pull.createdAt, now)}`,
    tone: elapsedHours >= threshold * 2 ? 'danger' : elapsedHours >= threshold ? 'warning' : 'neutral',
  };
}

export function prSizeSignal(
  pull: Pick<MyPullRequest, 'additions' | 'deletions'>,
  threshold: number,
): { label: string; tone: 'warning' | 'danger' } | null {
  const lines = pull.additions + pull.deletions;
  const limit = Math.max(1, threshold);
  if (lines < limit) return null;
  return {
    label: `${lines.toLocaleString()} lines`,
    tone: lines >= limit * 2 ? 'danger' : 'warning',
  };
}

export function prioritizePullRequests(pulls: MyPullRequest[]): MyPullRequest[] {
  return [...pulls].sort((a, b) => {
    const rank = (pull: MyPullRequest) => (pull.isDraft ? 2 : pull.firstReviewAt ? 1 : 0);
    const rankDelta = rank(a) - rank(b);
    if (rankDelta !== 0) return rankDelta;
    return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  });
}

// ---- Milestones ----

export interface GitHubMilestoneResponse {
  number: number;
  title: string;
  html_url: string;
  state: 'open' | 'closed';
  open_issues: number;
  closed_issues: number;
  due_on: string | null;
}

export type MilestoneTone = SemanticTone;

export function milestoneProgress(open: number, closed: number): number {
  const safeOpen = Math.max(0, open);
  const safeClosed = Math.max(0, closed);
  const total = safeOpen + safeClosed;
  return total === 0 ? 0 : Math.round((safeClosed / total) * 100);
}

export function milestoneSignal(
  open: number,
  closed: number,
  dueOn: string | null,
  now = Date.now(),
): { progress: number; tone: MilestoneTone; dueLabel: string } {
  const progress = milestoneProgress(open, closed);
  if (open <= 0 && closed <= 0) return { progress, tone: 'neutral', dueLabel: 'No items' };
  if (open <= 0 && closed > 0) return { progress, tone: 'good', dueLabel: 'Complete' };
  if (!dueOn) return { progress, tone: 'neutral', dueLabel: 'No due date' };

  const delta = Date.parse(dueOn) - now;
  const dayMs = 24 * 60 * 60 * 1000;
  if (delta < 0) {
    const days = Math.max(1, Math.ceil(Math.abs(delta) / dayMs));
    return { progress, tone: 'danger', dueLabel: `Overdue by ${days}d` };
  }
  const days = Math.ceil(delta / dayMs);
  if (days === 0) return { progress, tone: 'warning', dueLabel: 'Due today' };
  if (days === 1) return { progress, tone: 'warning', dueLabel: 'Due tomorrow' };
  return { progress, tone: days <= 7 ? 'warning' : 'neutral', dueLabel: `Due in ${days}d` };
}

// ---- Actions Failures ----

export interface GitHubWorkflowRun {
  id: number;
  name: string;
  display_title: string;
  html_url: string;
  head_branch: string | null;
  run_number: number;
  run_attempt: number;
  created_at: string;
}

export function failureWindowStart(windowHours: number, now = Date.now()): string {
  const hours = Math.min(168, Math.max(1, windowHours));
  return new Date(now - hours * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z');
}

export function workflowFailureItems(
  runs: GitHubWorkflowRun[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return runs.slice(0, Math.max(1, maxItems)).map((run) => ({
    id: String(run.id),
    title: run.display_title || run.name,
    url: run.html_url,
    subtitle: `${run.name} · ${run.head_branch ?? 'detached'} · #${run.run_number}`,
    badge: ageLabel(run.created_at, now),
    tone: 'danger',
    timestamp: Date.parse(run.created_at) || undefined,
  }));
}

// ---- Issue Triage ----

export interface GitHubTriageIssue {
  id: number;
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  labels: Array<string | { name?: string | null }>;
}

export function issueTriageSignal(
  openCount: number,
  unassignedCount: number,
  alertThreshold: number,
): { unassignedPercent: number; tone: 'good' | 'warning' | 'danger' } {
  const open = Math.max(0, openCount);
  const unassigned = Math.max(0, unassignedCount);
  const threshold = Math.max(1, alertThreshold);
  const unassignedPercent = open === 0 ? 0 : Math.round((Math.min(open, unassigned) / open) * 100);
  const tone = unassigned === 0 ? 'good' : unassigned >= threshold ? 'danger' : 'warning';
  return { unassignedPercent, tone };
}

export function unassignedIssueItems(
  issues: GitHubTriageIssue[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return issues.slice(0, Math.max(1, maxItems)).map((issue) => {
    const first = issue.labels[0];
    const label = typeof first === 'string' ? first || null : first?.name || null;
    return {
      id: String(issue.id),
      title: issue.title,
      url: issue.html_url,
      subtitle: `#${issue.number}${label ? ` · ${label}` : ''}`,
      badge: ageLabel(issue.created_at, now),
      tone: ageTone(issue.created_at, now),
      timestamp: Date.parse(issue.created_at) || undefined,
    };
  });
}

// ---- Release Downloads ----

export interface GitHubReleaseAsset {
  id: number;
  name: string;
  browser_download_url: string;
  download_count: number;
  size: number;
}

export interface GitHubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  assets: GitHubReleaseAsset[];
}

export function selectRelease(
  releases: GitHubRelease[],
  releaseChannel: 'stable' | 'prerelease',
): GitHubRelease | null {
  return (
    releases.find((r) => !r.draft && (releaseChannel === 'prerelease' || !r.prerelease)) ?? null
  );
}

export function releaseDownloadTotal(assets: GitHubReleaseAsset[]): number {
  return assets.reduce((total, asset) => total + Math.max(0, asset.download_count), 0);
}

function formatAssetSize(bytes: number): string {
  const safeBytes = Math.max(0, bytes);
  if (safeBytes < 1024) return `${safeBytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = safeBytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  const decimals = value >= 10 ? 0 : 1;
  return `${value.toFixed(decimals).replace(/\.0$/, '')} ${unit}`;
}

export function releaseAssetItems(assets: GitHubReleaseAsset[], maxItems: number): FeedRecord[] {
  return [...assets]
    .sort((left, right) => right.download_count - left.download_count || left.name.localeCompare(right.name))
    .slice(0, Math.max(1, maxItems))
    .map((asset) => ({
      id: String(asset.id),
      title: asset.name,
      url: asset.browser_download_url,
      subtitle: formatAssetSize(asset.size),
      badge: `${formatValue(Math.max(0, asset.download_count))} dl`,
      tone: 'neutral',
    }));
}

// ---- First-Time Contributors ----

export interface GitHubContributorPullRequest {
  id: number;
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  draft: boolean;
  author_association: string;
  user: { login: string } | null;
}

const FIRST_TIME_ASSOCIATIONS = new Set(['FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR']);

export function isFirstTimeContributor(pull: GitHubContributorPullRequest): boolean {
  return FIRST_TIME_ASSOCIATIONS.has(pull.author_association);
}

export function firstTimeContributorPullRequests(
  pulls: GitHubContributorPullRequest[],
  includeDrafts: boolean,
): GitHubContributorPullRequest[] {
  return pulls
    .filter((pull) => isFirstTimeContributor(pull) && (includeDrafts || !pull.draft))
    .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at));
}

export function contributorPullRequestItems(
  pulls: GitHubContributorPullRequest[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return pulls.slice(0, Math.max(1, maxItems)).map((pull) => {
    const author = pull.user?.login ? `@${pull.user.login}` : 'Unknown author';
    const context =
      pull.author_association === 'FIRST_TIMER' ? 'New to GitHub' : 'First repository contribution';
    return {
      id: String(pull.id),
      title: pull.title,
      url: pull.html_url,
      subtitle: `${author} · #${pull.number} · ${pull.draft ? 'Draft' : context}`,
      badge: ageLabel(pull.created_at, now),
      tone: pull.draft ? 'neutral' : ageTone(pull.created_at, now),
      timestamp: Date.parse(pull.created_at) || undefined,
    };
  });
}

// ---- Cycle Time ----

export interface GitHubCyclePullRequest {
  id: number;
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  user: { login: string } | null;
}

export interface CycleTimeStats {
  count: number;
  averageHours: number;
  medianHours: number;
  p90Hours: number;
  tone: SemanticTone;
}

function roundOne(value: number): number {
  return Math.round(value * 10) / 10;
}

function cycleHours(pull: GitHubCyclePullRequest): number | null {
  if (!pull.merged_at) return null;
  const created = Date.parse(pull.created_at);
  const merged = Date.parse(pull.merged_at);
  if (!Number.isFinite(created) || !Number.isFinite(merged) || merged < created) return null;
  return (merged - created) / 3_600_000;
}

export function cycleWindowStart(windowDays: number, now = Date.now()): string {
  const days = Math.min(365, Math.max(1, windowDays));
  return new Date(now - days * 86_400_000).toISOString();
}

export function formatCycleDuration(hours: number): string {
  const safeHours = Math.max(0, hours);
  if (safeHours < 1) return '<1h';
  if (safeHours < 24) return `${Math.round(safeHours)}h`;
  const days = roundOne(safeHours / 24);
  return `${Number.isInteger(days) ? days.toFixed(0) : days.toFixed(1)}d`;
}

function durationTone(hours: number, warningHours: number, dangerHours: number): SemanticTone {
  if (hours >= dangerHours) return 'danger';
  if (hours >= warningHours) return 'warning';
  return 'good';
}

export function cycleTimeStats(
  pulls: GitHubCyclePullRequest[],
  warningHours: number,
  dangerHours: number,
): CycleTimeStats {
  const durations = pulls
    .map(cycleHours)
    .filter((d): d is number => d !== null)
    .sort((a, b) => a - b);
  if (durations.length === 0) {
    return { count: 0, averageHours: 0, medianHours: 0, p90Hours: 0, tone: 'neutral' };
  }
  const averageHours = roundOne(durations.reduce((s, d) => s + d, 0) / durations.length);
  const mid = Math.floor(durations.length / 2);
  const medianHours = roundOne(
    durations.length % 2 === 0 ? (durations[mid - 1] + durations[mid]) / 2 : durations[mid],
  );
  const p90Hours = roundOne(durations[Math.max(0, Math.ceil(durations.length * 0.9) - 1)]);
  return {
    count: durations.length,
    averageHours,
    medianHours,
    p90Hours,
    tone: durationTone(averageHours, Math.max(1, warningHours), Math.max(Math.max(1, warningHours), dangerHours)),
  };
}

export function cycleTimeItems(
  pulls: GitHubCyclePullRequest[],
  maxItems: number,
  warningHours: number,
  dangerHours: number,
  now = Date.now(),
): FeedRecord[] {
  return pulls
    .map((pull) => ({ pull, hours: cycleHours(pull) }))
    .filter((entry): entry is { pull: GitHubCyclePullRequest; hours: number } => entry.hours !== null)
    .sort((a, b) => b.hours - a.hours)
    .slice(0, Math.max(1, maxItems))
    .map(({ pull, hours }) => ({
      id: String(pull.id),
      title: pull.title,
      url: pull.html_url,
      subtitle: `${pull.user?.login ? `@${pull.user.login}` : 'Unknown author'} · #${pull.number} · merged ${ageLabel(pull.merged_at ?? '', now)} ago`,
      badge: formatCycleDuration(hours),
      tone: durationTone(hours, Math.max(1, warningHours), Math.max(Math.max(1, warningHours), dangerHours)),
      timestamp: Date.parse(pull.merged_at ?? pull.updated_at) || undefined,
    }));
}

// ---- Notifications ----

export type NotificationScope = 'attention' | 'participating' | 'all';

export interface GitHubNotificationThread {
  id: string;
  unread: boolean;
  reason: string;
  updated_at: string;
  subject: {
    title: string;
    url: string | null;
    latest_comment_url: string | null;
    type: string;
  };
  repository: {
    full_name: string;
    html_url: string;
  };
}

const ATTENTION_REASONS = new Set([
  'approval_requested',
  'assign',
  'mention',
  'review_requested',
  'team_mention',
]);

export function notificationMatchesScope(
  notification: GitHubNotificationThread,
  scope: NotificationScope,
): boolean {
  if (!notification.unread) return false;
  return scope !== 'attention' || ATTENTION_REASONS.has(notification.reason);
}

function reasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    approval_requested: 'Approval requested',
    assign: 'Assigned',
    author: 'Authored',
    ci_activity: 'CI activity',
    comment: 'Participating',
    invitation: 'Invitation',
    manual: 'Subscribed',
    mention: 'Mentioned',
    review_requested: 'Review requested',
    security_alert: 'Security alert',
    state_change: 'State changed',
    subscribed: 'Watching',
    team_mention: 'Team mentioned',
  };
  return labels[reason] ?? reason.replaceAll('_', ' ');
}

export function notificationWebUrl(notification: GitHubNotificationThread): string {
  const repositoryUrl = notification.repository.html_url;
  if (!notification.subject.url) return repositoryUrl;
  try {
    const url = new URL(notification.subject.url);
    if (url.hostname !== 'api.github.com') return repositoryUrl;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] !== 'repos' || segments.length < 5) return repositoryUrl;
    const [, owner, repo, resource, identifier] = segments;
    const base = `https://github.com/${owner}/${repo}`;
    if (resource === 'issues') return `${base}/issues/${identifier}`;
    if (resource === 'pulls') return `${base}/pull/${identifier}`;
    if (resource === 'discussions') return `${base}/discussions/${identifier}`;
    if (resource === 'commits') return `${base}/commit/${identifier}`;
    return repositoryUrl;
  } catch {
    return repositoryUrl;
  }
}

export function notificationItems(
  notifications: GitHubNotificationThread[],
  maxItems: number,
  now = Date.now(),
): FeedRecord[] {
  return notifications.slice(0, Math.max(1, maxItems)).map((notification) => ({
    id: notification.id,
    title: notification.subject.title,
    url: notificationWebUrl(notification),
    subtitle: `${notification.repository.full_name} · ${reasonLabel(notification.reason)}`,
    badge: ageLabel(notification.updated_at, now),
    tone: ATTENTION_REASONS.has(notification.reason) ? ageTone(notification.updated_at, now) : 'neutral',
    timestamp: Date.parse(notification.updated_at) || undefined,
  }));
}

// ---- Dependabot Alerts ----

export type DependabotSeverity = 'low' | 'medium' | 'high' | 'critical';
export type MinimumSeverity = 'all' | DependabotSeverity;

export interface GitHubDependabotAlert {
  number: number;
  state: string;
  dependency: {
    package: { ecosystem: string; name: string };
    manifest_path: string;
    scope: string | null;
  };
  security_advisory: {
    ghsa_id: string;
    cve_id: string | null;
    summary: string;
    severity: DependabotSeverity;
  };
  html_url: string;
  created_at: string;
}

const SEVERITY_RANK: Record<DependabotSeverity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export function dependabotSeverityFilter(minimum: MinimumSeverity): DependabotSeverity[] {
  if (minimum === 'all') return ['low', 'medium', 'high', 'critical'];
  const rank = SEVERITY_RANK[minimum];
  return (Object.keys(SEVERITY_RANK) as DependabotSeverity[]).filter((s) => SEVERITY_RANK[s] >= rank);
}

export function dependabotAlertItems(alerts: GitHubDependabotAlert[], maxItems: number): FeedRecord[] {
  return [...alerts]
    .sort(
      (l, r) =>
        SEVERITY_RANK[r.security_advisory.severity] - SEVERITY_RANK[l.security_advisory.severity] ||
        Date.parse(l.created_at) - Date.parse(r.created_at),
    )
    .slice(0, Math.max(1, maxItems))
    .map((alert) => ({
      id: String(alert.number),
      title: alert.security_advisory.summary,
      url: alert.html_url,
      subtitle: `${alert.dependency.package.name} · ${alert.dependency.package.ecosystem} · ${alert.dependency.manifest_path}`,
      badge: alert.security_advisory.severity,
      tone:
        alert.security_advisory.severity === 'critical' || alert.security_advisory.severity === 'high'
          ? 'danger'
          : alert.security_advisory.severity === 'medium'
            ? 'warning'
            : 'neutral',
      timestamp: Date.parse(alert.created_at) || undefined,
    }));
}

// ---- Traffic ----

export interface GitHubTrafficPoint {
  timestamp: string;
  count: number;
  uniques: number;
}

export function trafficCountDelta(points: GitHubTrafficPoint[], windowDays = 7): number | null {
  const ordered = [...points].sort((l, r) => Date.parse(l.timestamp) - Date.parse(r.timestamp));
  const window = Math.max(1, Math.floor(windowDays));
  if (ordered.length < window * 2) return null;
  const recent = ordered.slice(-window).reduce((sum, p) => sum + Math.max(0, p.count), 0);
  const previous = ordered.slice(-window * 2, -window).reduce((sum, p) => sum + Math.max(0, p.count), 0);
  if (previous === 0) return recent === 0 ? 0 : null;
  return ((recent - previous) / previous) * 100;
}

export function trafficTrendLabel(delta: number | null): string {
  if (delta === null) return 'Trend pending';
  if (Math.abs(delta) < 0.5) return 'Steady';
  return `${delta > 0 ? '↑' : '↓'} ${Math.round(Math.abs(delta))}%`;
}

// ---- Streams ----

const repoField = {
  key: 'repository',
  label: 'Repository',
  type: 'text' as const,
  required: true,
  placeholder: 'owner/repo',
};

const githubStreams: StreamDefinition[] = [
  {
    id: 'repo-stars',
    name: 'Repository stars',
    description: 'Stargazer count for any public or private GitHub repository.',
    facets: ['metric'],
    configFields: [repoField],
    defaultConfig: { repository: '' },
    defaultName: (config, conn) => {
      const r = parseGitHubRepo(config.repository);
      const base = r ? `${r.repo} stars` : 'GitHub stars';
      return conn ? `${conn.name}: ${base}` : base;
    },
    defaultPollMinutes: 60,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const data = await githubApi<{ stargazers_count: number; forks_count?: number; open_issues_count?: number }>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`,
          { token },
        );
        return {
          fetchedAt: Date.now(),
          metric: { value: data.stargazers_count, direction: 'up-good' },
          metrics: {
            ...(typeof data.forks_count === 'number' ? { forks: { value: data.forks_count, direction: 'up-good' } } : {}),
            ...(typeof data.open_issues_count === 'number'
              ? { openIssues: { value: data.open_issues_count, direction: 'neutral' } }
              : {}),
          },
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
    subMetrics: [
      { key: 'forks', label: 'Forks', direction: 'up-good' },
      { key: 'openIssues', label: 'Open issues', direction: 'neutral' },
    ],
  },
  {
    id: 'review-queue',
    name: 'Review queue',
    description: 'Open pull requests waiting for your review, plus queue count over time.',
    facets: ['feed', 'metric'],
    quickAddDefault: true,
    configFields: [{ key: 'maxItems', label: 'Max PRs per poll', type: 'number', min: 1, max: 20, step: 1 }],
    defaultConfig: { maxItems: 10 },
    defaultName: (_config, conn) => (conn ? `${conn.name}: Review queue` : 'GitHub review queue'),
    defaultPollMinutes: 15,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 10));
      try {
        const token = await getSecret();
        const query = new URLSearchParams({
          q: 'is:pr is:open review-requested:@me archived:false',
          sort: 'created',
          order: 'asc',
          per_page: String(maxItems),
        });
        const data = await githubApi<{ total_count: number; items: GitHubSearchIssue[] }>(
          `/search/issues?${query}`,
          { token, requiresAuth: true },
        );
        return {
          fetchedAt: Date.now(),
          metric: { value: data.total_count, direction: 'down-good' },
          feed: reviewFeedItems(data.items, maxItems),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'my-prs',
    name: 'My open PRs',
    description: 'Your open PRs with review-wait & size signals, plus weekly merge count.',
    facets: ['feed', 'metric'],
    subMetrics: [{ key: 'mergedThisWeek', label: 'Merged this week', direction: 'up-good' }],
    configFields: [
      { key: 'maxItems', label: 'Max PRs per poll', type: 'number', min: 1, max: 10, step: 1 },
      { key: 'sizeThreshold', label: 'Large PR threshold (lines)', type: 'number', min: 50, max: 10000, step: 50 },
      { key: 'reviewWarningHours', label: 'Review wait warning (hours)', type: 'number', min: 1, max: 336, step: 1 },
    ],
    defaultConfig: { maxItems: 6, sizeThreshold: 500, reviewWarningHours: 24 },
    defaultName: (_config, conn) => (conn ? `${conn.name}: My PRs` : 'My GitHub PRs'),
    defaultPollMinutes: 15,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const maxItems = Math.min(10, Math.max(1, Number(stream.config.maxItems) || 6));
      const warningHours = Number(stream.config.reviewWarningHours) || 24;
      const sizeThreshold = Number(stream.config.sizeThreshold) || 500;
      const weekStart = startOfWeekDate();
      try {
        const token = await getSecret();
        const openQ = new URLSearchParams({
          q: 'is:pr is:open author:@me archived:false',
          sort: 'created',
          order: 'asc',
          per_page: String(Math.min(20, maxItems * 2)),
        });
        const mergedQ = new URLSearchParams({
          q: `is:pr is:merged author:@me merged:>=${weekStart}`,
          per_page: '1',
        });
        const [open, merged] = await Promise.all([
          githubApi<{ total_count: number; items: GitHubSearchIssue[] }>(`/search/issues?${openQ}`, { token, requiresAuth: true }),
          githubApi<{ total_count: number }>(`/search/issues?${mergedQ}`, { token, requiresAuth: true }),
        ]);
        const detailed = await Promise.all(
          open.items.slice(0, maxItems).map(async (item): Promise<MyPullRequest> => {
            const repository = item.repository_url.split('/').slice(-2).join('/');
            const [owner, repo] = repository.split('/');
            const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${item.number}`;
            const [pull, reviews] = await Promise.all([
              githubApi<{ additions: number; deletions: number; draft: boolean; created_at: string }>(base, { token, requiresAuth: true }),
              githubApi<{ submitted_at?: string }[]>(`${base}/reviews?per_page=100`, { token, requiresAuth: true }),
            ]);
            const firstReviewAt = reviews.map((r) => r.submitted_at).filter((s): s is string => !!s).sort()[0];
            return {
              id: String(item.id),
              number: item.number,
              title: item.title,
              url: item.html_url,
              repository,
              isDraft: pull.draft,
              createdAt: pull.created_at || item.created_at,
              additions: pull.additions,
              deletions: pull.deletions,
              firstReviewAt,
            };
          }),
        );
        const prioritized = prioritizePullRequests(detailed);
        const feed: FeedRecord[] = prioritized.map((pr) => {
          const rev = reviewSignal(pr, warningHours);
          const sz = prSizeSignal(pr, sizeThreshold);
          return {
            id: pr.id,
            title: pr.title,
            url: pr.url,
            subtitle: `${pr.repository} · #${pr.number} · +${pr.additions} −${pr.deletions}${sz ? ` · ${sz.label}` : ''}`,
            badge: rev.label,
            tone: rev.tone,
            timestamp: Date.parse(pr.createdAt) || undefined,
          };
        });
        return {
          fetchedAt: Date.now(),
          metric: { value: open.total_count, direction: 'neutral' },
          metrics: { mergedThisWeek: { value: merged.total_count, direction: 'up-good' } },
          feed,
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'branch-health',
    name: 'Branch health',
    description: 'Passing, running, or failing check-run signal for a branch.',
    facets: ['status'],
    configFields: [
      repoField,
      { key: 'branch', label: 'Branch', type: 'text', required: true, placeholder: 'main' },
    ],
    defaultConfig: { repository: '', branch: 'main' },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      const b = String(config.branch || 'main');
      return r ? `${r.repo} (${b})` : 'Branch health';
    },
    defaultPollMinutes: 10,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      const branch = String(stream.config.branch ?? '').trim() || 'main';
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const data = await githubApi<{ total_count: number; check_runs: GitHubCheckRun[] }>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/commits/${encodeURIComponent(branch)}/check-runs?filter=latest&per_page=100`,
          { token },
        );
        const health = branchHealth(data.check_runs);
        const stateMap: Record<BranchHealthState, { state: SemanticTone; label: string; detail: string }> = {
          passing: { state: 'good', label: 'Passing', detail: `${branch} · ${data.total_count} check${data.total_count === 1 ? '' : 's'} passed` },
          running: { state: 'warning', label: 'Running', detail: `${branch} · ${health.pending.length} in progress` },
          failing: { state: 'danger', label: 'Failing', detail: `${branch} · ${health.failing.length} failed` },
          unknown: { state: 'neutral', label: 'No checks', detail: `${branch} · no check runs` },
        };
        const mapped = stateMap[health.state];
        const url =
          health.failing[0]?.html_url ??
          health.pending[0]?.html_url ??
          data.check_runs[0]?.html_url ??
          `https://github.com/${repo.fullName}/actions?query=branch%3A${encodeURIComponent(branch)}`;
        return {
          fetchedAt: Date.now(),
          status: { state: mapped.state, label: mapped.label, detail: mapped.detail, url },
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'milestone',
    name: 'Milestone progress',
    description: 'Completion percentage and due-date urgency for a repository milestone.',
    facets: ['progress', 'metric'],
    configFields: [
      repoField,
      { key: 'milestoneNumber', label: 'Milestone number (blank = next open)', type: 'number', min: 1, step: 1 },
    ],
    defaultConfig: { repository: '', milestoneNumber: '' },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} milestone` : 'GitHub milestone';
    },
    defaultPollMinutes: 30,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const num = Number(stream.config.milestoneNumber);
        let milestone: GitHubMilestoneResponse | undefined;
        if (Number.isInteger(num) && num > 0) {
          milestone = await githubApi<GitHubMilestoneResponse>(
            `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/milestones/${num}`,
            { token },
          );
        } else {
          const list = await githubApi<GitHubMilestoneResponse[]>(
            `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/milestones?state=open&sort=due_on&direction=asc&per_page=1`,
            { token },
          );
          milestone = list[0];
        }
        if (!milestone) {
          return { fetchedAt: Date.now(), error: 'No open milestones found in this repository', errorCode: 'parse' };
        }
        const sig = milestoneSignal(milestone.open_issues, milestone.closed_issues, milestone.due_on);
        return {
          fetchedAt: Date.now(),
          metric: { value: sig.progress, unit: '%', direction: 'up-good' },
          progress: {
            completed: milestone.closed_issues,
            total: milestone.open_issues + milestone.closed_issues,
            percent: sig.progress,
            label: `${repo.repo}: ${milestone.title}`,
            dueLabel: sig.dueLabel,
            tone: sig.tone,
            url: milestone.html_url,
          },
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'actions-failures',
    name: 'Actions failures',
    description: 'Failed GitHub Actions workflow runs in a recent time window.',
    facets: ['feed', 'metric'],
    configFields: [
      repoField,
      { key: 'branch', label: 'Branch (optional)', type: 'text', placeholder: 'main' },
      { key: 'windowHours', label: 'Look back (hours)', type: 'number', min: 1, max: 168, step: 1 },
      { key: 'maxItems', label: 'Max failures', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', branch: '', windowHours: 24, maxItems: 6 },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} CI failures` : 'Actions failures';
    },
    defaultPollMinutes: 15,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      const windowHours = Math.min(168, Math.max(1, Number(stream.config.windowHours) || 24));
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      const query = new URLSearchParams({
        status: 'failure',
        created: `>=${failureWindowStart(windowHours)}`,
        per_page: String(maxItems),
      });
      const branch = String(stream.config.branch ?? '').trim();
      if (branch) query.set('branch', branch);
      try {
        const token = await getSecret();
        const data = await githubApi<{ total_count: number; workflow_runs: GitHubWorkflowRun[] }>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/actions/runs?${query}`,
          { token },
        );
        return {
          fetchedAt: Date.now(),
          metric: { value: data.total_count, direction: 'down-good' },
          feed: workflowFailureItems(data.workflow_runs, maxItems),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'issue-triage',
    name: 'Issue triage',
    description: 'Oldest unassigned open issues plus unassigned & total open counts.',
    facets: ['feed', 'metric'],
    subMetrics: [{ key: 'openTotal', label: 'Total open issues', direction: 'neutral' }],
    configFields: [
      repoField,
      { key: 'maxItems', label: 'Max issues', type: 'number', min: 1, max: 20, step: 1 },
      { key: 'alertThreshold', label: 'Alert threshold', type: 'number', min: 1, max: 10000, step: 1 },
    ],
    defaultConfig: { repository: '', maxItems: 6, alertThreshold: 5 },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} triage` : 'Issue triage';
    },
    defaultPollMinutes: 30,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      try {
        const token = await getSecret();
        const makePath = (q: string, per: number) =>
          `/search/issues?${new URLSearchParams({ q, sort: 'created', order: 'asc', per_page: String(per) })}`;
        const openQ = `repo:${repo.fullName} is:issue is:open`;
        const [open, unassigned] = await Promise.all([
          githubApi<{ total_count: number }>(makePath(openQ, 1), { token }),
          githubApi<{ total_count: number; items: GitHubTriageIssue[] }>(makePath(`${openQ} no:assignee`, maxItems), { token }),
        ]);
        return {
          fetchedAt: Date.now(),
          metric: { value: unassigned.total_count, direction: 'down-good' },
          metrics: { openTotal: { value: open.total_count, direction: 'neutral' } },
          feed: unassignedIssueItems(unassigned.items, maxItems),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'release-downloads',
    name: 'Release downloads',
    description: 'Latest release total downloads and per-asset download counts.',
    facets: ['metric', 'feed'],
    configFields: [
      repoField,
      {
        key: 'releaseChannel',
        label: 'Release channel',
        type: 'select',
        options: [
          { value: 'stable', label: 'Stable releases' },
          { value: 'prerelease', label: 'Include prereleases' },
        ],
      },
      { key: 'maxItems', label: 'Max assets', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', releaseChannel: 'stable', maxItems: 6 },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} downloads` : 'Release downloads';
    },
    defaultPollMinutes: 60,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      const channel = stream.config.releaseChannel === 'prerelease' ? 'prerelease' : 'stable';
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      try {
        const token = await getSecret();
        const releases = await githubApi<GitHubRelease[]>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/releases?per_page=50`,
          { token },
        );
        const rel = selectRelease(releases, channel);
        if (!rel) return { fetchedAt: Date.now(), metric: { value: 0, direction: 'up-good' }, feed: [] };
        return {
          fetchedAt: Date.now(),
          metric: { value: releaseDownloadTotal(rel.assets), direction: 'up-good' },
          feed: releaseAssetItems(rel.assets, maxItems),
          meta: { tagName: rel.tag_name, releaseUrl: rel.html_url },
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'first-time-contributors',
    name: 'First-time contributors',
    description: 'Open PRs from first-time repository contributors, oldest first.',
    facets: ['feed', 'metric'],
    configFields: [
      repoField,
      {
        key: 'includeDrafts',
        label: 'Draft PRs',
        type: 'select',
        options: [
          { value: 'no', label: 'Ready PRs only' },
          { value: 'yes', label: 'Include drafts' },
        ],
      },
      { key: 'maxItems', label: 'Max PRs', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', includeDrafts: 'no', maxItems: 6 },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} first-timers` : 'First-time contributors';
    },
    defaultPollMinutes: 30,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      const includeDrafts = stream.config.includeDrafts === 'yes';
      try {
        const token = await getSecret();
        const pulls = await githubApi<GitHubContributorPullRequest[]>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/pulls?state=open&sort=created&direction=asc&per_page=100`,
          { token },
        );
        const filtered = firstTimeContributorPullRequests(pulls, includeDrafts);
        return {
          fetchedAt: Date.now(),
          metric: { value: filtered.length, direction: 'neutral' },
          feed: contributorPullRequestItems(filtered, maxItems),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'cycle-time',
    name: 'PR cycle time',
    description: 'Average PR opening-to-merge time (hours) with median, P90, and slowest PRs.',
    facets: ['metric', 'feed'],
    subMetrics: [
      { key: 'medianHours', label: 'Median (h)', unit: 'h', decimals: 1, direction: 'down-good' },
      { key: 'p90Hours', label: 'P90 (h)', unit: 'h', decimals: 1, direction: 'down-good' },
      { key: 'mergedCount', label: 'Merged PRs', decimals: 0, direction: 'up-good' },
    ],
    configFields: [
      repoField,
      { key: 'windowDays', label: 'Look back (days)', type: 'number', min: 1, max: 365, step: 1 },
      { key: 'warningHours', label: 'Warning threshold (hours)', type: 'number', min: 1, max: 8760, step: 1 },
      { key: 'dangerHours', label: 'Danger threshold (hours)', type: 'number', min: 1, max: 8760, step: 1 },
      { key: 'maxItems', label: 'Slow merges to list', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', windowDays: 30, warningHours: 48, dangerHours: 96, maxItems: 5 },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} cycle time` : 'PR cycle time';
    },
    defaultPollMinutes: 30,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      const windowDays = Math.min(365, Math.max(1, Number(stream.config.windowDays) || 30));
      const warningHours = Math.max(1, Number(stream.config.warningHours) || 48);
      const dangerHours = Math.max(warningHours, Number(stream.config.dangerHours) || 96);
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 5));
      const windowStart = Date.parse(cycleWindowStart(windowDays));
      try {
        const token = await getSecret();
        const batch = await githubApi<GitHubCyclePullRequest[]>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
          { token },
        );
        const merged = batch.filter((p) => p.merged_at && Date.parse(p.merged_at) >= windowStart);
        const stats = cycleTimeStats(merged, warningHours, dangerHours);
        return {
          fetchedAt: Date.now(),
          metric: {
            value: stats.averageHours,
            display: stats.count > 0 ? formatCycleDuration(stats.averageHours) : '—',
            unit: 'h',
            decimals: 1,
            direction: 'down-good',
          },
          metrics: {
            medianHours: { value: stats.medianHours, unit: 'h', decimals: 1, direction: 'down-good' },
            p90Hours: { value: stats.p90Hours, unit: 'h', decimals: 1, direction: 'down-good' },
            mergedCount: { value: stats.count, decimals: 0, direction: 'up-good' },
          },
          feed: cycleTimeItems(merged, maxItems, warningHours, dangerHours),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'notifications',
    name: 'Unread notifications',
    description: 'Unread GitHub notifications (requires classic PAT with notifications scope).',
    facets: ['feed', 'metric'],
    configFields: [
      {
        key: 'scope',
        label: 'Scope',
        type: 'select',
        options: [
          { value: 'attention', label: 'Mentions, assignments, and review requests' },
          { value: 'participating', label: 'Participating' },
          { value: 'all', label: 'All unread' },
        ],
      },
      { key: 'maxItems', label: 'Max notifications', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { scope: 'attention', maxItems: 8 },
    defaultName: (_config, conn) => (conn ? `${conn.name}: Notifications` : 'GitHub notifications'),
    defaultPollMinutes: 10,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const scope: NotificationScope =
        stream.config.scope === 'participating' || stream.config.scope === 'all' ? stream.config.scope : 'attention';
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 8));
      try {
        const token = await getSecret();
        const params = new URLSearchParams({ all: 'false', participating: scope === 'participating' ? 'true' : 'false', per_page: '100' });
        const threads = await githubApi<GitHubNotificationThread[]>(`/notifications?${params}`, {
          token,
          requiresAuth: true,
        });
        const matched = threads.filter((t) => notificationMatchesScope(t, scope));
        return {
          fetchedAt: Date.now(),
          metric: { value: matched.length, direction: 'down-good' },
          feed: notificationItems(matched, maxItems),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'dependabot-alerts',
    name: 'Dependabot alerts',
    description: 'Open security vulnerability alerts filtered by minimum severity.',
    facets: ['feed', 'metric'],
    configFields: [
      repoField,
      {
        key: 'minimumSeverity',
        label: 'Minimum severity',
        type: 'select',
        options: [
          { value: 'all', label: 'All severities' },
          { value: 'medium', label: 'Medium and above' },
          { value: 'high', label: 'High and critical' },
          { value: 'critical', label: 'Critical only' },
        ],
      },
      { key: 'maxItems', label: 'Max alerts', type: 'number', min: 1, max: 20, step: 1 },
    ],
    defaultConfig: { repository: '', minimumSeverity: 'high', maxItems: 6 },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} security alerts` : 'Dependabot alerts';
    },
    defaultPollMinutes: 30,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      const minSev = (stream.config.minimumSeverity as MinimumSeverity) || 'high';
      const maxItems = Math.min(20, Math.max(1, Number(stream.config.maxItems) || 6));
      try {
        const token = await getSecret();
        const params = new URLSearchParams({
          state: 'open',
          severity: dependabotSeverityFilter(minSev).join(','),
          per_page: '100',
        });
        const alerts = await githubApi<GitHubDependabotAlert[]>(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/dependabot/alerts?${params}`,
          { token, requiresAuth: true },
        );
        return {
          fetchedAt: Date.now(),
          metric: { value: alerts.length, direction: 'down-good' },
          feed: dependabotAlertItems(alerts, maxItems),
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
  {
    id: 'traffic',
    name: 'Repository traffic',
    description: '14-day unique visitors (plus views, clones, and unique cloners sub-metrics).',
    facets: ['metric'],
    subMetrics: [
      { key: 'views', label: 'Page views (14d)', direction: 'up-good' },
      { key: 'cloners', label: 'Unique cloners (14d)', direction: 'up-good' },
      { key: 'clones', label: 'Clones (14d)', direction: 'up-good' },
    ],
    configFields: [repoField],
    defaultConfig: { repository: '' },
    defaultName: (config) => {
      const r = parseGitHubRepo(config.repository);
      return r ? `${r.repo} traffic` : 'Repository traffic';
    },
    defaultPollMinutes: 60,
    fetch: async ({ stream, getSecret }): Promise<StreamFetchResult> => {
      const repo = parseGitHubRepo(stream.config.repository);
      if (!repo) return { fetchedAt: Date.now(), error: 'Enter a repository as owner/repo', errorCode: 'parse' };
      try {
        const token = await getSecret();
        const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/traffic`;
        const [views, clones] = await Promise.all([
          githubApi<{ count: number; uniques: number; views: GitHubTrafficPoint[] }>(`${base}/views?per=day`, { token, requiresAuth: true }),
          githubApi<{ count: number; uniques: number; clones: GitHubTrafficPoint[] }>(`${base}/clones?per=day`, { token, requiresAuth: true }),
        ]);
        return {
          fetchedAt: Date.now(),
          metric: { value: views.uniques, direction: 'up-good' },
          metrics: {
            views: { value: views.count, direction: 'up-good' },
            cloners: { value: clones.uniques, direction: 'up-good' },
            clones: { value: clones.count, direction: 'up-good' },
          },
          meta: {
            viewsDelta: trafficCountDelta(views.views),
            clonesDelta: trafficCountDelta(clones.clones),
          },
        };
      } catch (err) {
        return githubErrorResult(err);
      }
    },
  },
];

export const githubConnector: ConnectorDefinition = {
  id: 'github',
  name: 'GitHub',
  category: 'developer',
  description: 'Stars, review queue, PRs, branch health, milestones, CI failures, triage, releases, cycle time, traffic, and alerts.',
  icon: '🐙',
  auth: {
    kind: 'secret',
    secretLabel: 'GitHub personal access token (optional for public repos)',
    placeholder: 'github_pat_… or ghp_…',
    required: false,
    help: 'Add separate GitHub connections for Work, Personal, or Classic Notifications tokens. Fine-grained read-only tokens recommended.',
  },
  configFields: [],
  defaultConfig: {},
  permissionOrigins: () => [`${API_ROOT}/*`],
  testConnection: async ({ getSecret }) => {
    const token = await getSecret();
    if (!token) return { ok: true, detail: 'Public access (no token saved)' };
    try {
      const user = await githubApi<{ login: string }>('/user', { token, requiresAuth: true });
      return { ok: true, detail: `Signed in as @${user.login}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  },
  streams: githubStreams,
};
