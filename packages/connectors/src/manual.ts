import type { ConnectorDefinition } from '@panodash/widget-sdk';

export const manualConnector: ConnectorDefinition = {
  id: 'manual',
  name: 'Manual / CSV',
  category: 'general',
  description: 'Local time series logged by hand or imported from CSV — composable with any API stream.',
  icon: '✏️',
  auth: { kind: 'none' },
  configFields: [],
  defaultConfig: {},
  streams: [
    {
      id: 'manual-metric',
      name: 'Manual metric',
      description: 'Log values by hand or import CSV history; reference it in charts, scorecards, and formulas.',
      facets: ['metric'],
      configFields: [
        { key: 'unit', label: 'Unit (optional)', type: 'text', placeholder: 'ms, kg, pages…' },
        { key: 'decimals', label: 'Decimal places', type: 'number', min: 0, max: 4, step: 1 },
        {
          key: 'direction',
          label: 'A rising number is…',
          type: 'select',
          options: [
            { value: 'up-good', label: 'Good news' },
            { value: 'down-good', label: 'Bad news' },
            { value: 'neutral', label: 'Neutral' },
          ],
        },
      ],
      defaultConfig: { unit: '', decimals: 0, direction: 'up-good' },
      defaultName: () => 'Manual metric',
      defaultPollMinutes: 0,
    },
  ],
};
