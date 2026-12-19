// Simpro dashboard backend. Zero dependencies, needs Node 18+.
// Holds the Simpro credentials, fetches data, caches it, and serves /api/dashboard
// plus the static page in ./public. The browser never sees the API key.

const http = require('http');
const fs = require('fs');
const path = require('path');

// ---- load .env automatically (so plain `node server.js` works) ----------------
// Real environment variables win over the file. Quotes around values are stripped.
let envFileFound = false;
try {
  const text = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  envFileFound = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(val)) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
} catch (e) {
  /* no .env file, that is fine */
}

// ---- config (see .env.example) ---------------------------------------------
const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const CFG = {
  port: Number(env('PORT', '3000')),
  base: env('SIMPRO_BUILD_URL').replace(/\/+$/, ''), // e.g. https://acme.simprosuite.com
  apiKey: env('SIMPRO_API_KEY'),
  clientId: env('SIMPRO_CLIENT_ID'),
  clientSecret: env('SIMPRO_CLIENT_SECRET'),
  companyId: env('SIMPRO_COMPANY_ID', '0'),
  cacheSeconds: Number(env('CACHE_SECONDS', '120')),
  daysBack: Number(env('SCHEDULE_DAYS_BACK', '7')),
  // Also look for tech-notes jobs in these other stages (for example Complete), issued in the last NOTES_DAYS days.
  notesStages: env('NOTES_EXTRA_STAGES', '').split(',').map((s) => s.trim()).filter(Boolean),
  notesDays: Number(env('NOTES_DAYS', '120')),
  daysForward: Number(env('SCHEDULE_DAYS_FORWARD', '28')),
  // Jobs whose Simpro job type matches this are listed on TV 2 as projects (Simpro types are Project, Service, Prepaid).
  projectRegex: new RegExp(env('PROJECT_TYPE_REGEX', 'project'), 'i'),
  partsRegex: new RegExp(env('PARTS_STATUS_REGEX', 'part|material|stock|order|await'), 'i'),
  // Of the parts jobs, those matching this are already ordered ("Parts Ordered"); the rest still need ordering.
  orderedRegex: new RegExp(env('PARTS_ORDERED_REGEX', 'ordered|on\\s*order|back.?order|received|arrived|ready\\s*for\\s*collection'), 'i'),
  // Jobs whose status matches this are listed in the "Tech notes required" boxes, one box per technician.
  notesRegex: new RegExp(env('NOTES_STATUS_REGEX', 'job\\s*notes?|tech.?notes?|notes?\\s*required|instructions?\\s*required|status\\s*update|review'), 'i'),
  // Technicians to list on the tech notes boxes (comma separated). Blank = everyone booked in the schedule, plus anyone set on a job.
  technicians: env('TECHNICIANS', '').split(',').map((s) => s.trim()).filter(Boolean),
  // People who should never get a box on the tech notes list (comma separated, not case sensitive).
  techExclude: env('TECHNICIANS_EXCLUDE', 'Jack Bishop').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // Jobs whose status matches this go in the "Return visit needed" list.
  returnRegex: new RegExp(env('RETURN_STATUS_REGEX', 'return\\s*visit|revisit|call.?back'), 'i'),
  // Jobs in this Simpro stage are counted as "to be invoiced".
  invoiceStage: env('INVOICE_STAGE', 'Complete'),
  timeZone: env('DASHBOARD_TIMEZONE', 'Pacific/Auckland'), // decides what "today" means
  mapOn: env('MAP', 'off').toLowerCase() === 'on', // the TV board no longer shows the map, so no addresses are looked up unless MAP=on
  geocodeOn: env('GEOCODE', 'on').toLowerCase() !== 'off', // look up addresses when Simpro has no GPS
  geocoderUrl: env('GEOCODER_URL', 'https://nominatim.openstreetmap.org/search'),
  geocodeCountry: env('GEOCODE_COUNTRY', 'nz').toLowerCase(),
  mapTiles: env('MAP_TILE_URL', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'),
  mapAttribution: env('MAP_ATTRIBUTION', '© OpenStreetMap contributors'),
  wakeMinutes: Number(env('WAKE_MINUTES', '30')), // how long a key press keeps the board up outside opening hours
  accessKey: env('DASHBOARD_ACCESS_KEY'), // optional shared link key, see README
  mock: env('MOCK') === '1' || !env('SIMPRO_BUILD_URL'),
};

// ---- Simpro client -----------------------------------------------------------
let tokenCache = { value: '', exp: 0 };

async function authHeader() {
  if (CFG.apiKey) return `Bearer ${CFG.apiKey}`;
  if (tokenCache.value && Date.now() < tokenCache.exp) return `Bearer ${tokenCache.value}`;
  const res = await fetch(`${CFG.base}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CFG.clientId,
      client_secret: CFG.clientSecret,
    }),
  });
  if (!res.ok) throw new Error(`Simpro token request failed: ${res.status}`);
  const j = await res.json();
  tokenCache = { value: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return `Bearer ${tokenCache.value}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function simproGet(pathAndQuery, attempt = 0) {
  const url = `${CFG.base}/api/v1.0/companies/${CFG.companyId}${pathAndQuery}`;
  const res = await fetch(url, { headers: { Authorization: await authHeader(), Accept: 'application/json' } });
  if (res.status === 429 && attempt < 4) {
    await sleep(1000 * (attempt + 1));
    return simproGet(pathAndQuery, attempt + 1);
  }
  if (!res.ok) throw new Error(`Simpro ${res.status} for ${pathAndQuery.split('?')[0]}`);
  return { data: await res.json(), pages: Number(res.headers.get('Result-Pages') || 1), total: Number(res.headers.get('Result-Total')) };
}

// How many records match, without downloading them (asks for one row and reads the Result-Total header).
async function simproCount(p, params = {}) {
  const qs = new URLSearchParams({ ...params, pageSize: '1', page: '1' });
  const { data, total } = await simproGet(`${p}?${qs}`);
  return Number.isFinite(total) ? total : data.length;
}

// Completed jobs only ever grow, so count them every 10 minutes rather than every refresh.
let completeCache = { at: 0, n: null };
async function completeCount() {
  if (completeCache.n !== null && Date.now() - completeCache.at < 600000) return completeCache.n;
  try {
    completeCache = { at: Date.now(), n: await simproCount('/jobs/', { Stage: CFG.invoiceStage }) };
  } catch (e) {
    console.error(`Could not count completed jobs: ${e.message}`);
  }
  return completeCache.n;
}

// The jobs waiting to be invoiced (INVOICE_STAGE), longest-waiting first. Only the first page is fetched, and only every 10 minutes.
let invoiceCache = { at: 0, list: [] };
async function invoiceList() {
  if (invoiceCache.at && Date.now() - invoiceCache.at < 600000) return invoiceCache.list;
  try {
    const base = { Stage: CFG.invoiceStage, columns: jobColumns(), pageSize: '30', page: '1' };
    let r;
    try { r = await simproGet(`/jobs/?${new URLSearchParams({ ...base, orderby: 'ID' })}`); }
    catch (e) { r = await simproGet(`/jobs/?${new URLSearchParams(base)}`); } // some builds refuse orderby
    invoiceCache = { at: Date.now(), list: r.data.map(normaliseJob) };
  } catch (e) {
    console.error(`Could not list jobs to invoice: ${e.message}`);
    invoiceCache.at = Date.now() - 540000; // try again in a minute
  }
  return invoiceCache.list;
}

// Fetches every page of a list endpoint (250 is Simpro's max page size).
async function simproList(p, params = {}) {
  const out = [];
  let page = 1;
  let pages = 1;
  do {
    const qs = new URLSearchParams({ ...params, pageSize: '250', page: String(page) });
    const { data, pages: total } = await simproGet(`${p}?${qs}`);
    out.push(...data);
    pages = total;
    page += 1;
    if (page <= pages) await sleep(120); // stay well under ~10 req/s
  } while (page <= pages);
  return out;
}

// ---- helpers -----------------------------------------------------------------
// YYYY-MM-DD in the business's timezone (en-CA formats dates this way).
const ymd = (d) => d.toLocaleDateString('en-CA', { timeZone: CFG.timeZone });
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);

function customerName(c) {
  if (!c) return '';
  return c.CompanyName || [c.GivenName, c.FamilyName].filter(Boolean).join(' ') || '';
}

// Simpro descriptions are HTML ("<p>Replace pump</p>"). Turn them into plain one-line text.
function plainText(v, max = 140) {
  const t = String(v || '')
    .replace(/<\s*(br|\/p|\/div|\/li)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

// The job fields we ask Simpro for. Technician is the person set on the job card.
let techColumnOn = true;
let typeColumnOn = true;
function jobColumns() {
  return 'ID,Name,Description,Customer,Site,Status,Stage,DateIssued,DueDate' + (techColumnOn ? ',Technician' : '') + (typeColumnOn ? ',Type' : '');
}

// A technician name must contain letters. Numeric-only names (staff IDs) are ignored.
const hasLetters = (n) => /[A-Za-z]/.test(String(n || ''));

function normaliseJob(j) {
  return {
    id: j.ID,
    // the job's name if it has one, otherwise its description with the HTML removed; may be empty
    name: plainText(j.Name) || plainText(j.Description),
    customer: customerName(j.Customer),
    site: j.Site?.Name || '',
    siteId: j.Site?.ID || 0,
    status: j.Status?.Name || '',
    stage: j.Stage || '',
    type: String(j.Type || ''),
    tech: hasLetters(j.Technician && j.Technician.Name) ? j.Technician.Name : '',
    techRaw: j.Technician ? (j.Technician.Name || String(j.Technician.ID || '')) : '', // for DEBUG only
    due: j.DueDate || '',
    issued: j.DateIssued || '',
  };
}

// Schedule "Reference" looks like "<jobID>-<section>-<costCentre>" for job work.
function scheduleJobId(s) {
  if (!s.Reference) return null;
  const n = parseInt(String(s.Reference).split('-')[0], 10);
  return Number.isFinite(n) ? n : null;
}

// ---- site locations for the job map ----------------------------------------------
// Each site is looked up once and remembered in geocache.json next to server.js.
// Simpro's own GPS position is used when the site has one. Otherwise the street address is
// looked up with a geocoding service (GEOCODER_URL, OpenStreetMap's Nominatim by default).
// Set GEOCODE=off to stop addresses ever leaving this computer, or MAP=off to hide the map.
const GEO_FILE = path.join(__dirname, 'geocache.json');
let geoCache = {};
try { geoCache = JSON.parse(fs.readFileSync(GEO_FILE, 'utf8')); } catch (e) { /* first run */ }
let geoBusy = false;
let lastGeoCall = 0;

function saveGeo() {
  try { fs.writeFileSync(GEO_FILE, JSON.stringify(geoCache)); } catch (e) { console.error('Could not save geocache.json:', e.message); }
}

// Returns the remembered result, or undefined if it still needs looking up.
function cachedSite(id) {
  const c = geoCache[id];
  if (!c) return undefined;
  if (c.fail && Date.now() - c.t > 86400000) return undefined; // retry "not found" once a day
  return c;
}

function num(v) {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : null;
}

function coordsFromSite(site) {
  const g = site.GPS || site.Gps || site.Location || site;
  const lat = num(g.Latitude ?? g.Lat ?? g.latitude);
  const lng = num(g.Longitude ?? g.Lng ?? g.Lon ?? g.longitude);
  if (lat == null || lng == null || (lat === 0 && lng === 0)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

function addressOf(site) {
  const a = site.Address;
  if (typeof a === 'string') return a;
  if (a && typeof a === 'object') {
    return [a.Address, a.City, a.State, a.PostalCode, a.Country].filter(Boolean).join(', ');
  }
  return '';
}

async function geocode(q) {
  const wait = 1100 - (Date.now() - lastGeoCall); // Nominatim allows one request a second
  if (wait > 0) await sleep(wait);
  lastGeoCall = Date.now();
  const params = new URLSearchParams({ q, format: 'json', limit: '1' });
  if (CFG.geocodeCountry) params.set('countrycodes', CFG.geocodeCountry);
  const res = await fetch(`${CFG.geocoderUrl}?${params}`, {
    headers: { 'User-Agent': 'job-board-dashboard/1.0', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`geocoder ${res.status}`);
  const rows = await res.json();
  const lat = num(rows?.[0]?.lat);
  const lng = num(rows?.[0]?.lon);
  return lat != null && lng != null ? { lat, lng } : null; // null = address not found
}

async function resolveSite(id) {
  const { data: site } = await simproGet(`/sites/${id}`);
  let c = coordsFromSite(site);
  let how = 'simpro';
  if (!c && CFG.geocodeOn) {
    const q = addressOf(site) || site.Name || '';
    if (q) { c = await geocode(q); how = 'address'; }
  }
  geoCache[id] = c ? { lat: c.lat, lng: c.lng, how, t: Date.now() } : { fail: true, t: Date.now() };
}

// Runs in the background so the board never waits on it. When it finishes, the next refresh has the pins.
async function warmSites(ids) {
  if (geoBusy) return;
  geoBusy = true;
  let done = 0;
  try {
    for (const id of ids.slice(0, 15)) {
      if (cachedSite(id)) continue;
      try {
        await resolveSite(id);
        saveGeo();
        done++;
      } catch (e) {
        console.error(`Could not locate site ${id}: ${e.message}`);
      }
    }
  } finally {
    geoBusy = false;
    if (done) cache.at = 0; // rebuild the board on the next request
  }
}

// Today's scheduled jobs, grouped into one pin per site.
function buildMap(entries, partsList) {
  const out = { enabled: CFG.mapOn, tiles: CFG.mapTiles, attribution: CFG.mapAttribution, pins: [], total: 0, placed: 0, pending: 0 };
  if (!CFG.mapOn) return out;
  const todayStr = ymd(new Date());
  const partsIds = new Set(partsList.map((j) => j.id));
  const todays = entries.filter((e) => e.date === todayStr && e.jobId).sort((a, b) => a.start.localeCompare(b.start));
  const bySite = new Map();
  const seenJobs = new Set();
  const need = [];
  for (const e of todays) {
    seenJobs.add(e.jobId);
    const key = e.siteId || `none-${e.jobId}`;
    if (!bySite.has(key)) bySite.set(key, { siteId: e.siteId, site: e.site, jobs: [] });
    const g = bySite.get(key);
    if (!g.jobs.some((x) => x.id === e.jobId)) { // a job split across the day is still one job
      g.jobs.push({
        id: e.jobId, title: e.title, customer: e.customer, staff: e.staff, start: e.start, end: e.end,
        parts: partsIds.has(e.jobId), status: e.status,
      });
    }
  }
  out.total = seenJobs.size;
  const placedJobs = new Set();
  for (const g of bySite.values()) {
    const c = g.siteId ? cachedSite(g.siteId) : null;
    if (c && !c.fail) {
      out.pins.push({ n: out.pins.length + 1, site: g.site, lat: c.lat, lng: c.lng, parts: g.jobs.some((j) => j.parts), jobs: g.jobs });
      g.jobs.forEach((j) => placedJobs.add(j.id));
    } else if (g.siteId && !c) {
      out.pending++;
      need.push(g.siteId);
    }
  }
  out.placed = placedJobs.size;
  if (need.length) warmSites(need).catch((e) => console.error(e.message));
  return out;
}

// ---- build the dashboard payload ----------------------------------------------
async function buildLive() {
  const today = new Date();
  // The project calendar on TV 2 shows the whole current month and the next one, so widen the window to cover them.
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const nextMonthEnd = new Date(today.getFullYear(), today.getMonth() + 2, 0);
  const from = ymd(monthStart < addDays(today, -CFG.daysBack) ? monthStart : addDays(today, -CFG.daysBack));
  const to = ymd(nextMonthEnd > addDays(today, CFG.daysForward) ? nextMonthEnd : addDays(today, CFG.daysForward));
  const cols = jobColumns();

  const fetchOpen = (c) => Promise.all([
    simproList('/jobs/', { Stage: 'Pending', columns: c }),
    simproList('/jobs/', { Stage: 'Progress', columns: c }),
    simproList('/schedules/', { Date: `between(${from},${to})` }),
  ]);
  let pending, progress, schedules;
  try {
    [pending, progress, schedules] = await fetchOpen(cols);
  } catch (e) {
    if (!techColumnOn && !typeColumnOn) throw e;
    // Some Simpro setups reject the Technician (or Type) column. Carry on without it rather than losing the whole board.
    if (techColumnOn) {
      techColumnOn = false;
      console.error(`Simpro refused a job column (${e.message}); trying without Technician. Technicians will come from the schedule instead.`);
    } else {
      typeColumnOn = false;
      console.error(`Simpro refused the Type column (${e.message}); carrying on without it. Projects will be found by name instead.`);
    }
    try {
      [pending, progress, schedules] = await fetchOpen(jobColumns());
    } catch (e2) {
      if (!typeColumnOn) throw e2;
      typeColumnOn = false;
      console.error(`Simpro refused the Type column too (${e2.message}); carrying on without it. Projects will be found by name instead.`);
      [pending, progress, schedules] = await fetchOpen(jobColumns());
    }
  }

  if (env('DEBUG') === '1') {
    console.log(`[debug] ${schedules.length} schedule entries between ${from} and ${to}; first two as Simpro sent them:`);
    console.log(JSON.stringify(schedules.slice(0, 2), null, 1));
  }

  const jobs = [...pending, ...progress].map(normaliseJob);
  const jobMap = new Map(jobs.map((j) => [j.id, j]));

  // Only entries of type "job" (or with no type) point at a job. Activities like "Training" don't.
  const isJobEntry = (s) => !s.Type || String(s.Type).toLowerCase() === 'job';

  // Scheduled jobs that are not in the open (Pending/Progress) lists, such as a job in another stage:
  // look each one up so the board shows its real name instead of a reference number.
  const todayStr = ymd(today);
  const missing = new Set();
  for (const s of schedules) {
    const id = isJobEntry(s) ? scheduleJobId(s) : null;
    if (id && s.Date >= todayStr && !jobMap.has(id)) missing.add(id);
  }
  const extra = new Map();
  for (const id of [...missing].slice(0, 40)) {
    const j = await lookupJob(id);
    if (j) extra.set(id, j);
  }

  const hhmm = (t) => {
    const m = /(\d{1,2}):(\d{2})/.exec(t || '');
    return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
  };

  // One board entry per time block, so a job split across the day (morning and afternoon) shows both.
  const entries = schedules.flatMap((s) => {
    const jobId = isJobEntry(s) ? scheduleJobId(s) : null;
    const job = (jobId && (jobMap.get(jobId) || extra.get(jobId))) || null;
    const blocks = Array.isArray(s.Blocks) && s.Blocks.length ? s.Blocks : [null];
    return blocks.map((b) => ({
      date: s.Date,
      start: hhmm(b?.ISO8601StartTime || b?.StartTime),
      end: hhmm(b?.ISO8601EndTime || b?.EndTime),
      staff: s.Staff?.Name || 'Unassigned',
      type: s.Type || '',
      jobId: job ? job.id : jobId,
      title: job ? job.name : (jobId ? '' : s.Reference || s.Type || 'Scheduled item'),
      customer: job?.customer || '',
      site: job?.site || '',
      siteId: job?.siteId || 0,
      status: job?.status || '',
    }));
  });

  // Tech-notes jobs that are not in Pending/Progress (for example already Complete in Simpro).
  const notesExtra = [];
  for (const stage of CFG.notesStages) {
    try {
      const rows = await simproList('/jobs/', {
        Stage: stage, columns: jobColumns(),
        DateIssued: `between(${ymd(addDays(today, -CFG.notesDays))},${ymd(today)})`,
      });
      rows.map(normaliseJob).filter((j) => CFG.notesRegex.test(j.status) || CFG.returnRegex.test(j.status)).forEach((j) => notesExtra.push(j));
    } catch (e) {
      console.error(`Could not look for tech-notes jobs in stage "${stage}": ${e.message}`);
    }
  }
  if (env('DEBUG') === '1') {
    const seen = new Map();
    [...jobs, ...notesExtra].forEach((j) => seen.set(`${j.stage} / ${j.status}`, (seen.get(`${j.stage} / ${j.status}`) || 0) + 1));
    console.log('[debug] jobs by stage / status:', JSON.stringify([...seen]));
  }

  const payload = assemble(jobs, entries, await completeCount(), notesExtra);
  payload.toInvoice = await invoiceList();
  payload.map = buildMap(entries, payload.parts);
  return payload;
}

// Looks up one job by ID (cached for the life of the server, since names rarely change).
const jobLookupCache = new Map();
async function lookupJob(id) {
  if (jobLookupCache.has(id)) return jobLookupCache.get(id);
  let job = null;
  try {
    const { data } = await simproGet(`/jobs/${id}?columns=${jobColumns()}`);
    job = data && data.ID ? normaliseJob(data) : null;
  } catch (e) {
    /* job not readable: the board falls back to the reference text */
  }
  jobLookupCache.set(id, job);
  await sleep(120);
  return job;
}

function assemble(jobs, entries, completeTotal = null, notesExtra = []) {
  const scheduledIds = new Set(entries.map((e) => e.jobId).filter(Boolean));
  const unscheduled = jobs.filter((j) => !scheduledIds.has(j.id));
  const parts = jobs.filter((j) => CFG.partsRegex.test(j.status));
  const partsOrdered = parts.filter((j) => CFG.orderedRegex.test(j.status));
  const partsNeed = parts.filter((j) => !CFG.orderedRegex.test(j.status));

  // Jobs waiting on tech notes, grouped by the technician who was booked on them
  // (people booked up to today if there are any, otherwise whoever is booked at all).
  const todayKey = ymd(new Date());
  const byTech = new Map();
  const notesJobs = [...new Map([...jobs, ...notesExtra].filter((j) => CFG.notesRegex.test(j.status)).map((j) => [j.id, j])).values()];
  notesJobs.forEach((j) => {
    // the technician set on the job first; otherwise whoever is booked on it in the schedule
    const es = entries.filter((e) => e.jobId === j.id && hasLetters(e.staff) && e.staff !== 'Unassigned');
    const done = es.filter((e) => e.date <= todayKey);
    const names = j.tech ? [j.tech] : [...new Set((done.length ? done : es).map((e) => e.staff))];
    if (process.env.DEBUG === '1') console.log(`[debug] notes job #${j.id} status="${j.status}" stage=${j.stage} Technician field="${j.techRaw || ''}" bookings found=${es.length} -> ${names.length ? names.join(', ') : 'No technician'}`);
    (names.length ? names : ['No technician']).forEach((n) => {
      if (!byTech.has(n)) byTech.set(n, []);
      byTech.get(n).push({ id: j.id, name: j.name, customer: j.customer, site: j.site, status: j.status });
    });
  });
  const techNotes = [...byTech].map(([tech, list]) => ({ tech, jobs: list }))
    .sort((a, b) => (a.tech === 'No technician') - (b.tech === 'No technician') || b.jobs.length - a.jobs.length || a.tech.localeCompare(b.tech));

  const todayStr = ymd(new Date());
  const byDay = {};
  for (const e of entries) {
    if (e.date < todayStr) continue; // past entries only count towards "scheduled"
    (byDay[e.date] ||= []).push(e);
  }
  const schedule = Object.keys(byDay)
    .sort()
    .map((date) => ({
      date,
      entries: byDay[date].sort((a, b) => (a.start + a.staff).localeCompare(b.start + b.staff)),
    }));

  // Project jobs (Simpro job type "Project") with their upcoming bookings, soonest first; unbooked ones last.
  const isProject = (j) => (j.type ? CFG.projectRegex.test(j.type) : CFG.projectRegex.test(j.name));
  const upcoming = {};
  for (const e of entries) {
    if (e.date < todayStr || !e.jobId) continue;
    (upcoming[e.jobId] ||= []).push(e);
  }
  const projects = jobs.filter(isProject).map((j) => {
    const es = (upcoming[j.id] || []).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
    const dates = [...new Set(es.map((e) => e.date))];
    return {
      id: j.id, name: j.name, customer: j.customer, site: j.site, status: j.status, due: j.due,
      next: es[0] ? { date: es[0].date, start: es[0].start, end: es[0].end, staff: es[0].staff } : null,
      dates: dates.slice(0, 8), bookings: es.length,
    };
  }).sort((a, b) => {
    if (a.next && b.next) return (a.next.date + a.next.start).localeCompare(b.next.date + b.next.start);
    if (a.next) return -1;
    if (b.next) return 1;
    return (a.due || '9').localeCompare(b.due || '9');
  });

  // Every booking of a project job in the loaded window (past days too), by day, for the project calendar.
  const projectIds = new Set(projects.map((p) => p.id));
  const projectDays = {};
  for (const e of entries) {
    if (!e.jobId || !projectIds.has(e.jobId)) continue;
    const day = (projectDays[e.date] ||= []);
    if (!day.some((x) => x.id === e.jobId)) day.push({ id: e.jobId, status: e.status });
  }

  // Jobs past their due date, and jobs due in the next 7 days (for the "needs attention" panel).
  const weekAhead = ymd(addDays(new Date(), 7));
  const byDue = (a, b) => a.due.localeCompare(b.due);
  const overdue = jobs.filter((j) => j.due && j.due < todayStr).sort(byDue);
  const dueSoon = jobs.filter((j) => j.due && j.due >= todayStr && j.due <= weekAhead).sort(byDue);

  // ---- extra figures for the second screen ----
  const cleanStatus = (x) => String(x || 'No status').replace(/^Job\s*:\s*/i, '').trim() || 'No status';
  const tally = (list, key) => {
    const m = new Map();
    list.forEach((x) => { const k = key(x); m.set(k, (m.get(k) || 0) + 1); });
    return [...m].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  };
  const mins = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

  // Next 7 days: bookings and distinct jobs per day.
  const week = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(new Date(), i);
    const ds = ymd(d);
    const list = byDay[ds] || [];
    week.push({ date: ds, dow: d.toLocaleDateString('en-NZ', { timeZone: CFG.timeZone, weekday: 'short' }), bookings: list.length, jobs: new Set(list.map((e) => e.jobId).filter(Boolean)).size });
  }

  // Today by person: bookings and booked hours.
  const staffToday = {};
  (byDay[todayStr] || []).forEach((e) => {
    const r = (staffToday[e.staff] ||= { name: e.staff, bookings: 0, mins: 0 });
    r.bookings++;
    const a = mins(e.start), b = mins(e.end);
    if (a !== null && b !== null && b > a) r.mins += b - a;
  });

  // Oldest open jobs, by the date they were issued.
  const dayMs = 86400000;
  const nowMs = Date.now();
  const oldest = jobs.filter((j) => j.issued).sort((a, b) => a.issued.localeCompare(b.issued)).slice(0, 12)
    .map((j) => ({ ...j, ageDays: Math.max(0, Math.floor((nowMs - Date.parse(j.issued)) / dayMs)) }));

  const pendingN = jobs.filter((j) => /^pending$/i.test(j.stage)).length;
  const progressN = jobs.filter((j) => /^progress$/i.test(j.stage)).length;

  return {
    generatedAt: new Date().toISOString(),
    mock: CFG.mock,
    timeZone: CFG.timeZone,
    technicians: [...new Set(CFG.technicians.length ? CFG.technicians : [...entries.map((e) => e.staff), ...jobs.map((j) => j.tech)].filter((n) => n && n !== 'Unassigned'))]
      .filter((n) => hasLetters(n) && !CFG.techExclude.includes(String(n).toLowerCase())).sort((a, b) => a.localeCompare(b)),
    counts: { pending: pendingN, progress: progressN, complete: completeTotal },
    techNotes,
    returnVisits: [...new Map([...jobs, ...notesExtra].filter((j) => CFG.returnRegex.test(j.status)).map((j) => [j.id, j])).values()],
    byStatus: tally(jobs, (j) => cleanStatus(j.status)),
    topCustomers: tally(jobs.filter((j) => j.customer), (j) => j.customer).slice(0, 8),
    week,
    staffToday: Object.values(staffToday).sort((a, b) => b.mins - a.mins),
    oldest,
    windowDays: { back: CFG.daysBack, forward: CFG.daysForward },
    stats: {
      openJobs: jobs.length,
      unscheduled: unscheduled.length,
      needParts: parts.length,
      partsNeed: partsNeed.length,
      partsOrdered: partsOrdered.length,
      techNotes: new Set(techNotes.flatMap((t) => t.jobs.map((j) => j.id))).size,
      scheduledToday: (byDay[todayStr] || []).length,
      overdue: overdue.length,
      dueSoon: dueSoon.length,
    },
    schedule,
    projects,
    projectDays,
    unscheduled,
    parts,
    partsNeed,
    partsOrdered,
    overdue: overdue.slice(0, 40),
    dueSoon: dueSoon.slice(0, 40),
  };
}

// ---- mock data, so the page can be previewed without Simpro ---------------------
function buildMock() {
  const today = new Date();
  const customers = ['Harbour Plumbing', 'Maxwell Residence', 'Kiwi Foods Ltd', 'Coastal Dental', 'Te Rau School', 'Parks & Co'];
  const sites = ['12 Devon St', '88 Carrington Rd', 'Unit 4, Ngamotu Rd', '7 Gill St', 'Main Block', 'Cnr Eliot & Powderham'];
  const names = ['Switchboard upgrade', 'Heat pump install', 'Hot water cylinder swap', 'Fire alarm service', 'Rewire kitchen', 'LED retrofit', 'Backflow test', 'Roof leak repair'];
  const statuses = ['On Site', 'In Progress', 'Awaiting Parts', 'Tech Notes Required', 'Pending Start', 'Tech Notes Required'];
  const staff = ['Sam T', 'Aroha K', 'Dev P', 'Liam R'];
  const jobs = names.concat(['Gas fit-off', 'Pump servicing', 'Sensor install', 'Drain camera']).map((n, i) => ({
    id: 4100 + i,
    name: n,
    customer: customers[i % customers.length],
    site: sites[i % sites.length],
    status: statuses[i % statuses.length],
    stage: i % 5 === 4 ? 'Pending' : 'Progress',
    type: i % 3 === 0 ? 'Project' : 'Service',
    due: ymd(addDays(today, 3 + i)),
    issued: ymd(addDays(today, -10 - i)),
  }));
  const entries = [];
  jobs.slice(0, 7).forEach((j, i) => {
    const d = addDays(today, Math.floor(i / 4)); // first four jobs today, the rest tomorrow
    const h = 7 + (i % 3) * 2;
    entries.push({
      date: ymd(d),
      start: `${String(h).padStart(2, '0')}:30`,
      end: `${String(h + 2).padStart(2, '0')}:30`,
      staff: staff[i % staff.length],
      type: 'job',
      jobId: j.id,
      title: j.name,
      customer: j.customer,
      site: j.site,
      status: j.status,
    });
  });
  // a few extra project bookings across the month, so the sample project calendar has something in it
  [0, 3, 6, 9].forEach((k, n) => [3, 6, 10, 15].forEach((off, m) => {
    if ((n + m) % 2) return;
    const j = jobs[k], d = addDays(today, off + n);
    entries.push({ date: ymd(d), start: '09:00', end: '11:00', staff: staff[(n + m) % staff.length], type: 'job', jobId: j.id, title: j.name, customer: j.customer, site: j.site, status: j.status });
  }));
  const payload = assemble(jobs, entries, 148);
  payload.toInvoice = names.map((n, i) => ({ id: 4000 + i, name: n, customer: customers[i % customers.length], site: sites[i % sites.length], status: 'Complete', issued: ymd(addDays(today, -45 + i * 3)), due: '' }));
  // Made-up positions for the sample sites, so the sample board can show a map too.
  const spots = {
    '12 Devon St': [-39.0588, 174.0725], '88 Carrington Rd': [-39.0702, 174.0431], 'Unit 4, Ngamotu Rd': [-39.0605, 174.0410],
    '7 Gill St': [-39.0561, 174.0652], 'Main Block': [-39.0480, 174.0899], 'Cnr Eliot & Powderham': [-39.0617, 174.0839],
  };
  const todayStr = ymd(today);
  const pins = [];
  entries.filter((e) => e.date === todayStr).forEach((e) => {
    const s = spots[e.site];
    if (!s) return;
    const job = { id: e.jobId, title: e.title, customer: e.customer, staff: e.staff, start: e.start, end: e.end, parts: CFG.partsRegex.test(e.status), status: e.status };
    const pin = pins.find((p) => p.site === e.site);
    if (pin) { pin.jobs.push(job); pin.parts = pin.parts || job.parts; }
    else pins.push({ n: pins.length + 1, site: e.site, lat: s[0], lng: s[1], parts: job.parts, jobs: [job] });
  });
  payload.map = { enabled: CFG.mapOn, tiles: CFG.mapTiles, attribution: CFG.mapAttribution, pins, total: pins.reduce((a, p) => a + p.jobs.length, 0), placed: pins.reduce((a, p) => a + p.jobs.length, 0), pending: 0 };
  return payload;
}

// ---- cache + server ------------------------------------------------------------
let cache = { at: 0, value: null, inflight: null };

async function getDashboard() {
  if (cache.value && Date.now() - cache.at < CFG.cacheSeconds * 1000) return cache.value;
  if (!cache.inflight) {
    cache.inflight = (CFG.mock ? Promise.resolve(buildMock()) : buildLive())
      .then((v) => {
        v.generatedAt = Date.now();
        cache = { at: Date.now(), value: v, inflight: null };
        return v;
      })
      .catch((e) => {
        cache.inflight = null;
        if (cache.value) return { ...cache.value, stale: true }; // serve last good data
        throw e;
      });
  }
  return cache.inflight;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
};

const onVercel = !!process.env.VERCEL;
const KV_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const KV_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';

// Hide/show and "wake" state. On your own computer it lives in memory. On Vercel each request may land on a different
// instance, so it needs a small shared store (Upstash Redis, via the Vercel Marketplace) - without one it still works, but only per instance.
let screensMem = { hidden: false, wakeUntil: 0 };
async function getScreens() {
  if (!KV_URL) return screensMem;
  try {
    const r = await fetch(`${KV_URL}/get/dashboard_screens`, { headers: { Authorization: `Bearer ${KV_TOKEN}` } });
    const j = await r.json();
    return j.result ? JSON.parse(j.result) : { hidden: false, wakeUntil: 0 };
  } catch (e) { console.error(`Screen state store: ${e.message}`); return screensMem; }
}
async function setScreens(st) {
  screensMem = st;
  if (!KV_URL) return;
  try {
    await fetch(KV_URL, { method: 'POST', headers: { Authorization: `Bearer ${KV_TOKEN}` }, body: JSON.stringify(['SET', 'dashboard_screens', JSON.stringify(st), 'EX', '86400']) });
  } catch (e) { console.error(`Screen state store: ${e.message}`); }
}

async function handle(req, res) {
  {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json') => {
      // On Vercel the CDN shares one copy of the data between every screen for CACHE_SECONDS.
      const cc = onVercel && code === 200 && url.pathname === '/api/dashboard' ? `public, s-maxage=${CFG.cacheSeconds}, stale-while-revalidate=60` : 'no-store';
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': cc });
      // Strings and file Buffers go out as-is; everything else is JSON.
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };

    // The pages themselves hold no data, so only the data and control endpoints need the key.
    const isData = url.pathname.startsWith('/api/') || url.pathname === '/hide' || url.pathname === '/show';
    if (onVercel && !CFG.accessKey) {
      return send(503, 'Set DASHBOARD_ACCESS_KEY in the Vercel project settings first - this dashboard shows customer and job names and must not be public.', 'text/plain');
    }
    if (isData && CFG.accessKey && url.searchParams.get('key') !== CFG.accessKey) {
      return send(401, 'Access key required', 'text/plain');
    }

    // Hide/show both TV screens. Kept in memory, so a server restart always shows the screens again.
    // /api/screens?hidden=1|0|toggle sets it (no parameter just reads it); /hide and /show are phone-friendly shortcuts.
    if (url.pathname === '/api/screens' || url.pathname === '/hide' || url.pathname === '/show') {
      const want = url.pathname === '/hide' ? '1' : url.pathname === '/show' ? '0' : url.searchParams.get('hidden');
      let st = await getScreens();
      if (want === '1') st = { hidden: true, wakeUntil: 0 };
      else if (want === '0') st = { ...st, hidden: false };
      else if (want === 'toggle') st = { ...st, hidden: !st.hidden };
      // a key press on a logo screen: show the board again, and (outside opening hours) keep it up for WAKE_MINUTES
      if (url.pathname === '/api/screens' && url.searchParams.get('wake') === '1') st = { hidden: false, wakeUntil: Date.now() + CFG.wakeMinutes * 60000 };
      if (want || url.searchParams.get('wake') === '1') await setScreens(st);
      if (url.pathname !== '/api/screens') {
        return send(200, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:20px system-ui;background:#070b0f;color:#f8f8f8;padding:2rem"><h2>Screens ${st.hidden ? 'hidden' : 'showing'}</h2><p><a style="color:#29b6d6" href="${st.hidden ? '/show' : '/hide'}${CFG.accessKey ? '?key=' + encodeURIComponent(CFG.accessKey) : ''}">${st.hidden ? 'Show them again' : 'Hide them'}</a></p>`, 'text/html; charset=utf-8');
      }
      return send(200, { hidden: st.hidden, wakeLeftMs: Math.max(0, st.wakeUntil - Date.now()), pollMs: KV_URL || !onVercel ? (onVercel ? 8000 : 3000) : 8000 });
    }

    if (url.pathname === '/api/dashboard') {
      try {
        return send(200, await getDashboard());
      } catch (e) {
        console.error(e.message);
        return send(502, { error: 'Could not reach Simpro. Check server logs.' });
      }
    }

    // /tv and /?tv=1 both open the wall-display page
    const wantsTv2 = url.pathname === '/tv2' || (url.pathname === '/' && url.searchParams.get('tv') === '2');
    const wantsTv = url.pathname === '/tv' || url.pathname === '/' ;
    // /fleet opens the simulated vehicle-tracking demo screen
    const file = wantsTv2 ? 'tv2.html' : wantsTv ? 'tv.html' : url.pathname === '/fleet' ? 'fleet.html' : url.pathname === '/classic' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(__dirname, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!full.startsWith(path.join(__dirname, 'public'))) return send(403, 'Forbidden', 'text/plain');
    fs.readFile(full, (err, buf) => {
      if (err) return send(404, 'Not found', 'text/plain');
      send(200, buf, MIME[path.extname(full)] || 'application/octet-stream');
    });
  }
}

module.exports = handle; // Vercel calls this (see api/index.js)

if (require.main === module) http.createServer(handle).listen(CFG.port, () => {
    console.log(`Simpro dashboard on http://localhost:${CFG.port} ${CFG.mock ? '(SAMPLE DATA)' : '(live)'}`);
    console.log(`  TV screen:   http://localhost:${CFG.port}/?tv=1`);
    console.log(`  Stats screen: http://localhost:${CFG.port}/tv2`);
    console.log(`  Fleet demo:  http://localhost:${CFG.port}/fleet`);
    startupCheck().catch((e) => console.error('Startup check failed:', e.message));
  });

// ---- startup check: says in plain English whether Simpro is set up right -------
async function startupCheck() {
  const say = (m) => console.log(`  ${m}`);
  console.log(envFileFound ? 'Settings: read from .env' : 'Settings: no .env file found next to server.js');

  if (CFG.mock) {
    say('SIMPRO_BUILD_URL is empty, so the board shows SAMPLE DATA.');
    say(envFileFound
      ? 'Open .env and fill in SIMPRO_BUILD_URL and SIMPRO_API_KEY, then restart.'
      : 'Copy .env.example to .env, fill in SIMPRO_BUILD_URL and SIMPRO_API_KEY, then restart.');
    return;
  }

  if (!/^https?:\/\//i.test(CFG.base)) say(`WARNING: SIMPRO_BUILD_URL should start with https:// (it is "${CFG.base}").`);
  if (CFG.apiKey) {
    if (/[…\s]|\.\.\./.test(CFG.apiKey) || CFG.apiKey.length < 20) {
      say('WARNING: SIMPRO_API_KEY looks shortened or has spaces in it. Copy the FULL token (not the shortened one shown on screen).');
    }
    say(`Using API key ending in ...${CFG.apiKey.slice(-4)} (${CFG.apiKey.length} characters).`);
  } else if (CFG.clientId && CFG.clientSecret) {
    say('Using client ID and secret (OAuth).');
  } else {
    say('PROBLEM: no SIMPRO_API_KEY (or client ID and secret) found, so Simpro will refuse requests.');
  }

  try {
    const { data } = await simproGet('/jobs/?pageSize=1');
    say(`Simpro connection OK${Array.isArray(data) ? '' : ' (unexpected reply shape)'}. The board is showing live data.`);
  } catch (e) {
    const m = /(\d{3})/.exec(e.message);
    const code = m ? m[1] : '';
    const why = {
      401: 'Simpro rejected the key. It is wrong, incomplete or was refreshed. Get the full token again.',
      403: 'The key is valid but not allowed to read jobs. Ask your Simpro admin to widen its access.',
      404: 'Address or company wrong. Check SIMPRO_BUILD_URL, and SIMPRO_COMPANY_ID (0 is for single-company builds).',
    }[code];
    say(`PROBLEM talking to Simpro: ${e.message}`);
    if (why) say(why);
    else if (!code) say('Could not reach the address at all. Check SIMPRO_BUILD_URL spelling and this computer\'s internet connection.');
  }
}
