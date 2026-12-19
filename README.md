# Simpro Job Board

A read-only dashboard showing the job schedule, unscheduled jobs, and jobs waiting on parts.
Staff open a web page; they never log in to Simpro. The server holds the credentials.

## Try it with sample data

    node server.js

Open http://localhost:3000. With no Simpro settings it runs on sample data (a banner says so).

## TV mode

Open `http://<server-address>:3000/?tv=1` (or `/tv`) in each TV's browser. If you set
`DASHBOARD_ACCESS_KEY`, add it: `/?tv=1&key=<value>`.

- Dark, large-text layout with no scrolling, built for a wall screen (works at 720p and 1080p).
- The schedule is a day timeline: one row per person, hours across the top, a red "now" line.
  It shows today only and moves on to the next day by itself after midnight.
- Blue blocks are normal jobs; amber blocks are jobs flagged as needing parts.
- Unscheduled jobs and jobs needing parts sit beside it, with a "+N more" line when the list is longer
  than the screen. Data refreshes every 2 minutes, and if the connection drops it keeps showing the
  last data with a small "Offline" note.
- Tune the refresh rate at the top of the script in `public/tv.html`.

Tip: put the TV browser in full screen (F11 or the browser's kiosk/full-screen option) and turn off
the TV's sleep timer.

## Fleet tracking demo (second screen)

Open `http://<server-address>:3000/fleet` on the other TV. It is a simulated vehicle-tracking screen:
eight made-up vehicles drive around a stylised map, visit job sites, and raise geofence, speeding and
idling alerts. It needs no Simpro connection and no internet, and it is labelled "DEMO · SIMULATED".
It is a look-alike for demonstration only. It does not use simTRAC data. Showing real vehicles would
need access to simTRAC's own data, which this project doesn't have.

You can also open `public/fleet.html` straight from the folder, with no server running.

## Test against a simulated Simpro API

`mock-simpro.js` is a fake Simpro server that behaves like the real API (Bearer auth, the jobs and
schedules endpoints, `Stage` and `Date=between(...)` filters, 250-row pages with `Result-Pages`
headers). It exercises the same code the live dashboard uses.

    # terminal 1
    node mock-simpro.js

    # terminal 2
    SIMPRO_BUILD_URL=http://localhost:4010 SIMPRO_API_KEY=test-key node server.js

Options for the simulator: `MOCK_JOBS=800` (more jobs, to test paging), `FLAKY=1` (every 7th request
returns 429, to test retries), `MOCK_API_KEY=...` (change the expected key). Use a wrong key to see the
error path (the dashboard returns a 502 and logs the Simpro status).

Note the simulator follows my reading of the Simpro API, so it proves the dashboard logic works, not
that your build matches it. Final confirmation needs a real key.

## Go live

1. In Simpro (System > Setup > Integrations > API) create an API key or application. Ask for read-only access if your plan allows it.
2. Copy `.env.example` to `.env`, fill in `SIMPRO_BUILD_URL` and the key (or client ID/secret).
3. Start it with `node server.js`. The server reads `.env` by itself, and on startup it prints in plain English whether
   Simpro accepted the key (and what to fix if not).
4. Host it somewhere always on (a small VPS, Render, Fly.io, Railway) and put it behind HTTPS.

## Keeping it private

The page shows customer names and sites. Set `DASHBOARD_ACCESS_KEY` and share the link as
`https://your-host/?key=<value>`, or put the site behind your company network/VPN.

## How things are worked out

- **Schedule**: Simpro schedule entries from today onward, grouped by day, with staff and times.
- **Unscheduled**: open jobs (Pending or In Progress stage) with no schedule entry between
  `SCHEDULE_DAYS_BACK` days ago and `SCHEDULE_DAYS_FORWARD` days ahead.
- **Need to order / Parts ordered**: open jobs whose status name matches `PARTS_STATUS_REGEX`, split in two:
  statuses matching `PARTS_ORDERED_REGEX` (default: ordered, on order, back order, received, arrived) go in
  "Parts ordered"; everything else goes in "Need to order". Change the patterns to match your statuses.

## Please check against your build

I wrote the Simpro calls from the published API shape, but could not test against a live build.
Field names (schedule `Reference`, `Blocks`, job `Status`) and filters (`Stage`, `Date=between(...)`)
are the first things to check if a panel looks empty. Errors are logged by the server.

## Troubleshooting (read the Terminal window when the server starts)

- **"SAMPLE DATA"**: `SIMPRO_BUILD_URL` was not found. Check `.env` is in the same folder as `server.js`.
- **401**: the token is wrong or incomplete. Copy the FULL token (the screen only shows a shortened one).
- **403**: the key cannot read jobs. Ask your Simpro admin to widen its access.
- **404 / "could not reach the address"**: check `SIMPRO_BUILD_URL` and `SIMPRO_COMPANY_ID` (0 for single-company builds).

## Logo

The logo is `public/logo.png` (transparent background). Replace that file to change it.

## If the schedule looks wrong

Start the server with `DEBUG=1 node server.js`. Each time it fetches data it prints the first two schedule
entries exactly as Simpro sent them (staff, job references and times, no keys). Compare those with what the board shows,
or copy them to whoever is helping you. Remove `DEBUG=1` afterwards.

## Job map

The TV screen shows a map of today's job sites underneath the schedule, with a "Needs attention" panel
(overdue jobs and jobs due in the next 7 days) beside it.

- Each numbered pin is one site with work today. Amber pins have a job that needs parts.
- **Where positions come from:** Simpro's GPS position for the site if it has one. Otherwise the street
  address is looked up once and remembered in `geocache.json`, so each site is only looked up the first time.
  New sites can take a few seconds to appear (the board says "locating..." meanwhile).
- **Privacy:** the address lookup sends site addresses to OpenStreetMap's free Nominatim service, and the TV
  loads map pictures from OpenStreetMap. To keep addresses on your own computer set `GEOCODE=off` in `.env`.
  To hide the map entirely set `MAP=off`.
- **Needs internet:** the TV's browser must be able to reach the internet for the map pictures (tiles).
  Without it the pins still show, on a blank background.
- OpenStreetMap's free tiles are meant for light use, which a couple of office screens is. If you want a
  commercial map provider, set `MAP_TILE_URL` and `MAP_ATTRIBUTION` in `.env`.
- Delete `geocache.json` if you ever need to force every site to be looked up again.

### Zooming the map

Add options to the TV address: `http://<server>:3000/?tv=1&zoom=1` zooms in one level (`&zoom=2` two levels,
`&zoom=-1` zooms out). `&interactive=1` lets you drag and zoom the map with a mouse, handy when the TV is driven from
a computer. Interactive changes reset when the board refreshes with new job locations.

### Screen size

Both TV pages are built 20% smaller than before, so the TV browser should be left at 100% zoom. To fine-tune,
add `&scale=` to the address: `http://<server>:3000/?tv=1&scale=0.7` is smaller, `&scale=1` is the original size.
On the fleet screen use `?scale=0.9` (it has no other options).

## Second TV screen: job status (`/tv2`)

Open `http://<mac-ip>:3000/tv2` on the second TV. Header: Pending and In progress counts, a **Sync countdown** (time until the
next fetch from the server; both TVs have one) and a view indicator. Left: **Return visit needed** and **Unscheduled** lists.
The right side swaps every 40 seconds (`&swap=60` for 60 seconds) between two views:

- **Projects**: open jobs whose Simpro job type matches `PROJECT_TYPE_REGEX` (default `project`), soonest booking first with date,
  time, technician, other dates and due date (five per page, paging every 10 seconds, `&cycle=15`). Underneath, a **monthly calendar** of
  project bookings showing just the job numbers, coloured by status (this month, then next month on alternate visits).
- **Scheduling and invoicing**: the next working day's schedule, and the **To invoice** list (jobs in `INVOICE_STAGE`, longest waiting
  first; 30 are fetched every 10 minutes).

