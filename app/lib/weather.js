// lib/weather.js: Open-Meteo, no API key. Place looked up once, forecast cached.
const FRESH_MS = 10 * 60_000;
const RETRY_MS = 60_000;                 // after a failure, so an outage isn't hit on every TV poll
const STALE_MS = 3 * 3600_000;           // old readings are worse than none

let geo = null;                          // { lat, lon, label }
let cache = { data: null, at: 0, next: 0, error: null };
let lastCity = null;                     // caches are per-city: a /setup change busts them
let busy = null;

// WMO code -> [label, icon]. Icons are drawn in public/app.js.
const CODE = {
  0: ['Clear', 'clear'], 1: ['Mostly clear', 'clear'], 2: ['Partly cloudy', 'partly'],
  3: ['Overcast', 'cloud'], 45: ['Fog', 'fog'], 48: ['Icy fog', 'fog'],
  51: ['Light drizzle', 'rain'], 53: ['Drizzle', 'rain'], 55: ['Heavy drizzle', 'rain'],
  56: ['Freezing drizzle', 'rain'], 57: ['Freezing drizzle', 'rain'],
  61: ['Light rain', 'rain'], 63: ['Rain', 'rain'], 65: ['Heavy rain', 'rain'],
  66: ['Freezing rain', 'rain'], 67: ['Freezing rain', 'rain'],
  71: ['Light snow', 'snow'], 73: ['Snow', 'snow'], 75: ['Heavy snow', 'snow'], 77: ['Snow', 'snow'],
  80: ['Showers', 'rain'], 81: ['Showers', 'rain'], 82: ['Heavy showers', 'rain'],
  85: ['Snow showers', 'snow'], 86: ['Snow showers', 'snow'],
  95: ['Thunderstorm', 'storm'], 96: ['Thunderstorm', 'storm'], 99: ['Thunderstorm', 'storm'],
};
const sky = (code) => CODE[code] || ['', 'cloud'];

async function getJson(u) {
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`weather: HTTP ${r.status}`);
  return r.json();
}

async function geocode(city) {
  if (geo) return geo;
  // A US ZIP pins the neighbourhood, so it wins over the rest of what was typed.
  const zip = /\b\d{5}\b/.exec(city)?.[0];
  const typed = city.replace(/,?\s*\b\d{5}\b/, '').trim();
  for (const name of [zip, city, typed.split(',')[0].trim()].filter(Boolean)) {
    const u = new URL('https://geocoding-api.open-meteo.com/v1/search');
    u.searchParams.set('name', name);
    u.searchParams.set('count', '5');
    const hits = (await getJson(u)).results || [];
    const hit = name === zip ? hits.find((h) => h.country_code === 'US') : hits[0];
    if (hit) {
      geo = { lat: hit.latitude, lon: hit.longitude, label: hit.name };
      return geo;
    }
  }
  throw new Error(`weather: city "${city}" not found`);
}

async function load(city, env) {
  const g = await geocode(city);
  const unit = (env.TEMP_UNIT || 'fahrenheit').toLowerCase();
  const u = new URL('https://api.open-meteo.com/v1/forecast');
  u.searchParams.set('latitude', g.lat);
  u.searchParams.set('longitude', g.lon);
  u.searchParams.set('current', 'temperature_2m,weather_code,apparent_temperature,is_day');
  u.searchParams.set('hourly', 'temperature_2m,weather_code,precipitation_probability,is_day');
  u.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min');
  u.searchParams.set('forecast_hours', '13');
  u.searchParams.set('forecast_days', '2');
  u.searchParams.set('temperature_unit', unit);
  u.searchParams.set('timezone', 'auto');
  const j = await getJson(u);
  if (!Number.isFinite(j.current?.temperature_2m)) throw new Error('weather: unexpected response');
  const [label, icon] = sky(j.current.weather_code);
  const h = j.hourly || {};
  return {
    city: g.label,
    temp: Math.round(j.current.temperature_2m),
    feels: Math.round(j.current.apparent_temperature),
    hi: Math.round(j.daily?.temperature_2m_max?.[0]),
    lo: Math.round(j.daily?.temperature_2m_min?.[0]),
    label, icon, night: j.current.is_day === 0,
    unit: unit === 'celsius' ? 'C' : 'F',
    hours: [3, 6, 9, 12].filter((i) => h.time?.[i]).map((i) => ({
      hour: Number(h.time[i].slice(11, 13)),
      temp: Math.round(h.temperature_2m[i]),
      icon: sky(h.weather_code[i])[1],
      night: h.is_day[i] === 0,
      rain: h.precipitation_probability?.[i] ?? 0,
    })),
  };
}

export async function getWeather(env, cityOverride) {
  const city = cityOverride || env.WEATHER_CITY || 'San Francisco';
  if (city !== lastCity) {
    geo = null; busy = null; lastCity = city;
    cache = { data: null, at: 0, next: 0, error: null };
  }
  if (Date.now() >= cache.next) {
    const mine = cache;
    busy ||= load(city, env).then(
      (data) => Object.assign(mine, { data, at: Date.now(), next: Date.now() + FRESH_MS, error: null }),
      (e) => Object.assign(mine, { next: Date.now() + RETRY_MS, error: e.message }),
    ).finally(() => { if (cache === mine) busy = null; });
    await busy;
  }
  if (cache.data && Date.now() - cache.at < STALE_MS) return cache.data;
  return { error: cache.error || 'weather: unavailable' };
}
