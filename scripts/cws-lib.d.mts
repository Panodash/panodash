export interface CwsDistributionChannel {
  deployPercentage?: number;
  crxVersion?: string;
}

export interface CwsRevisionStatus {
  state?: string;
  distributionChannels?: CwsDistributionChannel[];
}

export interface CwsItemStatus {
  name?: string;
  itemId?: string;
  publishedItemRevisionStatus?: CwsRevisionStatus;
  submittedItemRevisionStatus?: CwsRevisionStatus;
  lastAsyncUploadState?: string;
  takenDown?: boolean;
  warned?: boolean;
}

export interface PublishToCwsOptions {
  publisherId: string;
  itemId: string;
  accessToken: string;
  zipBytes: Uint8Array;
  version: string;
  publish?: boolean;
  dryRun?: boolean;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export interface PublishToCwsResult {
  outcome: 'skipped' | 'dry-run' | 'uploaded' | 'submitted';
  reason?: 'already-published' | 'already-submitted';
  version: string;
  state: string;
  publish?: boolean;
  status: CwsItemStatus;
  uploadResult?: Record<string, unknown>;
  publishResult?: Record<string, unknown>;
}

export function validateItemConfig(config: {
  publisherId?: string;
  itemId?: string;
  version?: string;
}): void;

export function extractChannelVersions(revisionStatus?: CwsRevisionStatus): string[];

export function formatCwsError(status: number, bodyText: string): string;

export function publishToChromeWebStore(
  options: PublishToCwsOptions,
): Promise<PublishToCwsResult>;
