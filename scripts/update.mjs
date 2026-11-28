// KurPilsi data updater - runs in GitHub Actions (Node 20+, no npm packages).
//
// Downloads the official LEA fuel prices, checks that they are really today's and sane, and
// writes them to public/ (published with GitHub Pages):
//   latest.json              newest LEA data (same format as the LEA API)
//   status.json              last successful update, data date, number of stations
//   history.json             all daily summaries in one file (for the app's charts)
//   history/YYYY-MM-DD.json  daily summary: average price per fuel - national, per brand, per municipality
//   raw/YYYY-MM-DD.json      compact daily copy of every station's prices
//
// Never overwrites good data with empty or broken data. Writes GitHub step outputs:
//   changed=true  -> new data was saved (commit + deploy)
//   failed=true   -> a working day passed the deadline without valid data (the workflow fails -> e-mail)
import fs from 'node:fs/promises';
import path from 'node:path';

const API_URL = process.env.LEA_API_URL || 'https://api-degalukainos.ena.lt/api/v1/read/prices/latest';
const TOKEN = process.env.LEA_TOKEN || '';
const FORCE = process.env.FORCE === 'true';        // manual run: ignore the time window
const TZ = 'Europe/Vilnius';
const START = '10:15';                              // LEA publishes at 10:00
const DEADLINE = '14:00';                           // after this a working day without data is an error
const MIN_STATIONS = 500;
const MIN_PRICE = 0.5, MAX_PRICE = 4;
const MAX_BAD_PRICE_SHARE = 0.02;                   // more than 2 % unrealistic prices = broken data
const MIN_PRICED_SHARE = 0.6;                       // weekend lists have ~10 % prices (the rest null) - not a full day

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const OUT = path.join(ROOT, 'public');

// ---------------------------------------------------------------------------------------------
const log = (...a) => console.log(...a);
async function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
async function summary(text) {
  log(text);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}
async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, file);   // never leave a half-written file
}

// ---- Vilnius time, weekends and Lithuanian public holidays ------------------------------------
function vilniusNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
function easterSunday(y) {   // Anonymous Gregorian algorithm
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day));
}
// Lithuanian public holidays (Darbo kodeksas, 123 str.). Sunday-only ones are covered by the weekend rule.
function holidayName(iso) {
  const [y, mo, d] = iso.split('-').map(Number);
  const fixed = {
    '01-01': 'Naujieji metai', '02-16': 'Valstybės atkūrimo diena', '03-11': 'Nepriklausomybės atkūrimo diena',
    '05-01': 'Tarptautinė darbo diena', '06-24': 'Joninės', '07-06': 'Valstybės diena', '08-15': 'Žolinė',
    '11-01': 'Visų šventųjų diena', '11-02': 'Vėlinės', '12-24': 'Kūčios', '12-25': 'Kalėdos', '12-26': 'Kalėdos (2 d.)',
  };
  const key = `${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (fixed[key]) return fixed[key];
  const easterMonday = new Date(easterSunday(y).getTime() + 864e5).toISOString().slice(0, 10);
  if (iso === easterMonday) return 'Velykų antroji diena';
  return '';
}
function nonWorkingReason(iso) {
  const wd = new Date(iso + 'T12:00:00Z').getUTCDay();
  if (wd === 0 || wd === 6) return 'savaitgalis';
  return holidayName(iso);
}

// ---- Download and validate --------------------------------------------------------------------
async function download() {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(API_URL, {
        headers: { Accept: 'application/json', ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) },
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`LEA API HTTP ${res.status}`);
      const text = await res.text();
      return { text, json: JSON.parse(text) };
    } catch (e) {
      lastErr = e;
      log(`Download attempt ${attempt} failed: ${e.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 20_000));
    }
  }
  throw lastErr;
}

