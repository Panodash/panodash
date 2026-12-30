import { describe, expect, it } from 'vitest';
import { GOOGLE_PROVIDER_SPECS, loadProviders } from '@panodash/bridge-core/providers';
import { registerBuiltins } from '@panodash/connectors';
import { GMAIL_SPEC } from '@panodash/connectors/gmail';
import { GOOGLE_ADS_SPEC } from '@panodash/connectors/googleAds';
import { GOOGLE_ANALYTICS_SPEC } from '@panodash/connectors/googleAnalytics';
import { GOOGLE_CALENDAR_SPEC } from '@panodash/connectors/googleCalendar';
import { GOOGLE_PLAY_SPEC } from '@panodash/connectors/googlePlay';
import { GOOGLE_SEARCH_CONSOLE_SPEC } from '@panodash/connectors/googleSearchConsole';
import { GOOGLE_SHEETS_SPEC } from '@panodash/connectors/googleSheets';
import { WHOOP_SCOPES } from '@panodash/connectors/whoop';
import { WITHINGS_SCOPES } from '@panodash/connectors/withings';
import { YOUTUBE_SPEC } from '@panodash/connectors/youtube';
import { allConnectors } from '@panodash/widget-sdk/registry';

registerBuiltins();

const CONNECTOR_GOOGLE_SPECS = [
  GOOGLE_SHEETS_SPEC,
  GOOGLE_ANALYTICS_SPEC,
  GOOGLE_SEARCH_CONSOLE_SPEC,
  GOOGLE_CALENDAR_SPEC,
  GMAIL_SPEC,
  YOUTUBE_SPEC,
  GOOGLE_ADS_SPEC,
  GOOGLE_PLAY_SPEC,
];

const ALL_BRIDGE_PROVIDERS = loadProviders({
  WHOOP_CLIENT_ID: 'whoop-id',
  WHOOP_CLIENT_SECRET: 'whoop-secret',
  WITHINGS_CLIENT_ID: 'withings-id',
  WITHINGS_CLIENT_SECRET: 'withings-secret',
  GOOGLE_CLIENT_ID: 'google-id',
  GOOGLE_CLIENT_SECRET: 'google-secret',
  GMAIL_CLIENT_ID: 'gmail-id',
  GMAIL_CLIENT_SECRET: 'gmail-secret',
});

function authUrlParams(providerId: string): URLSearchParams {
  const provider = ALL_BRIDGE_PROVIDERS.get(providerId);
  if (!provider) throw new Error(`Missing bridge provider: ${providerId}`);
  const url = new URL(
    provider.buildAuthUrl({
      redirectUri: 'https://bridge.example/callback',
      state: 'test-state',
    }),
  );
  return url.searchParams;
}

describe('OAuth provider & scope contract (@panodash/connectors <-> @panodash/bridge-core)', () => {
  it('keeps bridged connector IDs and bridge-core providers in exact 1-to-1 sync', () => {
    const connectorBridgeIds = allConnectors()
      .map((c) => (c.auth.kind === 'oauth-confidential' ? c.auth.bridgeProviderId : undefined))
      .filter((id): id is string => Boolean(id))
      .sort();

    const bridgeProviderIds = [...ALL_BRIDGE_PROVIDERS.keys()].sort();
    expect(connectorBridgeIds).toEqual(bridgeProviderIds);
  });

  it('keeps every Google connector providerId and OAuth scope identical to bridge-core', () => {
    const bridgeById = new Map(GOOGLE_PROVIDER_SPECS.map((s) => [s.id, s]));
    expect(CONNECTOR_GOOGLE_SPECS.map((s) => s.providerId).sort()).toEqual(
      GOOGLE_PROVIDER_SPECS.map((s) => s.id).sort(),
    );

    for (const spec of CONNECTOR_GOOGLE_SPECS) {
      const bridgeSpec = bridgeById.get(spec.providerId);
      expect(bridgeSpec, `bridge spec missing for ${spec.providerId}`).toBeDefined();
      expect(bridgeSpec?.scope).toBe(spec.scope);

      const params = authUrlParams(spec.providerId);
      expect(params.get('scope')).toBe(spec.scope);
      expect(params.get('include_granted_scopes')).toBe('false');
    }
  });

  it('keeps WHOOP and Withings OAuth scopes identical between own-app connectors and bridge-core', () => {
    expect(authUrlParams('whoop').get('scope')).toBe(WHOOP_SCOPES);
    expect(authUrlParams('withings').get('scope')).toBe(WITHINGS_SCOPES);
  });
});
