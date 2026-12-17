import type {
  Direction,
  FetchContext,
  Snapshot,
  WidgetComponentProps,
  WidgetProvider,
} from '@panodash/widget-sdk';
import { StatTile } from '@panodash/ui/StatTile';
import { ConnectPrompt } from '@panodash/ui/ConnectPrompt';
import {
  connectGoogle,
  GOOGLE_DEFAULT_AUTH_CONFIG,
  googleAuthConfigFields,
  googleErrorSnapshot,
  googleFetchJson,
  googleSetupNote,
  resolveGoogleCredentialKey,
  type GoogleBaseConfig,
  type GoogleServiceSpec,
} from './googleShared';

interface GoogleSheetsConfig extends GoogleBaseConfig {
  spreadsheet: string;
  range: string;
  unit: string;
  decimals: number | string;
  direction: Direction;
  pollMinutes: number;
}

export const GOOGLE_SHEETS_SPEC: GoogleServiceSpec = {
  providerId: 'google-sheets',
  name: 'Google Sheets',
  scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
  permissionOrigins: ['https://sheets.googleapis.com/*'],
};

const API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

/** Accept a full Google Sheets URL or a bare spreadsheet ID. */
export function parseSpreadsheetId(raw: unknown): string | null {
  const input = String(raw ?? '').trim();
  if (!input) return null;
  const match = input.match(/\/spreadsheets\/d\/([A-Za-z0-9-_]+)/);
  if (match) return match[1];
  return /^[A-Za-z0-9-_]{10,}$/.test(input) ? input : null;
}

/** Parse a cell value from Sheets UNFORMATTED_VALUE output. */
export function extractSheetMetric(
  values: unknown[][] | undefined,
): { value?: number; display?: string } | null {
  const cell = values?.[0]?.[0];
  if (cell === undefined || cell === null || cell === '') return null;
  if (typeof cell === 'number' && Number.isFinite(cell)) return { value: cell };
  if (typeof cell === 'boolean') return { display: cell ? 'TRUE' : 'FALSE' };
  const text = String(cell).trim();
  if (!text) return null;
  const cleaned = text.replace(/^[€£¥$]\s*/, '').replace(/,/g, '').replace(/%$/, '').trim();
  const numeric = Number(cleaned);
  if (cleaned !== '' && Number.isFinite(numeric)) {
    return { value: numeric };
  }
  return { display: text };
}

async function fetchGoogleSheets(
  rawConfig: Record<string, unknown>,
  { widgetId }: FetchContext,
): Promise<Snapshot> {
  const config = rawConfig as unknown as GoogleSheetsConfig;
  const spreadsheetId = parseSpreadsheetId(config.spreadsheet);
  if (!spreadsheetId) {
    return {
      fetchedAt: Date.now(),
      error: 'Enter a valid Google Sheets URL or spreadsheet ID',
      errorCode: 'parse',
    };
  }
  const range = String(config.range ?? '').trim() || 'A1';
  const url =
    `${API_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}` +
    '?valueRenderOption=UNFORMATTED_VALUE';

  try {
    const json = await googleFetchJson<{ values?: unknown[][] }>(
      widgetId,
      rawConfig,
      GOOGLE_SHEETS_SPEC,
      url,
    );
    const parsed = extractSheetMetric(json.values);
    if (!parsed) {
      return {
        fetchedAt: Date.now(),
        error: `Cell ${range} is empty`,
        errorCode: 'parse',
      };
    }
    return { fetchedAt: Date.now(), ...parsed };
  } catch (error) {
    return googleErrorSnapshot(error);
  }
}

function GoogleSheetsWidget({ instance, snapshot, samples, refresh }: WidgetComponentProps) {
  const config = instance.config as unknown as GoogleSheetsConfig;
  if (snapshot?.errorCode === 'auth') {
    const credentialKey = resolveGoogleCredentialKey(
      instance.id,
      instance.config,
      GOOGLE_SHEETS_SPEC.providerId,
    );
    return (
      <ConnectPrompt
        service={GOOGLE_SHEETS_SPEC.name}
        onConnect={() => connectGoogle(instance, GOOGLE_SHEETS_SPEC)}
        onConnected={refresh}
        pairingFor={config.connector !== 'own-app' ? credentialKey : undefined}
      />
    );
  }
  const rawDecimals = config.decimals;
  const decimals =
    rawDecimals !== '' && rawDecimals !== undefined && Number.isFinite(Number(rawDecimals))
      ? Math.max(0, Math.min(4, Math.round(Number(rawDecimals))))
      : undefined;
  return (
    <StatTile
      value={snapshot?.value}
      display={snapshot?.display}
      unit={String(config.unit ?? '').trim() || undefined}
      decimals={decimals}
      direction={config.direction ?? 'neutral'}
      samples={samples}
      goal={instance.goal}
    />
  );
}

export const googleSheetsProvider: WidgetProvider = {
  type: 'google-sheets',
  name: 'Google Sheets',
  description: 'Track any custom metric from a Google Sheets cell (OAuth).',
  icon: '📊',
  kind: 'metric',
  auth: 'confidential',
  defaultSize: { w: 1, h: 1 },
  setupNote: () => googleSetupNote('Google Sheets API'),
  configFields: [
    ...googleAuthConfigFields('Google Sheets'),
    {
      key: 'spreadsheet',
      label: 'Spreadsheet URL or ID',
      type: 'text',
      required: true,
      placeholder: 'https://docs.google.com/spreadsheets/d/…',
    },
    {
      key: 'range',
      label: 'Cell or A1 range',
      type: 'text',
      required: true,
      placeholder: 'Sheet1!B2',
      help: 'Reads the top-left cell of the range. Numeric values record history and sparklines.',
    },
    { key: 'unit', label: 'Unit (optional)', type: 'text', placeholder: '$, %, users' },
    { key: 'decimals', label: 'Decimals (optional)', type: 'number', min: 0, max: 4, step: 1 },
    {
      key: 'direction',
      label: 'Trend color',
      type: 'select',
      options: [
        { value: 'neutral', label: 'Neutral' },
        { value: 'up-good', label: 'Higher is better' },
        { value: 'down-good', label: 'Lower is better' },
      ],
    },
    { key: 'pollMinutes', label: 'Refresh every (minutes)', type: 'number', min: 5, max: 1440, step: 5 },
  ],
  defaultConfig: {
    ...GOOGLE_DEFAULT_AUTH_CONFIG,
    spreadsheet: '',
    range: 'Sheet1!A1',
    unit: '',
    decimals: '',
    direction: 'neutral',
    pollMinutes: 15,
  },
  defaultTitle: (config) => {
    const range = String(config.range ?? '').trim();
    return range ? `Sheet (${range})` : 'Google Sheets';
  },
  pollMinutes: (config) => Math.max(5, Number(config.pollMinutes) || 15),
  permissionOrigins: () => [...GOOGLE_SHEETS_SPEC.permissionOrigins],
  fetchSnapshot: fetchGoogleSheets,
  component: GoogleSheetsWidget,
};
