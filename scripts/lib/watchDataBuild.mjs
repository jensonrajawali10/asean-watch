// The watch-area snapshot builder, shared by scripts/refresh-data.mjs (writes data/real/*.json and the
// scenarioWindow in data/watches.json) and the live relay GET /api/watch (src/lib/watchProxy.ts, which
// serves the same data fresh every few hours). No file or console I/O here: the caller passes the parsed
// watches and a fetch. What it collects, and why, is described at the top of scripts/refresh-data.mjs.

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 7;
/** Collection margins. The watch rules (5 km thermal, 30 km seismic) must stay inside these. */
const COLLECT_THERMAL_RADIUS_KM = 10;
const COLLECT_SEISMIC_RADIUS_KM = 50;
/**
 * Haze boxes: rows kept per satellite per UTC day, highest fire radiative power first. In a heavy fire
 * season one box can hold thousands of hotspots a day (the Central Kalimantan box had 19,861 in the four
 * FIRMS files on 22 Oct 2026),
 * so the rest are counted in hazeDayTotals instead of kept, and the snapshot stays inside its budget.
 */
const HAZE_KEEP_PER_SATELLITE_DAY = 10;
const SIZE_BUDGET_BYTES = 300 * 1024;
const USER_AGENT = 'asean-watch refresh-data script (open-data snapshot for a prototype)';

const FIRMS_ATTRIBUTION =
  "NASA FIRMS, LANCE. We acknowledge the use of data and/or imagery from NASA's Fire Information " +
  'for Resource Management System (FIRMS) (https://earthdata.nasa.gov/firms), part of NASA\'s Land, ' +
  'Atmosphere Near real-time Capability for Earth observations (LANCE) (https://earthdata.nasa.gov/lance) ' +
  "and NASA's Earth Science Data and Information System (ESDIS).";
const FIRMS_LICENCE = 'NASA open data (full and open sharing); FIRMS asks redistributors to use the acknowledgement above.';
const USGS_ATTRIBUTION = 'U.S. Geological Survey, Earthquake Hazards Program (ComCat via the FDSN event web service).';
const USGS_LICENCE = 'Public domain (U.S. Government work).';
const BMKG_ATTRIBUTION = 'Sumber data: BMKG (Badan Meteorologi, Klimatologi, dan Geofisika).';
const BMKG_LICENCE =
  'BMKG Data Terbuka terms (https://data.bmkg.go.id/gempabumi/): BMKG must be credited as the data source ' +
  'and shown in the app; access limit 60 requests per minute per IP.';

const FIRMS_BASE = 'https://firms.modaps.eosdis.nasa.gov/data/active_fire';
const VIIRS_PRODUCT_URL = 'https://www.earthdata.nasa.gov/data/instruments/viirs/viirs-i-band-375-m-active-fire-data';
const MODIS_PRODUCT_URL = 'https://www.earthdata.nasa.gov/data/tools/firms/active-fire-data-attributes-modis-viirs';

// Suomi NPP ('viirs-snpp') is no longer fetched: NASA FIRMS stopped producing its active-fire data on
// 2 November 2026 and its 7-day file holds only its header
// (https://www.earthdata.nasa.gov/news/blog/transitioning-from-s-npp-viirs-omps-what-nasa-firms-users-need-know).
// Older records from it keep their file key and satellite code (N).
const FIRMS_FILES = [
  {
    key: 'viirs-noaa20',
    name: 'NASA FIRMS VIIRS 375 m NRT (NOAA-20), South East Asia, last 7 days (CSV)',
    url: `${FIRMS_BASE}/noaa-20-viirs-c2/csv/J1_VIIRS_C2_SouthEast_Asia_7d.csv`,
    productUrl: VIIRS_PRODUCT_URL,
    brightColumn: 'bright_ti4',
  },
  {
    key: 'viirs-noaa21',
    name: 'NASA FIRMS VIIRS 375 m NRT (NOAA-21), South East Asia, last 7 days (CSV)',
    url: `${FIRMS_BASE}/noaa-21-viirs-c2/csv/J2_VIIRS_C2_SouthEast_Asia_7d.csv`,
    productUrl: VIIRS_PRODUCT_URL,
    brightColumn: 'bright_ti4',
  },
  {
    key: 'modis',
    name: 'NASA FIRMS MODIS C6.1 1 km NRT (Terra and Aqua), South East Asia, last 7 days (CSV)',
    url: `${FIRMS_BASE}/modis-c6.1/csv/MODIS_C6_1_SouthEast_Asia_7d.csv`,
    productUrl: MODIS_PRODUCT_URL,
    brightColumn: 'brightness',
  },
];

