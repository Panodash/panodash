import { storageGet, storageKeys, storageRemove, storageSet } from './storage';

interface StoredSecret {
  secret: string;
  updatedAt: number;
}

const PREFIX = 'secret:';

/** What management surfaces are allowed to see about a saved secret: enough
 *  to recognise which token is stored, never enough to reuse it. */
export interface ConnectionSecretMeta {
  connectionId: string;
  updatedAt: number;
  /** Masked tail, e.g. '••••4f21'. Short secrets are masked entirely. */
  hint: string;
}

function secretKey(connectionId: string): string {
  return `${PREFIX}${connectionId}`;
}

/** Mask a secret down to a recognisable tail. Pure — unit tested. */
export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

export async function getConnectionSecret(connectionId: string): Promise<string | undefined> {
  const entry = await storageGet<StoredSecret>(secretKey(connectionId));
  const secret = entry?.secret.trim();
  return secret || undefined;
}

export async function hasConnectionSecret(connectionId: string): Promise<boolean> {
  return !!(await getConnectionSecret(connectionId));
}

export async function getConnectionSecretMeta(
  connectionId: string,
): Promise<ConnectionSecretMeta | undefined> {
  const entry = await storageGet<StoredSecret>(secretKey(connectionId));
  const secret = entry?.secret.trim();
  if (!secret) return undefined;
  return { connectionId, updatedAt: entry!.updatedAt, hint: maskSecret(secret) };
}

/** Metadata for every saved secret, including orphans whose connection was removed. */
export async function listConnectionSecretMeta(): Promise<ConnectionSecretMeta[]> {
  const keys = await storageKeys(PREFIX);
  const entries = await Promise.all(
    keys.map((key) => getConnectionSecretMeta(key.slice(PREFIX.length))),
  );
  return entries
    .filter((entry): entry is ConnectionSecretMeta => !!entry)
    .sort((a, b) => a.connectionId.localeCompare(b.connectionId));
}

export async function saveConnectionSecret(connectionId: string, secret: string): Promise<void> {
  const trimmed = secret.trim();
  if (!trimmed) throw new Error('Connection secret cannot be empty');
  await storageSet(secretKey(connectionId), {
    secret: trimmed,
    updatedAt: Date.now(),
  } satisfies StoredSecret);
}

export async function removeConnectionSecret(connectionId: string): Promise<void> {
  await storageRemove(secretKey(connectionId));
}