The server loads bookings for the whole current and next month (more if `SCHEDULE_DAYS_FORWARD` reaches further). The schedule
timelines show each person's booked hours, and job text wraps inside the blocks. Same `&scale=` option as the first screen.
Restart the server after updating (`server.js` changed).

## Tech notes required (TV 1, bottom)

The job map has been replaced by one box per technician listing jobs whose Simpro status matches
`NOTES_STATUS_REGEX` (default: `tech.?notes?|notes?\s*required`, so a status called "Tech Notes Required" works).
A job appears under the technician(s) booked on it; jobs nobody is booked on go under "Unassigned".
These jobs are also coloured pink on the schedule. The map is now off by default (`MAP=on` turns the lookups back on,
but the TV page no longer shows it), so no site addresses are sent to OpenStreetMap.

## Header flags, opening hours

- **Overdue** (pulsing red) and **To invoice** (pulsing green, jobs in `INVOICE_STAGE`, default Complete) sit in the TV 1 header.
- Both TVs show the drifting Stealth logo outside **Mon-Fri 7am-6pm** (server timezone). Change with `&hours=8-17` on the address; `&always=1` turns it off.
  Nothing is fetched from Simpro while the logo is showing.

## TV 2 afternoon view, return visits, chime

- From 2:30pm Mon-Fri (change with `&flip=15:00`, turn off with `&flip=off`) TV 2 swaps its charts for the next working day's schedule (Friday shows Monday).
- **Return visit needed** is a list on TV 2 (statuses matching `RETURN_STATUS_REGEX`, default `return visit|revisit|call back`).
- TV 1 plays a short chime and flashes the box when a job moves into tech notes (bright two notes) or goes overdue (lower two notes).
  Browsers only allow sound after one click or button press on the page: after a restart press OK or click once, and a small bell note in the corner confirms it.
  `&sound=0` turns the chime off. The chime can lag by up to 2 minutes (the board refreshes every 2 minutes).