const BMKG_TEWS = 'https://data.bmkg.go.id/DataMKG/TEWS';
const BMKG_INATEWS = 'https://bmkg-content-inatews.storage.googleapis.com';

// ---------------------------------------------------------------------------
// Small helpers

function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function headerTime(res, name) {
  const v = res.headers.get(name);
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? isoSeconds(t) : null;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r;
  const dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function fetchOk(url, ctx) {
  let res;
  try {
    res = await ctx.fetchImpl(url, { signal: AbortSignal.timeout(ctx.timeoutMs), headers: { 'User-Agent': ctx.userAgent } });
  } catch (err) {
    throw new Error(`${url}: request failed (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

function num(value) {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? '').trim());
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Watch areas

function loadWatchAreas(watches) {
  if (!Array.isArray(watches) || watches.length === 0) throw new Error('data/watches.json must be a non-empty list');
  return watches.map((w, i) => {
    const where = `data/watches.json entry ${i} (${w?.id ?? 'no id'})`;
    if (typeof w?.id !== 'string' || !w.id) throw new Error(`${where}: id is missing`);
    if (!Number.isFinite(w.lat) || !Number.isFinite(w.lon)) throw new Error(`${where}: lat/lon must be numbers`);
    const a = w.area;
    if (a?.kind === 'summit') return { id: w.id, kind: 'summit', lat: w.lat, lon: w.lon };
    if (a?.kind === 'bbox' && [a.minLat, a.maxLat, a.minLon, a.maxLon].every(Number.isFinite) && a.minLat < a.maxLat && a.minLon < a.maxLon) {
      return { id: w.id, kind: 'bbox', minLat: a.minLat, maxLat: a.maxLat, minLon: a.minLon, maxLon: a.maxLon };
    }
    throw new Error(`${where}: area must be {"kind":"summit"} or a valid {"kind":"bbox",...}`);
  });
}

/** Quick-reject boxes around every area (summit areas get the given radius). */
function boundsFor(areas, radiusKm) {
  return areas.map((a) => {
    if (a.kind === 'bbox') return a;
    const dLat = radiusKm / 110.574;
    const dLon = radiusKm / (111.32 * Math.cos((a.lat * Math.PI) / 180));
    return { minLat: a.lat - dLat, maxLat: a.lat + dLat, minLon: a.lon - dLon, maxLon: a.lon + dLon };
  });
}

function inBox(b, lat, lon) {
  return lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
}

/** True when the point is within radiusKm of a summit area or inside a haze box. */
function nearAnyArea(areas, bounds, lat, lon, radiusKm) {
  for (let i = 0; i < areas.length; i += 1) {
    if (!inBox(bounds[i], lat, lon)) continue;
    const a = areas[i];
    if (a.kind === 'bbox' || haversineKm(a.lat, a.lon, lat, lon) <= radiusKm) return true;
  }
  return false;
}

/**
 * Inside each haze box, keeps at most HAZE_KEEP_PER_SATELLITE_DAY rows per satellite per UTC day (highest
 * fire radiative power first). A satellite-day over the limit gets one daily total of every row in the box:
 * counts and summed FRP per confidence value as given, and the detection times, so the watch rule still
 * counts every hotspot. Rows near a volcano summit, or kept for another box, are always kept. No rule
 * decisions here: confidence values are counted as given.
 */
function capHazeRows(areas, rows) {
  const keep = new Set();
  const capped = [];
  for (const a of areas) {
    if (a.kind !== 'bbox') continue;
    const groups = new Map();
    for (const r of rows) {
      if (!inBox(a, r.latitude, r.longitude)) continue;
      const key = `${r.satellite}|${r.acq_date}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    for (const list of groups.values()) {
      const strongest = list.length <= HAZE_KEEP_PER_SATELLITE_DAY ? list : [...list].sort((x, y) => y.frp - x.frp).slice(0, HAZE_KEEP_PER_SATELLITE_DAY);
      for (const r of strongest) keep.add(r);
      if (list.length > HAZE_KEEP_PER_SATELLITE_DAY) capped.push({ watchId: a.id, list });
    }
  }
  const summits = areas.filter((a) => a.kind === 'summit');
  const kept = rows.filter(
    (r) =>
      keep.has(r) ||
      !areas.some((a) => a.kind === 'bbox' && inBox(a, r.latitude, r.longitude)) ||
      summits.some((s) => haversineKm(s.lat, s.lon, r.latitude, r.longitude) <= COLLECT_THERMAL_RADIUS_KM),
  );
  const keptSet = new Set(kept);
  const hazeDayTotals = capped.map(({ watchId, list }) => {
    const confidence = {};
    for (const r of list) {
      const c = (confidence[String(r.confidence)] ??= [0, 0]);
      c[0] += 1;
      c[1] += r.frp;
    }
    for (const c of Object.values(confidence)) c[1] = Math.round(c[1] * 100) / 100;
    return {
      watchId,
      satellite: list[0].satellite,
      date: list[0].acq_date,
      rows: list.length,
      kept: list.filter((r) => keptSet.has(r)).length,
      confidence,
      times: [...new Set(list.map((r) => r.acq_time))].sort(),
    };
  });
  return { kept, hazeDayTotals: sortRows(hazeDayTotals, (t) => `${t.watchId}|${t.date}|${t.satellite}`) };
}

// ---------------------------------------------------------------------------
// NASA FIRMS (streamed CSV)

const FIRMS_REQUIRED = ['latitude', 'longitude', 'acq_date', 'acq_time', 'satellite', 'confidence', 'version', 'frp', 'daynight'];

async function fetchFirms(file, ctx) {
  const res = await fetchOk(file.url, ctx);
  const lastModified = headerTime(res, 'last-modified');
  const contentLength = num(res.headers.get('content-length'));
  const encoded = Boolean(res.headers.get('content-encoding'));
  if (!res.body) throw new Error(`${file.url}: empty response body`);

  const decoder = new TextDecoder('utf-8', { fatal: false });
  let pending = '';
  let bytes = 0;
  let header = null;
  let col = null;
  let rowsRead = 0;
  let rowsInvalid = 0;
  const satellites = new Set();
  const kept = [];

  const handle = (rawLine) => {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') return;
    if (header === null) {
      header = line.split(',').map((h) => h.trim());
      const missing = [...FIRMS_REQUIRED, file.brightColumn].filter((c) => !header.includes(c));
      if (missing.length > 0) throw new Error(`${file.url}: unexpected CSV header, missing ${missing.join(', ')}`);
      col = Object.fromEntries(header.map((h, i) => [h, i]));
      return;
    }
    rowsRead += 1;
    const c = line.split(',');
    if (c.length !== header.length) {
      rowsInvalid += 1;
      return;
    }
    const lat = num(c[col.latitude]);
    const lon = num(c[col.longitude]);
    const date = c[col.acq_date];
    const time = c[col.acq_time].padStart(4, '0');
    if (lat === null || lon === null || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}$/.test(time)) {
      rowsInvalid += 1;
      return;
    }
    satellites.add(c[col.satellite]);
    if (date < ctx.startDate || date > ctx.endDate) return;
    if (!nearAnyArea(ctx.areas, ctx.thermalBounds, lat, lon, COLLECT_THERMAL_RADIUS_KM)) return;
    const frp = num(c[col.frp]);
    const rawConfidence = c[col.confidence].trim();
    const confidence = file.key === 'modis' ? num(rawConfidence) : rawConfidence;
    if (frp === null || confidence === null || confidence === '') {
      rowsInvalid += 1;
      return;
    }
    kept.push({
      file: file.key,
      latitude: lat,
      longitude: lon,
      [file.brightColumn]: num(c[col[file.brightColumn]]),
      acq_date: date,
      acq_time: time,
      satellite: c[col.satellite],
      confidence,
      version: c[col.version],
      frp,
      daynight: c[col.daynight],
    });
  };

  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) handle(line);
  }
  pending += decoder.decode();
  if (pending !== '') handle(pending);

  if (!encoded && contentLength !== null && bytes !== contentLength) {
    throw new Error(`${file.url}: download incomplete (${bytes} of ${contentLength} bytes)`);
  }
  if (header === null || rowsRead === 0) throw new Error(`${file.url}: no data rows`);
  if (rowsInvalid > rowsRead * 0.01) throw new Error(`${file.url}: ${rowsInvalid} of ${rowsRead} rows could not be parsed`);

  return {
    rows: kept,
    source: {
      id: `firms-${file.key}`,
      name: file.name,
      provider: 'NASA FIRMS (LANCE)',
      url: file.url,
      productUrl: file.productUrl,
      retrievedAt: ctx.retrievedAt,
      lastModified,
      bytes,
      rowsRead,
      rowsInvalid,
      rowsKept: kept.length,
      satelliteCodes: [...satellites].sort(),
      attribution: FIRMS_ATTRIBUTION,
      licence: FIRMS_LICENCE,
    },
  };
}

