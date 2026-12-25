import type { ConnectorDefinition, StreamFetchResult } from '@panodash/widget-sdk';
import { fetchWithTimeout } from '@panodash/core/http';
import { storageGet, storageSet } from '@panodash/core/storage';

export interface WeatherMeta {
  code: number;
  hi: number;
  lo: number;
  wind: number;
  windUnit: string;
  humidity: number;
  place: string;
  [key: string]: unknown;
}

/** WMO weather interpretation codes → label + glyph. */
export function describeWmo(code: number): { label: string; emoji: string } {
  if (code === 0) return { label: 'Clear', emoji: '☀️' };
  if (code === 1) return { label: 'Mostly clear', emoji: '🌤️' };
  if (code === 2) return { label: 'Partly cloudy', emoji: '⛅' };
  if (code === 3) return { label: 'Overcast', emoji: '☁️' };
  if (code === 45 || code === 48) return { label: 'Fog', emoji: '🌫️' };
  if (code >= 51 && code <= 57) return { label: 'Drizzle', emoji: '🌦️' };
  if (code >= 61 && code <= 67) return { label: 'Rain', emoji: '🌧️' };
  if (code >= 71 && code <= 77) return { label: 'Snow', emoji: '🌨️' };
  if (code >= 80 && code <= 82) return { label: 'Showers', emoji: '🌦️' };
  if (code >= 85 && code <= 86) return { label: 'Snow showers', emoji: '🌨️' };
  if (code === 95) return { label: 'Thunderstorm', emoji: '⛈️' };
  if (code === 96 || code === 99) return { label: 'Thunderstorm, hail', emoji: '⛈️' };
  return { label: 'Weather', emoji: '🌡️' };
}

interface Place {
  lat: number;
  lon: number;
  label: string;
}

async function geocode(name: string, fetchFn: typeof fetch = fetchWithTimeout): Promise<Place> {
  const key = `geocode:${name.trim().toLowerCase()}`;
  const cached = await storageGet<Place>(key);
  if (cached) return cached;
  const params = new URLSearchParams({ name: name.trim(), count: '1', language: 'en', format: 'json' });
  const res = await fetchFn(`https://geocoding-api.open-meteo.com/v1/search?${params}`);
  if (!res.ok) throw new Error(`Geocoding failed (HTTP ${res.status})`);
  const json = (await res.json()) as {
    results?: { latitude: number; longitude: number; name: string; admin1?: string; country?: string }[];
  };
  const hit = json.results?.[0];
  if (!hit) throw new Error(`Couldn't find “${name.trim()}”`);
  const parts = [hit.name, hit.admin1 ?? hit.country].filter(
    (p): p is string => typeof p === 'string' && p.length > 0,
  );
  const place: Place = {
    lat: hit.latitude,
    lon: hit.longitude,
    label: [...new Set(parts)].join(', '),
  };
  await storageSet(key, place);
  return place;
}

export const openMeteoConnector: ConnectorDefinition = {
  id: 'open-meteo',
  name: 'Open-Meteo Weather',
  category: 'general',
  description: 'Keyless current weather, temperature history, and humidity via Open-Meteo.',
  icon: '⛅',
  auth: { kind: 'none' },
  configFields: [],
  defaultConfig: {},
  streams: [
    {
      id: 'weather',
      name: 'Local weather',
      description: 'Temperature (with humidity & wind sub-metrics) for any city.',
      facets: ['metric'],
      subMetrics: [
        { key: 'humidity', label: 'Humidity', unit: '%', decimals: 0, direction: 'neutral' },
        { key: 'wind', label: 'Wind speed', decimals: 1, direction: 'neutral' },
      ],
      configFields: [
        { key: 'location', label: 'Location', type: 'text', required: true, placeholder: 'Stockholm' },
        {
          key: 'unit',
          label: 'Units',
          type: 'select',
          options: [
            { value: 'celsius', label: 'Celsius' },
            { value: 'fahrenheit', label: 'Fahrenheit' },
          ],
        },
      ],
      defaultConfig: { location: '', unit: 'celsius' },
      defaultName: (config) => {
        const loc = String(config.location ?? '').trim();
        return loc ? `Weather (${loc})` : 'Weather';
      },
      defaultPollMinutes: 30,
      permissionOrigins: () => [],
      fetch: async ({ stream, fetch: fetchFn = fetchWithTimeout }): Promise<StreamFetchResult> => {
        const location = String(stream.config.location ?? '').trim();
        if (!location) return { fetchedAt: Date.now() };

        const place = await geocode(location, fetchFn);
        const fahrenheit = stream.config.unit === 'fahrenheit';
        const params = new URLSearchParams({
          latitude: String(place.lat),
          longitude: String(place.lon),
          current: 'temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m',
          daily: 'temperature_2m_max,temperature_2m_min',
          forecast_days: '1',
          timezone: 'auto',
        });
        if (fahrenheit) {
          params.set('temperature_unit', 'fahrenheit');
          params.set('wind_speed_unit', 'mph');
        }
        const res = await fetchFn(`https://api.open-meteo.com/v1/forecast?${params}`);
        if (!res.ok) return { fetchedAt: Date.now(), error: `Open-Meteo HTTP ${res.status}`, errorCode: 'http' };
        const json = (await res.json()) as {
          current: { temperature_2m: number; relative_humidity_2m: number; weather_code: number; wind_speed_10m: number };
          daily: { temperature_2m_max: number[]; temperature_2m_min: number[] };
        };
        const temp = Math.round(json.current.temperature_2m * 10) / 10;
        const windUnit = fahrenheit ? 'mph' : 'km/h';
        const meta: WeatherMeta = {
          code: json.current.weather_code,
          hi: json.daily.temperature_2m_max[0],
          lo: json.daily.temperature_2m_min[0],
          wind: json.current.wind_speed_10m,
          windUnit,
          humidity: json.current.relative_humidity_2m,
          place: place.label,
        };
        return {
          fetchedAt: Date.now(),
          metric: { value: temp, unit: fahrenheit ? '°F' : '°C', decimals: 1, direction: 'neutral' },
          metrics: {
            humidity: { value: json.current.relative_humidity_2m, unit: '%', decimals: 0, direction: 'neutral' },
            wind: { value: json.current.wind_speed_10m, unit: windUnit, decimals: 1, direction: 'neutral' },
          },
          meta,
        };
      },
    },
  ],
};