function mostCommon(values) {
  const n = new Map();
  for (const v of values) n.set(v, (n.get(v) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

/** Returns { ok, problems[], dataDate, stations, records, prices } */
function validate(json) {
  const problems = [];
  const data = Array.isArray(json?.data) ? json.data : null;
  if (!data) return { ok: false, problems: ['atsakyme nėra "data" sąrašo'], stations: 0, records: 0 };
  const dates = data.map((r) => String(r.submitted_at || '').slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const dataDate = String(json.last_updated || '').slice(0, 10).match(/^\d{4}-\d{2}-\d{2}$/) ? String(json.last_updated).slice(0, 10) : mostCommon(dates);
  const stations = new Set();
  let priced = 0, bad = 0;
  for (const r of data) {
    const lat = parseFloat(r.latitude), lon = parseFloat(r.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) stations.add(`${r.company_name}|${r.address}`);
    if (r.price == null || r.price === '') continue;      // a station that did not report this fuel
    const p = parseFloat(r.price);
    priced++;
    if (!Number.isFinite(p) || p < MIN_PRICE || p > MAX_PRICE) bad++;
  }
  if (!dataDate) problems.push('nerasta duomenų data');
  if (stations.size < MIN_STATIONS) problems.push(`per mažai degalinių: ${stations.size} (reikia > ${MIN_STATIONS})`);
  if (!priced) problems.push('nėra nė vienos kainos');
  else if (priced / data.length < MIN_PRICED_SHARE) problems.push(`per mažai kainų: ${priced} iš ${data.length} įrašų (reikia ≥ ${MIN_PRICED_SHARE * 100} %)`);
  else if (bad / priced > MAX_BAD_PRICE_SHARE) problems.push(`nerealių kainų: ${bad} iš ${priced} (leidžiama ${MIN_PRICE}–${MAX_PRICE} €/l)`);
  return { ok: problems.length === 0, problems, dataDate, stations: stations.size, records: data.length, priced, bad };
}

// ---- Summaries (same format as the app: lib.ps1 Get-DaySummary / History.kt) ------------------
function makeBrandOf(cfg) {
  const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const clean = (name) => {
    let c = String(name || '').replace(/[„“”«»"',]/g, ' ');
    for (const f of cfg.legalForms || []) c = c.replace(new RegExp(`(^|\\s)${re(f)}(?=\\s|$)`, 'giu'), '$1');
    c = c.replace(/\s+/g, ' ').trim();
    let short = c;
    for (const s of cfg.suffixes || []) short = short.replace(new RegExp(`\\s${re(s)}$`, 'iu'), '');
    return short.trim() || c;
  };
  return (company, station) => {
    const c = clean(company), st = clean(station);
    for (const text of [c, st]) {
      const low = text.toLowerCase();
      const rule = low && (cfg.rules || []).find((r) => low.includes(r.match.toLowerCase()));
      if (rule) return rule.brand;
    }
    return st || c || String(company || '');
  };
}

function groupStations(data, brandOf) {
  const map = new Map();
  for (const r of data) {
    const key = `${r.company_name}|${r.address}`;
    let s = map.get(key);
    if (!s) {
      const lat = parseFloat(r.latitude), lon = parseFloat(r.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      s = {
        brand: brandOf(r.company_name, r.gas_station_name), company: r.company_name || '', name: r.gas_station_name || '',
        municipality: r.municipality || '', address: String(r.address || '').replace(/,\s*(LT-)?\d{5}\s*$/, ''),
        lat, lon, prices: {},
      };
      map.set(key, s);
    }
    const p = parseFloat(r.price);
    if (r.fuel_type && Number.isFinite(p) && p >= MIN_PRICE && p <= MAX_PRICE) s.prices[r.fuel_type] = p;
  }
  return [...map.values()];
}

function daySummary(date, stations) {
  const sums = { all: {}, brands: {}, munis: {} };
  const add = (table, group, fuel, p) => {
    if (!group) return;
    const g = (table[group] ||= {});
    const s = (g[fuel] ||= [0, 0]);
    s[0] += p; s[1] += 1;
  };
  for (const s of stations) for (const [f, p] of Object.entries(s.prices)) {
    add(sums.all, 'all', f, p); add(sums.brands, s.brand, f, p); add(sums.munis, s.municipality, f, p);
  }
  const avg = (table) => Object.fromEntries(Object.keys(table).sort().map((k) => [k,
    Object.fromEntries(Object.keys(table[k]).sort().map((f) => [f, Math.round((table[k][f][0] / table[k][f][1]) * 10000) / 10000]))]));
  return { date, fuels: avg(sums.all).all || {}, brands: avg(sums.brands), munis: avg(sums.munis) };
}

async function save(dl, v, now) {
  const brandOf = makeBrandOf(await readJson(path.join(ROOT, 'scripts', 'brands.json'), {}));
  const stations = groupStations(dl.json.data, brandOf);
  const date = v.dataDate;
  await writeJson(path.join(OUT, 'latest.json'), dl.json);
  await writeJson(path.join(OUT, 'raw', `${date}.json`), {
    date, lastUpdated: dl.json.last_updated || null,
    fields: ['brand', 'company', 'name', 'municipality', 'address', 'lat', 'lon', 'prices'],
    stations: stations.map((s) => [s.brand, s.company, s.name, s.municipality, s.address, s.lat, s.lon, s.prices]),
  });
  await writeJson(path.join(OUT, 'history', `${date}.json`), daySummary(date, stations));
  // history.json = every daily summary, oldest first.
  const files = (await fs.readdir(path.join(OUT, 'history'))).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  const all = [];
  for (const f of files) { const d = await readJson(path.join(OUT, 'history', f), null); if (d) all.push(d); }
  await writeJson(path.join(OUT, 'history.json'), all);
  const status = {
    updatedAt: new Date().toISOString(),
    updatedAtVilnius: `${now.date} ${now.time}`,
    dataDate: date,
    leaLastUpdated: dl.json.last_updated || null,
    stations: v.stations,
    records: v.records,
    historyDays: all.length,
    source: 'Lietuvos energetikos agentūra (LEA), degalukainos.ena.lt',
  };
  await writeJson(path.join(OUT, 'status.json'), status);
  return status;
}

// ---- Main -------------------------------------------------------------------------------------
async function main() {
  const now = vilniusNow();
  const statusFile = path.join(OUT, 'status.json');
  const status = await readJson(statusFile, {});
  const offDay = nonWorkingReason(now.date);
  log(`Vilnius: ${now.date} ${now.time}${offDay ? ` (${offDay})` : ''}; last data: ${status.dataDate || 'none'}; force: ${FORCE}`);

  if (!FORCE) {
    if (now.time < START) return summary(`⏰ ${now.time} Vilniaus laiku – per anksti (tikrinama nuo ${START}).`);
    if (status.dataDate === now.date) return summary(`✅ Šiandienos (${now.date}) duomenys jau atnaujinti.`);
    if (status.failedDate === now.date) return summary(`⚠️ Šiandien klaida jau pranešta – laukiama rytojaus.`);
  }

  let dl, v;
  try {
    // SEED_FILE (manual run, input "seed"): a saved LEA response from the repo instead of the live API,
    // e.g. to fill an empty repo on a weekend. It goes through exactly the same checks.
    const seed = (process.env.SEED_FILE || '').trim();
    if (seed) {
      const text = await fs.readFile(path.resolve(ROOT, seed), 'utf8');
      dl = { text, json: JSON.parse(text) };
      log(`Seed file: ${seed}`);
    } else {
      dl = await download();
    }
    v = validate(dl.json);
  } catch (e) {
    v = { ok: false, problems: [`nepavyko atsisiųsti: ${e.message}`] };
  }
  if (v.records != null) log(`Data date ${v.dataDate}, stations ${v.stations}, records ${v.records}, priced ${v.priced}, unrealistic ${v.bad}`);

  // Valid and newer than what we have -> save (even if it is not today's, e.g. Friday's data on the first run).
  if (v.ok && (!status.dataDate || v.dataDate > status.dataDate)) {
    const st = await save(dl, v, now);
    await setOutput('changed', 'true');
    await summary(`💾 Išsaugoti ${st.dataDate} duomenys: ${st.stations} degalinių, ${st.records} kainų įrašų.`);
    if (v.dataDate === now.date) return;
  }
  if (v.ok && v.dataDate === now.date) return summary(`✅ Duomenys jau naujausi (${v.dataDate}).`);

  const why = v.ok ? `LEA dar neturi šiandienos duomenų (naujausi: ${v.dataDate})` : `blogi duomenys: ${v.problems.join('; ')}`;
  if (offDay) return summary(`😴 ${now.date} – ${offDay}: LEA kainų neskelbia, paliekami paskutiniai duomenys (${status.dataDate || v.dataDate || '—'}). ${why}.`);
  if (now.time < DEADLINE) return summary(`⏳ ${why}. Bus bandoma vėl po 30 min. (iki ${DEADLINE}).`);

  // Working day, deadline passed, still no valid data for today -> record it once and fail the run.
  await writeJson(statusFile, { ...status, failedDate: now.date, lastError: `${now.date} ${now.time}: ${why}` });
  await setOutput('changed', 'true');
  await setOutput('failed', 'true');
  await summary(`❌ ${now.date} (darbo diena) iki ${DEADLINE} negauta tinkamų duomenų: ${why}. Paskutiniai geri duomenys palikti: ${status.dataDate || '—'}.`);
}

main().catch(async (e) => {
  console.error(e);
  await setOutput('failed', 'true');
});
