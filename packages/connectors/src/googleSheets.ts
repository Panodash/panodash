import type { ConnectorDefinition, Direction, StreamFetchResult } from '@panodash/widget-sdk';
import {
  connectGoogleOwnApp,
  GOOGLE_DEFAULT_CONNECTION_CONFIG,
  GOOGLE_GROUP,
  googleConnectionConfigFields,
  googleErrorResult,
  googleFetchJson,
  googleSetupNote,
  type GoogleServiceSpec,
} from './googleShared';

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

export const googleSheetsConnector: ConnectorDefinition = {
  id: 'google-sheets',
  name: 'Google Sheets',
  category: 'google',
  group: GOOGLE_GROUP,
  description: 'Track custom numbers from any cell in a Google Sheet.',
  icon: '📊',
  auth: {
    kind: 'oauth-confidential',
    bridgeProviderId: GOOGLE_SHEETS_SPEC.providerId,
    setupNote: () => googleSetupNote('Google Sheets API'),
    connectOwnApp: (conn, creds) => connectGoogleOwnApp(conn, creds, GOOGLE_SHEETS_SPEC),
  },
  configFields: googleConnectionConfigFields(),
  defaultConfig: { ...GOOGLE_DEFAULT_CONNECTION_CONFIG },
  permissionOrigins: () => [...GOOGLE_SHEETS_SPEC.permissionOrigins],
  streams: [
    {
      id: 'cell-metric',
      name: 'Spreadsheet cell',
      description: 'Read a numeric or text value from a single cell or top-left of a range.',
      facets: ['metric'],
      configFields: [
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
          help: 'Reads the top-left cell of the range. Numeric values record time-series history.',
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
      ],
      defaultConfig: {
        spreadsheet: '',
        range: 'Sheet1!A1',
        unit: '',
        decimals: '',
        direction: 'neutral',
      },
      defaultName: (config) => {
        const range = String(config.range ?? '').trim();
        return range ? `Sheet (${range})` : 'Google Sheets cell';
      },
      defaultPollMinutes: 15,
      fetch: async ({ stream, connection }): Promise<StreamFetchResult> => {
        const spreadsheetId = parseSpreadsheetId(stream.config.spreadsheet);
        if (!spreadsheetId) {
          return {
            fetchedAt: Date.now(),
            error: 'Enter a valid Google Sheets URL or spreadsheet ID',
            errorCode: 'parse',
          };
        }
        const range = String(stream.config.range ?? '').trim() || 'A1';
        const url =
          `${API_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}` +
          '?valueRenderOption=UNFORMATTED_VALUE';
        try {
          const json = await googleFetchJson<{ values?: unknown[][] }>(
            connection,
            GOOGLE_SHEETS_SPEC,
            url,
          );
          const parsed = extractSheetMetric(json.values);
          if (!parsed) {
            return { fetchedAt: Date.now(), error: `Cell ${range} is empty`, errorCode: 'parse' };
          }
          const rawDecimals = stream.config.decimals;
          const decimals =
            rawDecimals !== '' && rawDecimals !== undefined && Number.isFinite(Number(rawDecimals))
              ? Math.max(0, Math.min(4, Math.round(Number(rawDecimals))))
              : undefined;
          const unit = String(stream.config.unit ?? '').trim() || undefined;
          const direction = (stream.config.direction as Direction) ?? 'neutral';
          return {
            fetchedAt: Date.now(),
            metric:
              parsed.value !== undefined
                ? { value: parsed.value, display: parsed.display, unit, decimals, direction }
                : { value: Number.NaN, display: parsed.display, unit, direction },
          };
        } catch (error) {
          return googleErrorResult(error);
        }
      },
    },
  ],
};
