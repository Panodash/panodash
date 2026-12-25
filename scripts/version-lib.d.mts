export type ReleaseLine = 'product' | 'bridge-core';
export type ReleaseLevel = 'patch' | 'minor' | 'major';

export const TRACKED_FILES: readonly string[];

export function bumpVersion(current: string, level: ReleaseLevel): string;
export function releaseDate(now?: Date): string;
export function tagMatchesProduct(tag: string, productVersion: string): boolean;
export function tagMatchesBridgeCore(tag: string, coreVersion: string): boolean;
export function collectProblems(files: Record<string, string>): string[];
export function releaseChangelog(markdown: string, line: ReleaseLine, nextVersion: string, date: string): string;
export function extractReleaseNotes(markdown: string, line: ReleaseLine, version: string): string;
export function setPackageVersion(jsonText: string, version: string): string;
export function setLockfilePackageVersion(lockText: string, dir: string, version: string): string;
export function applyRelease(
  files: Record<string, string>,
  line: ReleaseLine,
  level: ReleaseLevel,
  date: string,
): { version: string; files: Record<string, string> };
