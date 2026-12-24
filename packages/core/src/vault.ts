import {
  listConnectionSecretMeta,
  removeConnectionSecret,
  type ConnectionSecretMeta,
} from './connections';
import { clearTokens, listOAuthWidgetIds } from './oauth';
import { disconnectBridge, listBridgeConnections } from './bridge';

export interface StoredBridgeMeta {
  connectionId: string;
  url: string;
  provider: string;
}

export interface VaultInventory {
  secrets: ConnectionSecretMeta[];
  oauthConnectionIds: string[];
  bridgeConnections: StoredBridgeMeta[];
}

/**
 * Inspect all stored credentials across secret tokens, direct OAuth grants,
 * and auth-bridge sessions. Never returns raw secrets or session handles.
 */
export async function inspectVault(): Promise<VaultInventory> {
  const [secrets, oauthConnectionIds, bridgeRecords] = await Promise.all([
    listConnectionSecretMeta(),
    listOAuthWidgetIds(),
    listBridgeConnections(),
  ]);
  return {
    secrets,
    oauthConnectionIds,
    bridgeConnections: bridgeRecords.map((record) => ({
      connectionId: record.widgetId,
      url: record.url,
      provider: record.provider,
    })),
  };
}

/**
 * Remove every credential held for a connection (local secret, direct OAuth
 * tokens, and bridge session with upstream revocation when supported).
 */
export async function revokeConnectionCredentials(connectionId: string): Promise<void> {
  await Promise.all([
    removeConnectionSecret(connectionId),
    clearTokens(connectionId),
    disconnectBridge(connectionId),
  ]);
}