// ---------------------------------------------------------------------------
// USGS FDSN event query

async function fetchUsgs(ctx) {
  const b = ctx.seismicBounds.reduce(
    (acc, x) => ({
      minLat: Math.min(acc.minLat, x.minLat),
      maxLat: Math.max(acc.maxLat, x.maxLat),
      minLon: Math.min(acc.minLon, x.minLon),
      maxLon: Math.max(acc.maxLon, x.maxLon),
    }),
    { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180 },
  );
  const r2 = (v) => Math.round(v * 100) / 100;
  const limit = 20000;
  const params = new URLSearchParams({
    format: 'geojson',
    starttime: ctx.windowStart.replace(/Z$/, ''),
    endtime: ctx.retrievedAt.replace(/Z$/, ''),
    minlatitude: String(r2(b.minLat - 0.01)),
    maxlatitude: String(r2(b.maxLat + 0.01)),
    minlongitude: String(r2(b.minLon - 0.01)),
    maxlongitude: String(r2(b.maxLon + 0.01)),
    orderby: 'time-asc',
    limit: String(limit),
  });
  const url = `https://earthquake.usgs.gov/fdsnws/event/1/query?${params}`;
  const res = await fetchOk(url, ctx);
  const lastModified = headerTime(res, 'last-modified');
  const json = await res.json();
  if (json?.type !== 'FeatureCollection' || !Array.isArray(json.features)) throw new Error(`${url}: not a GeoJSON FeatureCollection`);
  if (json.features.length >= limit) throw new Error(`${url}: hit the ${limit}-event limit; narrow the query`);

  const rows = [];
  for (const f of json.features) {
    const p = f?.properties ?? {};
    const [lon, lat, depth] = f?.geometry?.coordinates ?? [];
    const mag = num(p.mag);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || mag === null || !Number.isFinite(p.time)) continue;
    if (!nearAnyArea(ctx.areas, ctx.seismicBounds, lat, lon, COLLECT_SEISMIC_RADIUS_KM)) continue;
    rows.push({
      source: 'usgs',
      product: 'fdsn-event',
      eventId: String(f.id),
      time: isoSeconds(p.time),
      lat,
      lon,
      depthKm: Number.isFinite(depth) ? depth : null,
      mag,
      magType: typeof p.magType === 'string' && p.magType ? p.magType : null,
      place: typeof p.place === 'string' ? p.place : '',
      url: typeof p.url === 'string' ? p.url : null,
      status: typeof p.status === 'string' ? p.status : null,
      updated: Number.isFinite(p.updated) ? isoSeconds(p.updated) : null,
    });
  }
  return {
    rows,
    source: {
      id: 'usgs-fdsn',
      name: 'USGS earthquake catalog (ComCat), FDSN event query for the watch-area box',
      provider: 'U.S. Geological Survey',
      url,
      productUrl: 'https://earthquake.usgs.gov/fdsnws/event/1/',
      retrievedAt: ctx.retrievedAt,
      lastModified,
      rowsRead: json.features.length,
      rowsKept: rows.length,
      attribution: USGS_ATTRIBUTION,
      licence: USGS_LICENCE,
    },
  };
}

