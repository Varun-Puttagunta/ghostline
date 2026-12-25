# GHOSTLINE — Daily Lap

GHOSTLINE is a 3D formula-style racing game that runs in the browser. You drive an open-wheel car at over 300 km/h with three inputs: steer left, steer right, brake. Each UTC day there is one new procedurally generated circuit, and it is the same for everyone. A lap takes about 30 seconds, and you can restart as often as you like. Your best time goes on that day's leaderboard until UTC midnight.

## What makes it different

- **Braking points, not buttons.** The throttle is automatic. Grip rises with speed, so fast sweepers are flat out and slow corners need real braking. Lap time comes from where you brake and the line you take.
- **Ghost hunting.** You always race the ghost of the driver ranked just above your best. Beat them and the next ghost appears.
- **The track remembers.** Every wreck and wall scrape leaves a mark that persists for the day, so by evening the hard corners are visibly scarred. The Track view shows where the damage is concentrated.
- **Country battle.** Each country's score is the average of its 100 fastest human laps, so players who are not at the top still have a group to race for.
- **Share card.** A card shows the day number, your time, your percentile and a drawing of your racing line, with the braking zones marked.
- **House bots.** Each day has 22 deterministic AI drivers, always labelled BOT, so there is always a ghost to chase. Bots never count in the country battle.
- **No install.** The game runs in the browser with nothing to install and no build step. The 3D library is bundled with the site, so there are no requests to a CDN for it.

## Controls

| Action | Keys | Touch |
| --- | --- | --- |
| Steer | ← → or A D | Left and right pads |
| Brake | ↓, S or Space (also Shift, K, X) | BRAKE pad |
| Camera | C (chase, cockpit, top) | In Settings |
| Retry lap | R | Retry button |
| Menu | Esc | Menu button |
| Mute | M | — |

A gamepad works too: the stick or d-pad steers, and A or either trigger brakes. Settings has three layouts for the touch pads: brake on the right, on the left, or in the centre.

- Brake in a straight line before a slow corner, then turn in. Braking while turning hard gives you less turn-in.
- Too fast into a corner and the car runs wide.
- Kerbs are fine to use. Grass is slow.
- Clipping a wall costs speed. Hitting one head-on at speed ends the lap.
- DRS opens by itself on marked straights and raises the top speed. It closes when you brake.
- The shift lights and gears are for information only: the gearbox is automatic.

## Run it

**With the leaderboard server** (Node 20 or later, no dependencies):

```sh
npm start
```

Open http://localhost:8787. The server serves `public/` and a shared live leaderboard backed by JSON files in `./data`.

- `PORT` sets the listening port (default `8787`).
- `DATA_DIR` sets where day files are written (default `./data`, resolved against the working directory). Each day is stored as `day-<dayKey>.json`.

**As static files:** serve the `public/` folder from any static host or sub-path. The game then runs in solo mode: times and crash marks are saved on the device, and the house bots are the opponents.

**Development:** add `#day-12` to the URL to load the circuit for day 12.

## Tests

```sh
npm test
```

This runs `node --test tests/*.test.js`: unit tests for the simulation core, leaderboard logic, countries and the server.

```sh
node tests/e2e.mjs http://localhost:8787/
```

This is a Playwright smoke test of the whole flow. It needs Playwright with Chromium available. It is not run by `npm test`.

## How it works

**Layout**

```
ghostline/
├── package.json            scripts (start, test) and Node version
├── server/
│   ├── server.js           HTTP server: static files and leaderboard API
│   └── store.js            per-day JSON persistence with atomic writes
├── public/
│   ├── index.html          page shell, screens, touch pads, icons
│   ├── css/style.css       layout and theme
│   ├── js/
│   │   ├── main.js         boot, day loading, race and screen flow
│   │   ├── game.js         fixed-step race loop, recording and ghosts
│   │   ├── input.js        keyboard, touch and gamepad to input bits
│   │   ├── render.js       3D renderer (WebGL) with a 2D fallback, track memory
│   │   ├── net.js          local, REST and hosted leaderboard backends
│   │   ├── ui.js           HUD, title, finish and board views
│   │   ├── audio.js        runtime-synthesised sound and music
│   │   ├── sharecard.js    share card drawing and share text
│   │   └── storage.js      localStorage wrapper with in-memory fallback
│   ├── vendor/             three.js, vendored (MIT licence)
│   └── shared/             code that runs in browser and server alike
│       ├── sim.js          car physics, one 120 Hz tick
│       ├── track.js        daily circuit generator and validation
│       ├── bot.js          house driver and bot field generation
│       ├── replay.js       input encoding and re-simulation
│       ├── board.js        ranking, ghost targets, country battle
│       ├── countries.js    ISO country codes and names
│       ├── day.js          UTC day numbering and keys
│       ├── dmath.js        deterministic sin, cos and atan2
│       └── rng.js          seeded hash and random generator
├── tests/                  node:test unit tests and the Playwright e2e test
└── tools/                  dev previews: track SVG, renderer and audio demos
```

**Deterministic core.** The simulation runs at a fixed 120 Hz. It uses its own `dsin`, `dcos` and `datan2` (`public/shared/dmath.js`), so results are bit-identical in every JavaScript engine. A run is stored as its per-tick input bitmask (steer left, steer right, brake), run-length encoded and base64url-encoded. A typical run is a few hundred to about a thousand characters.

**Ghosts and verification.** A ghost is replayed by re-simulating its input string on the day's track. The server re-simulates every submitted run and stores the time it computes, so the time on the board always comes from the simulation and not from the client. The client also re-simulates a ghost's replay before it races against it, and skips any entry whose replay does not reproduce its time.

**Daily track.** The circuit is seeded from the UTC date. The generator builds a random layout, then checks it. The layout must not cross itself, must not bend tighter than a minimum corner radius, and must contain a hairpin, esses and a long straight. The generator then scales the track so that the best bot's lap falls inside the 28–32 second window. Candidates outside that window are rejected.

**Leaderboard backends** (`public/js/net.js`). There are three backends:

- *Local*: offline, device only. The game starts in this mode, so it is playable at once.
- *REST*: the bundled Node server. The client probes `GET /api/day` and switches to this backend if it answers.
- *Hosted*: the host's document database API, used when the page is embedded in a host that provides one.

**Server API** (`server/server.js`)

- `GET /api/day` returns the current day number, its key (`YYYY-MM-DD`), the simulation version and the server time.
- `GET /api/board?day=YYYY-MM-DD` returns the day's entries and crash marks. Very large boards are sampled.
- `POST /api/run` submits a replay. The server re-simulates it and keeps each player's best time.
- `POST /api/crashes` submits crash marks for the track memory.

POST requests are limited to 30 per minute per IP address and to a 64 KiB body. A run for yesterday's day key is accepted for 10 minutes after midnight UTC.

## Limitations

- Player ids are chosen by the client, and there are no accounts. The server verifies replays, but it cannot stop someone from replaying a tool-assisted input sequence.
- The hosted-database backend trusts its writes. It relies on clients re-simulating ghosts before racing them.
- The leaderboard API samples very large boards. The top 200 entries are always sent in full, and the rest of the field is sampled evenly.
- The game needs WebGL for its 3D view. Without it, a simpler 2D view is used.
- The game has not been tested on a wide range of real phones.
