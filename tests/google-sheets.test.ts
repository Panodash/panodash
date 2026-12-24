import { describe, expect, it } from 'vitest';
import { extractSheetMetric, parseSpreadsheetId } from '@panodash/connectors/googleSheets';
import { GOOGLE_GROUP } from '@panodash/connectors/googleShared';
import { googleSheetsConnector } from '@panodash/connectors/googleSheets';

describe('parseSpreadsheetId', () => {
  it('extracts spreadsheet ids from full Google Sheets URLs', () => {
    expect(
      parseSpreadsheetId('https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0'),
    ).toBe('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');
  });

  it('accepts bare spreadsheet ids and rejects invalid strings', () => {
    expect(parseSpreadsheetId('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms')).toBe(
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
    );
    expect(parseSpreadsheetId('')).toBeNull();
    expect(parseSpreadsheetId('short')).toBeNull();
    expect(parseSpreadsheetId('https://example.com/not-a-sheet')).toBeNull();
  });
});

describe('extractSheetMetric', () => {
  it('reads numeric values directly and parses formatted numeric strings', () => {
    expect(extractSheetMetric([[14250.5]])).toEqual({ value: 14250.5 });
    expect(extractSheetMetric([['$1,234.50']])).toEqual({ value: 1234.5 });
    expect(extractSheetMetric([['42.5%']])).toEqual({ value: 42.5 });
  });

  it('falls back to display text for non-numeric cells and returns null for empty cells', () => {
    expect(extractSheetMetric([['Healthy']])).toEqual({ display: 'Healthy' });
    expect(extractSheetMetric([[true]])).toEqual({ display: 'TRUE' });
    expect(extractSheetMetric([['']])).toBeNull();
    expect(extractSheetMetric([])).toBeNull();
    expect(extractSheetMetric(undefined)).toBeNull();
  });
});

describe('Google Sheets connector metadata', () => {
  it('belongs to the visual Google group while keeping its own bridge provider scope', () => {
    expect(googleSheetsConnector.group).toEqual(GOOGLE_GROUP);
    expect(googleSheetsConnector.auth.kind).toBe('oauth-confidential');
    if (googleSheetsConnector.auth.kind === 'oauth-confidential') {
      expect(googleSheetsConnector.auth.bridgeProviderId).toBe('google-sheets');
    }
  });
});