// ---------------------------------------------------------------------------
// BMKG

function bmkgDataTerbukaRows(json, product, url) {
  const list = json?.Infogempa?.gempa;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${url}: expected Infogempa.gempa to be a non-empty list`);
  return list.map((g) => {
    const t = Date.parse(String(g.DateTime ?? ''));
    const [lat, lon] = String(g.Coordinates ?? '').split(',').map(num);
    const mag = num(g.Magnitude);
    if (!Number.isFinite(t) || lat === null || lon === null || mag === null) {
      throw new Error(`${url}: an entry has no usable DateTime, Coordinates or Magnitude`);
    }
    return {
      source: 'bmkg',
      product,
      eventId: null,
      time: isoSeconds(t),
      lat,
      lon,
      depthKm: num(g.Kedalaman),
      mag,
      magType: null,
      place: typeof g.Wilayah === 'string' ? g.Wilayah : '',
      url: null,
      status: null,
      felt: typeof g.Dirasakan === 'string' ? g.Dirasakan : null,
    };
  });
}

function xmlField(block, tag) {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(block);
  return m ? m[1].trim() : null;
}

/** live30event.xml `waktu` is UTC ("2026/10/13  06:42:29.657"); see data/SOURCES.md for the check. */
function bmkgLive30Rows(xml, url) {
  const blocks = [...xml.matchAll(/<gempa>([\s\S]*?)<\/gempa>/g)].map((m) => m[1]);
  if (blocks.length === 0) throw new Error(`${url}: no <gempa> entries`);
  return blocks.map((b) => {
    const w = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/.exec(xmlField(b, 'waktu') ?? '');
    const lat = num(xmlField(b, 'lintang'));
    const lon = num(xmlField(b, 'bujur'));
    const mag = num(xmlField(b, 'mag'));
    if (!w || lat === null || lon === null || mag === null) throw new Error(`${url}: an entry has no usable waktu, lintang, bujur or mag`);
    const t = Date.UTC(+w[1], +w[2] - 1, +w[3], +w[4], +w[5], +w[6]);
    return {
      source: 'bmkg',
      product: 'live30event',
      eventId: xmlField(b, 'eventid'),
      time: isoSeconds(t),
      lat,
      lon,
      depthKm: num(xmlField(b, 'dalam')),
      mag,
      magType: null,
      place: xmlField(b, 'area') ?? '',
      url: null,
      status: xmlField(b, 'status'),
      felt: null,
    };
  });
}

async function fetchBmkg(ctx) {
  const specs = [
    {
      product: 'gempaterkini',
      url: `${BMKG_TEWS}/gempaterkini.json`,
      name: 'BMKG Data Terbuka gempaterkini.json (latest 15 earthquakes M 5.0+)',
      productUrl: 'https://data.bmkg.go.id/gempabumi/',
      parse: async (res, url) => bmkgDataTerbukaRows(await res.json(), 'gempaterkini', url),
    },
    {
      product: 'gempadirasakan',
      url: `${BMKG_TEWS}/gempadirasakan.json`,
      name: 'BMKG Data Terbuka gempadirasakan.json (latest 15 felt earthquakes)',
      productUrl: 'https://data.bmkg.go.id/gempabumi/',
      parse: async (res, url) => bmkgDataTerbukaRows(await res.json(), 'gempadirasakan', url),
    },
    {
      product: 'live30event',
      url: `${BMKG_INATEWS}/live30event.xml`,
      name: 'BMKG InaTEWS live30event.xml (latest located earthquakes, all magnitudes)',
      productUrl: 'https://inatews.bmkg.go.id/',
      parse: async (res, url) => bmkgLive30Rows(await res.text(), url),
    },
  ];
  const rows = [];
  const sources = [];
  const all = {};
  for (const s of specs) {
    const res = await fetchOk(s.url, ctx);
    const parsed = await s.parse(res, s.url);
    all[s.product] = parsed;
    const inWindow = parsed.filter((r) => r.time >= ctx.windowStart && r.time <= ctx.retrievedAt);
    const near = inWindow.filter((r) => nearAnyArea(ctx.areas, ctx.seismicBounds, r.lat, r.lon, COLLECT_SEISMIC_RADIUS_KM));
    rows.push(...near);
    const times = parsed.map((r) => r.time).sort();
    sources.push({
      id: `bmkg-${s.product}`,
      name: s.name,
      provider: 'BMKG (Badan Meteorologi, Klimatologi, dan Geofisika)',
      url: s.url,
      productUrl: s.productUrl,
      retrievedAt: ctx.retrievedAt,
      lastModified: headerTime(res, 'last-modified'),
      rowsRead: parsed.length,
      rowsKept: near.length,
      coversFrom: times[0] ?? null,
      coversTo: times[times.length - 1] ?? null,
      attribution: BMKG_ATTRIBUTION,
      licence: BMKG_LICENCE,
    });
  }

  // Time-zone check for live30event: felt events (gempadirasakan, ISO UTC) that fall inside the
  // live30event period should appear there within 10 s when live30event `waktu` is read as UTC.
  const live = all.live30event;
  const liveFrom = live.reduce((m, r) => (r.time < m ? r.time : m), live[0].time);
  const felt = all.gempadirasakan.filter((r) => r.time >= liveFrom);
  const matched = felt.filter((f) =>
    live.some((l) => Math.abs(Date.parse(l.time) - Date.parse(f.time)) <= 10_000 && haversineKm(l.lat, l.lon, f.lat, f.lon) <= 100),
  );
  const check = {
    live30eventTimesAreUtc: {
      feltEventsInPeriod: felt.length,
      matchedWithin10sAnd100km: matched.length,
      note: 'BMKG gempadirasakan DateTime is ISO UTC. Each felt event in the live30event period should match a live30event entry when live30event waktu is read as UTC.',
    },
  };
  if (felt.length > 0 && matched.length === 0) {
    throw new Error('BMKG live30event times did not match any felt event when read as UTC; the time zone may have changed');
  }
  return { rows, sources, check };
}

// ---------------------------------------------------------------------------
// Output

/** `{ about, rows, ...lists }` with one record per line. */
function rowsFile(about, rows, lists = {}) {
  const block = (name, list) => `  ${JSON.stringify(name)}: [\n${list.map((r) => `    ${JSON.stringify(r)}`).join(',\n')}${list.length ? '\n' : ''}  ]`;
  const blocks = [block('rows', rows), ...Object.entries(lists).map(([name, list]) => block(name, list))];
  return `{\n  "about": ${JSON.stringify(about)},\n${blocks.join(',\n')}\n}\n`;
}

function sortRows(rows, keyFn) {
  return [...rows].sort((a, b) => {
    const ka = keyFn(a);
    const kb = keyFn(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}


export const FIRMS_ABOUT =
  'NASA FIRMS hotspot rows near the watch areas; columns as in the FIRMS CSVs, plus "file" (which CSV). ' +
  `Inside a haze box at most ${HAZE_KEEP_PER_SATELLITE_DAY} rows per satellite per UTC day are kept (highest frp first); ` +
  'a satellite-day with more has a "hazeDayTotals" entry counting every row in the box: per confidence value as given, ' +
  '[rows, summed frp], plus the detection times.';
export const QUAKES_ABOUT =
  'USGS and BMKG earthquake rows near the watch areas, one row per product; duplicates across agencies and products are kept on purpose.';
export const utf8Bytes = (text) => new TextEncoder().encode(text).length;

/**
 * Downloads the FIRMS, USGS and BMKG sources and builds the watch-area snapshot: the rows near each watch,
 * the metadata and the new scenario window (the last 7 UTC days, today up to now). Returns the three
 * data/real files as text plus the parsed pieces. Throws (and builds nothing) if any download or parse
 * fails or the size budget is exceeded. `watches` is the parsed data/watches.json.
 */
export async function buildWatchData({ watches, fetchImpl = fetch, now = Date.now(), timeoutMs = 240_000, userAgent = USER_AGENT, log = () => {} }) {
  const startedMs = now;
  const retrievedAt = isoSeconds(startedMs);
  const today = new Date(startedMs);
  const endDayMs = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const startDayMs = endDayMs - (WINDOW_DAYS - 1) * DAY_MS;
  const windowStart = isoSeconds(startDayMs);

  const areas = loadWatchAreas(watches);
  const ctx = {
    fetchImpl,
    timeoutMs,
    userAgent,
    retrievedAt,
    windowStart,
    startDate: windowStart.slice(0, 10),
    endDate: retrievedAt.slice(0, 10),
    areas,
    thermalBounds: boundsFor(areas, COLLECT_THERMAL_RADIUS_KM),
    seismicBounds: boundsFor(areas, COLLECT_SEISMIC_RADIUS_KM),
  };

  log(`Snapshot window ${windowStart} to ${retrievedAt} (${WINDOW_DAYS} UTC days). Downloading...`);
  const [firmsResults, usgs, bmkg] = await Promise.all([
    Promise.all(FIRMS_FILES.map((f) => fetchFirms(f, ctx))),
    fetchUsgs(ctx),
    fetchBmkg(ctx),
  ]);

  const { kept: firmsRows, hazeDayTotals } = capHazeRows(
    areas,
    sortRows(
      firmsResults.flatMap((r) => r.rows),
      (r) => `${r.acq_date}T${r.acq_time}|${r.file}|${r.latitude.toFixed(5)}|${r.longitude.toFixed(5)}`,
    ),
  );
  for (const { source } of firmsResults) {
    const collected = source.rowsKept;
    source.rowsKept = firmsRows.filter((r) => `firms-${r.file}` === source.id).length;
    source.rowsCountedNotKept = collected - source.rowsKept;
  }
  const quakeRows = sortRows([...usgs.rows, ...bmkg.rows], (r) => `${r.time}|${r.source}|${r.product}|${r.eventId ?? ''}`);
  const sources = [...firmsResults.map((r) => r.source), usgs.source, ...bmkg.sources];

  const meta = {
    about:
      'ASEAN Watch real-data snapshot written by scripts/refresh-data.mjs. Records are real; nothing is simulated. ' +
      'Anomalies are decided by the stated watch rules in src/lib/watchRules.ts, not here.',
    schema: 1,
    retrievedAt,
    window: { start: windowStart, end: retrievedAt, days: WINDOW_DAYS },
    collection: {
      thermalRadiusKm: COLLECT_THERMAL_RADIUS_KM,
      seismicRadiusKm: COLLECT_SEISMIC_RADIUS_KM,
      hazeKeepPerSatelliteDay: HAZE_KEEP_PER_SATELLITE_DAY,
      note:
        'Rows were kept within these distances of each volcano summit point, or inside each haze box, and inside the window. ' +
        'The watch rules use smaller radii and drop the rest. Inside a haze box at most hazeKeepPerSatelliteDay rows per ' +
        'satellite per UTC day are kept, highest fire radiative power first; firms.json hazeDayTotals counts every row of a ' +
        'satellite-day over that limit (rowsCountedNotKept per FIRMS file).',
    },
    sources,
    checks: bmkg.check,
  };

  const files = {
    firms: rowsFile(FIRMS_ABOUT, firmsRows, { hazeDayTotals }),
    quakes: rowsFile(QUAKES_ABOUT, quakeRows),
    meta: `${JSON.stringify(meta, null, 2)}\n`,
  };
  const snapshotBytes = utf8Bytes(files.firms) + utf8Bytes(files.quakes) + utf8Bytes(files.meta);
  if (snapshotBytes > SIZE_BUDGET_BYTES) {
    throw new Error(`snapshot would be ${Math.round(snapshotBytes / 1024)} KB, over the ${SIZE_BUDGET_BYTES / 1024} KB budget; nothing written`);
  }
  const scenarioWindow = { start: windowStart, end: retrievedAt };
  const updatedWatches = watches.map((w) => ({ ...w, scenarioWindow }));
  return {
    files,
    firms: { about: FIRMS_ABOUT, rows: firmsRows, hazeDayTotals },
    quakes: { about: QUAKES_ABOUT, rows: quakeRows },
    meta,
    scenarioWindow,
    updatedWatches,
    snapshotBytes,
    sources,
    check: bmkg.check,
    startedMs,
  };
}
