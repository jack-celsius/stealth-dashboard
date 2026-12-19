// Fake Simpro REST API for testing the dashboard's live code path. Needs Node 18+.
//
//   node mock-simpro.js                       (listens on :4010)
//   SIMPRO_BUILD_URL=http://localhost:4010 SIMPRO_API_KEY=test-key node server.js
//
// Mimics: Bearer auth, /api/v1.0/companies/{id}/jobs/ and /schedules/, the Stage and
// Date=between(a,b) filters, page/pageSize (max 250) with Result-Pages / Result-Total
// headers, and optional rate limiting (FLAKY=1 returns 429 on every 7th request).

const http = require('http');

const PORT = Number(process.env.MOCK_PORT || 4010);
const API_KEY = process.env.MOCK_API_KEY || 'test-key';
const FLAKY = process.env.FLAKY === '1';
const JOB_COUNT = Number(process.env.MOCK_JOBS || 320); // >250 so pagination is exercised

// ---- seeded random so runs are repeatable ----
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];

const ymd = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const today = new Date();

const companies = ['Harbour Plumbing', 'Kiwi Foods Ltd', 'Coastal Dental', 'Te Rau School', 'Parks & Co', 'Egmont Motors'];
const people = [['Alex', 'Maxwell'], ['Priya', 'Nair'], ['Tom', 'Walker'], ['Mere', 'Hohepa']];
const sites = ['12 Devon St', '88 Carrington Rd', 'Unit 4, Ngamotu Rd', '7 Gill St', 'Main Block', 'Cnr Eliot & Powderham'];
const works = ['Switchboard upgrade', 'Heat pump install', 'Hot water cylinder swap', 'Fire alarm service', 'Rewire kitchen', 'LED retrofit', 'Backflow test', 'Roof leak repair', 'Gas fit-off', 'Pump servicing'];
const SITE_SPOTS = [[-39.0588, 174.0725], [-39.0702, 174.0431], [-39.0605, 174.0410], [-39.0561, 174.0652], [-39.0480, 174.0899], [-39.0617, 174.0839]];
const statuses = [
  { ID: 1, Name: 'Job : In Progress' }, { ID: 2, Name: 'Job : Awaiting Parts' },
  { ID: 3, Name: 'Job : Parts Ordered' }, { ID: 4, Name: 'Job : Pending Start' },
  { ID: 5, Name: 'Job : Complete' }, { ID: 6, Name: 'Job : On Site' }, { ID: 7, Name: 'Job : Tech Notes Required' }, { ID: 8, Name: 'Job : Return Visit Needed' },
];
const staff = [{ ID: 11, Name: 'Sam Turei' }, { ID: 12, Name: 'Aroha Kingi' }, { ID: 13, Name: 'Dev Patel' }, { ID: 14, Name: 'Liam Ross' }];

const jobs = [];
for (let i = 0; i < JOB_COUNT; i++) {
  const stage = i < 150 ? 'Complete' : i % 9 === 0 ? 'Pending' : 'Progress';
  const useCompany = rnd() > 0.35;
  const [g, f] = pick(people);
  const status = stage === 'Complete' ? (i % 10 === 0 ? statuses[6] : statuses[4]) : stage === 'Pending' ? statuses[3] : pick([statuses[0], statuses[1], statuses[2], statuses[5], statuses[6], statuses[6], statuses[7]]);
  jobs.push({
    ID: 5000 + i,
    Name: i % 7 === 3 ? '' : `${pick(works)} #${i}`, // some jobs have no name, only a description
    Description: `<p>${pick(works)}</p>`,
    Customer: useCompany ? { ID: 1 + (i % 6), CompanyName: pick(companies), GivenName: '', FamilyName: '' } : { ID: 100 + i, CompanyName: '', GivenName: g, FamilyName: f },
    Site: { ID: 900 + (i % 6), Name: sites[i % 6] },
    Status: status,
    Stage: stage,
    Type: i % 6 === 0 ? 'Project' : 'Service',
    Technician: i % 5 === 0 ? null : { ID: staff[i % 4].ID, Name: staff[i % 4].Name },
    DateIssued: ymd(addDays(today, -30 + (i % 25))),
    DueDate: ymd(addDays(today, (i % 40) - 5)),
  });
}