## Logo screen: hide button and after-hours wake

- The **Hide screens** button on TV 1 (bottom right) sends both TVs to the Stealth logo. The logo screen says "Press any button to view Job Board".
  A button press (remote, keyboard, click or touch) on either TV brings the board back on both.
- Outside opening hours (Mon-Fri 7am-6pm) both TVs show the logo. A button press on either one wakes both for `WAKE_MINUTES` (default 30)
  after the last press, then they drop back to the logo. Phone shortcuts: `/hide` and `/show`.

The logo screen is an animated screensaver (`public/screensaver.js`): spinning snowflakes at different depths, a slow aurora, twinkling stars,
shooting stars, and the Stealth logo with a glow, a light sweep and sparkles. It only animates while the logo screen is showing.


## Hosting on Vercel

The same code runs on Vercel (`api/index.js` + `vercel.json` are included; `.vercelignore` keeps `.env` out of the upload).

1. Put the project in a GitHub repo (do not commit `.env`) and import it in Vercel, or run `npx vercel` in the folder.
2. In the project's Environment Variables add `SIMPRO_BUILD_URL`, `SIMPRO_API_KEY` (or the client ID/secret), `SIMPRO_COMPANY_ID`,
   `DASHBOARD_TIMEZONE=Pacific/Auckland` and **`DASHBOARD_ACCESS_KEY`** (any long random string). On Vercel the site refuses to
   serve at all without an access key, because the board shows customer and job names.
3. Open the TVs with the key on the address: `https://your-app.vercel.app/tv?key=<your key>` and `/tv2?key=<your key>`.
4. Hide/wake buttons need a shared store: add **Upstash Redis** from the Vercel Marketplace (it sets `KV_REST_API_URL` and
   `KV_REST_API_TOKEN` for you). Without it they still work but may be inconsistent between screens. On Vercel the TVs check
   this every 8 seconds instead of 3.
5. Simpro data is cached at Vercel's edge for `CACHE_SECONDS` and shared between all screens. Each refresh can take several
   Simpro calls, so keep `maxDuration` (60 s) in `vercel.json`.
