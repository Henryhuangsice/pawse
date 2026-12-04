/**
 * "查天气 / 查地点" — turns Open-Meteo weather and place-search results (Rust side) into
 * something the pet can say, plus a small card of map links for the chat box.
 */
import { invoke } from '@tauri-apps/api/core';
import type { AppConfig } from '../shared/config';
import { locale, t } from '../shared/i18n';
import { wmoText, type Weather } from './evening';

export interface Day { date: string; code: number; max: number; min: number; rain_chance: number }
export type Forecast = Weather & { daily?: Day[] };

export interface Poi { name: string; address: string; lat: number; lon: number; kind: string; tel: string; distance: number | null }
export interface PlaceResult { pois: Poi[]; source: 'amap' | 'osm'; city: Forecast['place'] | null }

/** what the chat shows / speaks; `card` is extra HTML (links) for the chat box */
export interface LookupOut { text: string; card?: string }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const r = Math.round;

export function errText(e: unknown, city: string): string {
  const s = String(e);
  if (s === 'notfound') return t('look.cityNotFound', { city });
  if (s === 'nocity') return t('look.noCity');
  if (s.startsWith('auth')) return t('look.amapKey');
  return t('look.offline');
}

/** "杭州现在 24°C，阴…" — day 0 = today, 1 = tomorrow, 2 = the day after */
export function weatherText(w: Forecast, day: number, zh = locale() === 'zh'): string {
  const name = w.place.name;
  const d = w.daily?.[day];
  const when = [t('look.today'), t('look.tomorrow'), t('look.dayAfter')][day] ?? '';
  const tips: string[] = [];
  const rain = d ? d.rain_chance : w.rain_chance;
  const hi = d ? d.max : w.temp;
  const lo = d ? d.min : w.feels;
  if (rain >= 50 || (day === 0 && (w.code >= 51 && w.code < 100 && ![71, 73, 75, 77, 85, 86].includes(w.code)))) tips.push(t('look.tipRain'));
  else if (hi >= 32) tips.push(t('look.tipHot'));
  else if (lo <= 5) tips.push(t('look.tipCold'));
  if (day === 0) {
    const now = zh
      ? `${name}现在 ${r(w.temp)}°C，${wmoText(w.code, true)}${r(w.feels) !== r(w.temp) ? `，体感 ${r(w.feels)}°C` : ''}。`
      : `${name}: ${r(w.temp)}°C and ${wmoText(w.code, false)} now${r(w.feels) !== r(w.temp) ? `, feels like ${r(w.feels)}°C` : ''}.`;
    const today = d
      ? zh ? `今天 ${r(d.min)}～${r(d.max)}°C，降雨概率 ${d.rain_chance}%。` : ` Today ${r(d.min)}–${r(d.max)}°C, ${d.rain_chance}% chance of rain.`
      : '';
    return `${now}${today}${tips.length ? (zh ? '' : ' ') + tips.join(' ') : ''}`;
  }
  if (!d) return t('look.noForecast', { city: name });
  return zh
    ? `${name}${when} ${r(d.min)}～${r(d.max)}°C，${wmoText(d.code, true)}，降雨概率 ${d.rain_chance}%。${tips.join('')}`
    : `${name} ${when}: ${r(d.min)}–${r(d.max)}°C, ${wmoText(d.code, false)}, ${d.rain_chance}% chance of rain.${tips.length ? ' ' + tips.join(' ') : ''}`;
}

export async function lookWeather(cfg: AppConfig, city: string, day: number): Promise<string> {
  const where = city.trim() || cfg.evening.city;
  if (!where) return t('look.noCity');
  try {
    const w = await invoke<Forecast>('weather_now', { city: where, lang: locale() });
    return weatherText(w, Math.max(0, Math.min(2, Math.round(day) || 0)));
  } catch (e) {
    return errText(e, where);
  }
}

// ---------------------------------------------------------------- places

const dist = (m: number | null) => (m == null ? '' : m < 950 ? `${r(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 9500 ? 1 : 0)} km`);

/** one map link per place; AMap expects GCJ-02 unless told the point is WGS-84 (OpenStreetMap) */
export function poiLink(p: Poi, source: PlaceResult['source'], cn: boolean): string {
  const e = encodeURIComponent;
  if (cn) {
    return `https://uri.amap.com/marker?position=${p.lon},${p.lat}&name=${e(p.name)}${source === 'osm' ? '&coordinate=wgs84' : ''}&src=pawse&callnative=0`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${e(`${p.name} ${p.address}`.trim())}`;
}

export function searchLink(query: string, city: string, cn: boolean): string {
  const e = encodeURIComponent;
  return cn
    ? `https://uri.amap.com/search?keyword=${e(query)}${city ? `&city=${e(city)}` : ''}&view=map&src=pawse&callnative=0`
    : `https://www.google.com/maps/search/?api=1&query=${e(city ? `${query} in ${city}` : `${query} near me`)}`;
}

export function placeOut(query: string, res: PlaceResult, cityName: string, cn: boolean, zh = locale() === 'zh'): LookupOut {
  const more = `<button data-url="${esc(searchLink(query, cityName, cn))}">🔎 ${esc(t(cn ? 'look.moreAmap' : 'look.moreGoogle'))}</button>`;
  if (!res.pois.length) {
    return { text: t('look.noPlace', { q: query }), card: `<div class="eve-links">${more}</div>` };
  }
  const names = res.pois.slice(0, 3).map((p) => p.name);
  const text = t('look.found', { n: String(res.pois.length), q: query, names: names.join(zh ? '、' : ', ') });
  const items = res.pois.map((p) => `
    <div class="place">
      <button class="place-name" data-url="${esc(poiLink(p, res.source, cn))}">📍 ${esc(p.name)}</button>
      <div class="place-meta">${esc([dist(p.distance), p.address].filter(Boolean).join(' · '))}</div>
    </div>`).join('');
  const note = !cityName && res.source === 'osm' ? `<div class="place-meta">${esc(t('look.setCityHint'))}</div>` : '';
  return { text, card: `<div class="places">${items}</div><div class="eve-links">${more}</div>${note}` };
}

export async function lookPlace(cfg: AppConfig, query: string, city: string): Promise<LookupOut> {
  const q = query.trim();
  const where = city.trim() || cfg.evening.city;
  try {
    const res = await invoke<PlaceResult>('places_search', { query: q, city: where, lang: locale(), market: cfg.evening.market });
    const cn = cfg.evening.market !== 'auto'
      ? cfg.evening.market === 'cn'
      : res.source === 'amap' || (res.city ? res.city.country_code === 'CN' : locale() === 'zh');
    return placeOut(q, res, res.city?.name ?? where, cn);
  } catch (e) {
    return { text: errText(e, where) };
  }
}