// Schedule roughly 60% of the open jobs across the next 3 weeks, plus some past and non-job entries.
const schedules = [];
let sid = 1;
const open = jobs.filter((j) => j.Stage !== 'Complete');
open.forEach((j, i) => {
  if (rnd() < 0.4) return; // leave unscheduled
  const dayOffset = Math.floor(rnd() * 24) - 3;
  const h = 7 + Math.floor(rnd() * 8);
  schedules.push({
    ID: sid++,
    Type: 'job',
    Reference: `${j.ID}-1-1`,
    Staff: pick(staff),
    Date: ymd(addDays(today, dayOffset)),
    Blocks: [{ Hrs: 2, ISO8601StartTime: `${String(h).padStart(2, '0')}:00:00+13:00`, ISO8601EndTime: `${String(h + 2).padStart(2, '0')}:00:00+13:00`, ScheduleRate: { ID: 1, Name: 'Standard' } }],
  });
});
// Edge cases seen in real data: a scheduled job that is not in the open lists, and a day split into two blocks.
const todayStr = ymd(today);
schedules.push({
  ID: sid++, Type: 'job', Reference: `${jobs[3].ID}-1-1`, Staff: staff[0], Date: todayStr,
  Blocks: [
    { Hrs: 3, ISO8601StartTime: '07:30:00+13:00', ISO8601EndTime: '10:30:00+13:00' },
    { Hrs: 3, ISO8601StartTime: '13:00:00+13:00', ISO8601EndTime: '16:00:00+13:00' },
  ],
});
schedules.push({
  ID: sid++, Type: 'job', Reference: `${jobs[10].ID}-1-1`, Staff: staff[1], Date: todayStr,
  Blocks: [{ Hrs: 2, ISO8601StartTime: '09:00:00+13:00', ISO8601EndTime: '11:00:00+13:00' }],
}); // jobs[0..149] are Complete, so this one is outside the Pending/Progress lists
for (let d = 0; d < 5; d++) {
  schedules.push({ ID: sid++, Type: 'activity', Reference: 'Training day', Staff: pick(staff), Date: ymd(addDays(today, d + 1)), Blocks: [{ Hrs: 8, ISO8601StartTime: '08:00:00+13:00', ISO8601EndTime: '16:00:00+13:00' }] });
}

// ---- tiny filter support ----
function applyFilters(list, q, fields) {
  return list.filter((row) => {
    for (const [key, val] of q.entries()) {
      if (['page', 'pageSize', 'columns', 'orderby', 'search'].includes(key)) continue;
      if (!fields.includes(key)) continue;
      const between = /^between\((.+),(.+)\)$/.exec(val);
      if (key === 'Date' && between) {
        if (row.Date < between[1] || row.Date > between[2]) return false;
      } else if (String(row[key]) !== val) return false;
    }
    return true;
  });
}

let requests = 0;
http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const log = (code) => console.log(`${code} ${req.method} ${url.pathname}${url.search}`);
    const json = (code, body, headers = {}) => {
      log(code);
      res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    if (url.pathname !== '/geocode' && req.headers.authorization !== `Bearer ${API_KEY}`) return json(401, { errors: [{ message: 'Unauthorised' }] });
    requests += 1;
    if (FLAKY && requests % 7 === 0) return json(429, { errors: [{ message: 'Too many requests' }] }, { 'Retry-After': '1' });

    const site = /^\/api\/v1\.0\/companies\/(\d+)\/sites\/(\d+)\/?$/.exec(url.pathname);
    if (site) {
      const k = Number(site[2]) - 900; // site IDs are 900..905
      if (k < 0 || k > 5) return json(404, { errors: [{ message: 'Not found' }] });
      const spot = SITE_SPOTS[k];
      return json(200, {
        ID: 900 + k, Name: sites[k],
        Address: { Address: sites[k], City: 'New Plymouth', State: '', PostalCode: '4310', Country: 'New Zealand' },
        // Sites 0-2 carry GPS in Simpro; sites 3-5 only have an address, so the dashboard has to look them up.
        ...(k < 3 ? { GPS: { Latitude: spot[0], Longitude: spot[1] } } : {}),
      });
    }
    if (url.pathname === '/geocode') {
      // Stand-in for the address lookup service: finds a position for the address in ?q=
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const k = sites.findIndex((s) => q.includes(s.toLowerCase()));
      log(200);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(k < 0 ? [] : [{ lat: String(SITE_SPOTS[k][0]), lon: String(SITE_SPOTS[k][1]) }]));
    }

    if (process.env.REJECT_TECH === '1' && (url.searchParams.get('columns') || '').includes('Technician')) return json(400, { errors: [{ message: 'Unknown column' }] });
    const one = /^\/api\/v1\.0\/companies\/(\d+)\/jobs\/(\d+)\/?$/.exec(url.pathname);
    if (one) {
      const job = jobs.find((j) => j.ID === Number(one[2]));
      return job ? json(200, job) : json(404, { errors: [{ message: 'Not found' }] });
    }

    const m = /^\/api\/v1\.0\/companies\/(\d+)\/(jobs|schedules)\/?$/.exec(url.pathname);
    if (!m) return json(404, { errors: [{ message: 'Invalid route' }] });

    const rows = m[2] === 'jobs'
      ? applyFilters(jobs, url.searchParams, ['Stage', 'ID'])
      : applyFilters(schedules, url.searchParams, ['Date', 'Type']);

    const size = Math.min(Number(url.searchParams.get('pageSize') || 30), 250);
    const page = Math.max(Number(url.searchParams.get('page') || 1), 1);
    const slice = rows.slice((page - 1) * size, page * size);
    json(200, slice, { 'Result-Total': String(rows.length), 'Result-Pages': String(Math.max(Math.ceil(rows.length / size), 1)) });
  })
  .listen(PORT, () => console.log(`Fake Simpro API on http://localhost:${PORT} (key: ${API_KEY}, ${jobs.length} jobs, ${schedules.length} schedule entries${FLAKY ? ', FLAKY' : ''})`));
