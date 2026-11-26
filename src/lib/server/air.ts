import { cached, HOUR } from './store';

/* Current air quality (US AQI + PM2.5) from Open-Meteo's free Air Quality API (no key).
   It is a model forecast for the hour (CAMS), not a street sensor: the UI labels it as such. */

export type AqiBand = 'good' | 'moderate' | 'sensitive' | 'unhealthy' | 'very-unhealthy' | 'hazardous';
export type Air = {
  aqi: number; // US AQI, 0-500
  pm25: number | null; // µg/m³
  band: AqiBand;
  label: string; // "Unhealthy for sensitive groups"
  time: string; // local hour the value is for, e.g. "2026-11-26T21:00"
  source: 'open-meteo';
};

export const AQI_BANDS: { max: number; band: AqiBand; label: string }[] = [
  { max: 50, band: 'good', label: 'Good' },
  { max: 100, band: 'moderate', label: 'Moderate' },
  { max: 150, band: 'sensitive', label: 'Unhealthy for sensitive groups' },
  { max: 200, band: 'unhealthy', label: 'Unhealthy' },
  { max: 300, band: 'very-unhealthy', label: 'Very unhealthy' },
  { max: Infinity, band: 'hazardous', label: 'Hazardous' },
];

export const bandOf = (aqi: number) => AQI_BANDS.find((b) => aqi <= b.max)!;

/** ~2 km grid (2 decimals): nearby users share one cached answer, and we never send precise coordinates. */
export async function airQuality(lat: number, lon: number): Promise<Air | null> {
  const la = lat.toFixed(2);
  const lo = lon.toFixed(2);
  return cached('air', `${la}_${lo}`, HOUR / 2, async () => {
    const u = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${la}&longitude=${lo}&current=us_aqi,pm2_5&timezone=auto`;
    const res = await fetch(u, { headers: { 'user-agent': 'Bocado/1.0' }, signal: AbortSignal.timeout(6_000) });
    if (!res.ok) throw new Error(`open-meteo air ${res.status}`);
    const j: any = await res.json();
    const aqi = Number(j?.current?.us_aqi);
    if (!Number.isFinite(aqi)) return null;
    const pm = Number(j?.current?.pm2_5);
    const b = bandOf(aqi);
    return { aqi: Math.round(aqi), pm25: Number.isFinite(pm) ? Math.round(pm * 10) / 10 : null, band: b.band, label: b.label, time: String(j.current.time ?? ''), source: 'open-meteo' as const };
  });
}

/** One line for the chat agent's system prompt. Never invents: empty when unknown. */
export function airFact(a: Air | null): string {
  if (!a) return 'air_quality: unknown (not checked). Never state an AQI.';
  return `air_quality: US AQI ${a.aqi} (${a.label})${a.pm25 != null ? `, PM2.5 ${a.pm25} µg/m³` : ''} for ${a.time} local (Open-Meteo model estimate).`;
}
