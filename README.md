# rpg-manager

Self-hosted, system-agnostic tabletop RPG campaign manager with GM/player portals, dynamic battle/world maps, live table display mode, and customizable character sheets.

`rpg-manager` runs as a **single Node.js 26 process** that serves the REST API, WebSocket hub, uploaded assets and the built React SPA on port `3000`. All campaign state lives in SQLite on your own hardware — no external database, cloud account or proprietary ruleset required.

---

## Overview

| | |
|---|---|
| **Runtime** | Node.js 26 (`node:sqlite`, no native compilation) |
| **Frontend** | React 19 + React Konva + Tailwind CSS v4 |
| **Backend** | Fastify 5 + `ws` WebSockets |
| **Storage** | SQLite database + disk uploads under `DATA_DIR` |
| **Deployment** | Docker / Docker Compose, or a plain `node server/dist/index.js` |
| **Rules model** | Fully system-agnostic — every sheet is a user-editable JSON template |

The application is designed for a **GM-led campaign** with any number of players. The GM prepares scenes, entities and handouts; players see only what they are allowed to see, and an optional read-only **Table Display** mode puts the active map on a shared screen.

---

## Core Features

### Role-based GM / Player authentication
- First-run account registration can create the initial **GM**; later GM sign-ups are gated by `ALLOW_GM_SIGNUP`.
- Players join campaigns with an invite code and receive a scoped membership.
- Sessions are signed, `httpOnly` cookies (HMAC-SHA256). The session secret is auto-generated and persisted to `DATA_DIR` when not supplied, so restarts keep everyone logged in.
- Server-side permissions are enforced for every REST route and WebSocket message — the client is never trusted with hidden data.

### System-Agnostic JSON Templates & Entities
- Define reusable **entity templates** (character, NPC, item, location, faction, custom) with sections and typed fields: text, textarea, number, resource pools, boolean, select, tags, inventory and dice expressions.
- Three system-agnostic starter templates are seeded when a campaign is created. Clone and edit them to model any ruleset — no hardcoded HP, AC, classes or dice mechanics.
- Entities store arbitrary JSON sheet data, portraits, tags and private GM notes.
- Per-entity visibility modes (`gm_only`, `all_players`, `custom`) plus per-player view/edit rules.

### Hierarchical Konva World / Battle Maps
- Nested scene tree for **world → region → battle** maps, with `world`, `battle` and `theater` scene types.
- Infinite-feeling pan/zoom canvas: background images, **square and pointy/flat hex grids**, coordinate labels and optional grid snapping.
- **Fog of War** with rectangle, circle, polygon and brush reveal/hide operations. GM clients render fog semi-transparent; player and display clients see it fully opaque.
- Tokens with portraits, labels, sizes, rotation, ownership and grid snapping; draggable for the GM or permitted owners.
- Annotations (freehand, rectangle, circle, arrow, text), clickable map pins linking to scenes or entities, and a live turn tracker.
- Server-side projection strips hidden scenes, fogged tokens/pins, `gm_notes`, invite codes, display tokens and other GM-only data before anything reaches a player.

### Real-Time WebSocket Sync, Staging & Big-Screen Table Display
- A single `/ws?campaignId=...` hub broadcasts state snapshots, scene updates, token moves and turn-tracker changes to every connected client in the campaign room.
- GM **staging**: scenes can be prepared privately, watched live, and published to players and/or the table display when ready.
- **Table Display mode** at `/display/:campaignId?token=...` is a clean, fullscreen, strictly read-only TV view with no GM controls. It receives only the currently published scene and elements marked visible on display.
- Automatic reconnection on the client with resynchronisation after network drops.

### Server-Side SQLite Persistence & ZIP Export / Import
- WAL-mode SQLite at `${DATA_DIR}/rpg-manager.db`, foreign keys enabled, with versioned schema migrations.
- Uploaded images stored under `${DATA_DIR}/uploads/<campaignId>/` and served through an authenticated asset route (or a valid display token for the table screen).
- Full campaign **ZIP export** (`campaign.json` + every referenced asset binary) and **ZIP import** with zip-slip path-traversal rejection, version validation, complete UUID remapping and an atomic database transaction.

### Tactical dark-mode UI
- Dense, high-contrast dark interface built for the table: `#0b0d11` canvas, `#12161d` surfaces, `#f59e0b` amber GM accent and `#38bdf8` cyan player accent.
- Tabular monospace coordinates, codes and numbers; no decorative gradients or SaaS chrome.

---

## Quick Start with Docker

**Requirements:** Docker Engine 24+ with the Docker Compose v2 plugin.

```bash
git clone <your-fork-url> rpg-manager
cd rpg-manager
docker compose up -d --build
```

Then open **<http://localhost:3000>** and register the first account as the GM.

Useful commands:

```bash
docker compose logs -f          # follow logs
docker compose down             # stop the container
docker compose up -d --build    # rebuild and restart after an update
```

Campaign data is persisted in the host directory `./data`, which is bind-mounted to `/data` inside the container. Back up that directory (or use the in-app ZIP export) before upgrades.

> **First user:** the very first registered account is always allowed to choose the `gm` role. Subsequent GM registrations require `ALLOW_GM_SIGNUP=true`. With `AUTO_SEED_DEMO=true` (the default) that first GM registration also auto-imports the bundled **"Redline at Kabuki Market"** Cyberpunk RED demo campaign.

### Environment Variables

Copy `.env.example` to `.env` next to `docker-compose.yml` and adjust as needed. Compose reads it automatically.

```dotenv
PORT=3000
DATA_DIR=./data
SESSION_SECRET=
ALLOW_GM_SIGNUP=false
AUTO_SEED_DEMO=true
COOKIE_SECURE=false
MAX_UPLOAD_MB=20
TRUST_PROXY=true
DISABLE_RATE_LIMIT=false
```

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Host port published by Docker Compose (`${PORT:-3000}:3000`). Inside the container the app always listens on `3000`. For a local non-Docker run this is the HTTP port. |
| `DATA_DIR` | `./data` locally, `/data` in Docker | Directory for `rpg-manager.db`, `uploads/` and the auto-generated `.session-secret`. Must be writable by the process. |
| `SESSION_SECRET` | *(auto-generated)* | HMAC secret used to sign session cookies. Leave blank to generate and persist one in `DATA_DIR/.session-secret`. Set a long random value if you manage secrets externally; changing it logs everyone out. |
| `ALLOW_GM_SIGNUP` | `false` | Set to `true` to allow additional users to register as GM. The first account is always allowed. |
| `AUTO_SEED_DEMO` | `true` | Auto-import the bundled **"Redline at Kabuki Market"** Cyberpunk RED starter campaign when the very first user registers as GM. Set to `false` to start with an empty library; GMs can still load a fresh copy on demand via the **Load Cyberpunk RED Demo** lobby button or `POST /api/campaigns/seed-demo`. |
| `COOKIE_SECURE` | `false` | Set to `true` when serving over HTTPS so session cookies carry the `Secure` flag. Recommended behind a TLS reverse proxy. |
| `MAX_UPLOAD_MB` | `20` | Maximum size of a single uploaded image, in megabytes. |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-*` headers from a reverse proxy so auth rate limiting sees real client IPs. |
| `DISABLE_RATE_LIMIT` | `false` | Set to `true` to disable `/api/auth/login` and `/api/auth/register` sliding-window IP rate limiting (`10` attempts / `15m`). |

Advanced variables supported by the server but not required in `.env`: `HOST` (bind address, default `0.0.0.0`), `CLIENT_DIST_DIR` (path to the built SPA, default `client/dist`) and `BUNDLED_DEMO_PATH` (demo archive to seed, default `server/bundled/cyberpunk-red-starter.zip` — inside the Docker image that resolves to `/app/server/bundled/cyberpunk-red-starter.zip`).

---

## Deploy on Your Friend's Server

Hosting game night from a friend's box? `rpg-manager` is a **single Docker image with no external services** — the SQLite database, uploads and even the bundled **"Redline at Kabuki Market"** Cyberpunk RED starter campaign are all contained in this repository. Any Linux host with Docker Engine 24+ and the Compose v2 plugin is enough.

### 1. Copy the code to the host

Clone the repository directly on their machine:

```bash
git clone <your-fork-url> rpg-manager
```

…or push your own working copy over (the demo ZIP under `server/bundled/` is committed, so there is nothing extra to fetch):

```bash
rsync -a --exclude node_modules --exclude data --exclude .git \
  rpg-manager/ user@friend-host:~/rpg-manager/
```

### 2. Build and start

```bash
cd rpg-manager
cp .env.example .env      # optional — the defaults are sensible
docker compose up -d --build
```

The session secret is auto-generated and persisted under `./data`, and the whole app — API, WebSockets and the SPA — is now live on port `3000`.

### 3. Let everyone reach it

- **Same network (LAN):** point the group at `http://<host-ip>:3000` (find the address on the host with `hostname -I`). No configuration needed.
- **Remote players (Tailscale):** install [Tailscale](https://tailscale.com) on the host and every client, then use the host's Tailscale IP, e.g. `http://100.x.y.z:3000`. The server stays invisible to the public internet — no port forwarding.
- **Public HTTPS (reverse proxy):** put a TLS-terminating proxy (Caddy, nginx, Traefik) in front of `localhost:3000`, keep `TRUST_PROXY=true`, set `COOKIE_SECURE=true` in `.env` and apply with `docker compose up -d`.

### 4. Register the first GM

Open the app in a browser and **Register** the very first account with the **GM** role. Because `AUTO_SEED_DEMO=true` by default, the bundled **"Redline at Kabuki Market"** campaign imports automatically at that moment: three linked scenes (the Kabuki world map, the Afterlife Alleyway ambush and the GM-only Kiroshi Sub-Basement Vault), four crew members with Cyberpunk RED-style sheets, two threats, placed tokens, fog of war, map pins and a pre-filled round-1 turn tracker. Set `AUTO_SEED_DEMO=false` to start empty — any GM can still pull a fresh copy later via **Load Cyberpunk RED Demo** in the campaign lobby.

### 5. Walk the Table Tutorial

The **Table Tutorial** opens automatically the first time you enter a campaign workspace, and the header **Tutorial** button (`?`) reopens it at any time. Its role-aware tabs walk you through the seeded campaign step by step: revealing the alleyway fog to expose Chromejaw Razor, opening the crew sheets, running the turn tracker and casting the published scene to the big screen at `/display/:campaignId`.

### 6. Bring the rest of the table in

- **Players:** press **Copy invite code** in the campaign workspace header and send the 8-character code to your group. They register with the **Player** role and join with that code from the lobby.
- **Co-GM:** open **Campaign settings → Members** and press **Make Co-GM** beside a trusted account so a friend can stage scenes, reveal fog and drive the table display with you (the campaign owner cannot be demoted). Self-service GM sign-ups are also possible with `ALLOW_GM_SIGNUP=true`, or from the host with `docker compose exec rpg-manager node server/dist/cli.js promote <username>`.

---

## Local Development

**Prerequisites:** Node.js 26 (the project targets Node 26; `engines` requires `>=24`) and npm 10+.

```bash
npm install          # install all workspaces
npm run build        # compile shared, server and client
npm test             # run the full Vitest suite
npm run typecheck    # type-check every workspace
```

Start the production-style single process (serves the built SPA on port `3000`):

```bash
npm start
```

For frontend hot-reload during development, run the API/server in one terminal and Vite in another:

```bash
# Terminal 1 — build shared + server once, then run the API on :3000
npm -w shared run build
npm -w server run build
npm start

# Terminal 2 — Vite dev server on :5173 with /api and /ws proxied to :3000
npm -w client run dev
```

Open <http://localhost:5173> while developing the UI.

### Workspace scripts

| Command | What it does |
|---|---|
| `npm run build` | Builds `shared`, then `server`, then `client` into their `dist/` folders. |
| `npm test` | Runs the `shared`, `server` and `client` test suites. |
| `npm run typecheck` | Runs TypeScript in `--noEmit` mode for all three workspaces. |
| `npm -w shared test` | Grid math, fog evaluation and visibility projection tests. |
| `npm -w server test` | Auth, campaign, entity, export/import, WebSocket projection and end-to-end API tests. |
| `npm -w client test` | Auth UI, entity sheet, template editor and Konva map tests. |
| `npm start` | Runs the compiled server (`node server/dist/index.js`). |
| `npm run admin -- <cmd>` | Runs the operator CLI (`list-users`, `promote`, `demote`, `create-gm`, `reset-password`). |

### Repository layout

```text
rpg-manager/
├── shared/     # Canonical DTOs, grid/fog math, visibility helpers, starter templates
├── server/     # Fastify REST API, SQLite persistence, auth, projection, WebSocket hub
├── client/     # React 19 SPA, Konva map engine, table display page
├── Dockerfile
├── docker-compose.yml
└── plans/      # Internal design notes (git-ignored)
```

---

## Documentation

- **Developer & Architecture Wiki** — Markdown: [`docs/dev/README.md`](docs/dev/README.md) · HTML: [`docs/dev/index.html`](docs/dev/index.html)
- **User & Self-Hosting Guide** — Markdown: [`docs/user-guide/README.md`](docs/user-guide/README.md) · HTML: [`docs/user-guide/index.html`](docs/user-guide/index.html)

The developer wiki covers the architecture, database schema, REST and WebSocket contracts, visibility projection rules and the Konva map engine. The user guide covers running a campaign, inviting players, building scenes, fog of war and setting up the table display.

---

## Operating Notes

- **Backups:** stop the container (or use SQLite's online backup) and copy the whole `data/` directory. The ZIP export is a portable per-campaign backup, but does not include users or other campaigns.
- **HTTPS:** put `rpg-manager` behind a TLS-terminating reverse proxy (Caddy, nginx, Traefik) and set `COOKIE_SECURE=true`. The app itself speaks plain HTTP inside the container.
- **Exposure:** there is no email verification or self-service forgotten-password recovery; run on a trusted network or behind an authenticated proxy, use strong GM credentials, and use **Change password** in-app or `npm run admin -- reset-password <user> <newPassword>` on the host when needed.
- **GM Onboarding & Recovery:** run `npm run admin -- list-users`, `npm run admin -- promote <username>`, `npm run admin -- demote <username>`, or `npm run admin -- create-gm <username> <password>` (against `DATA_DIR`) to grant GM rights or bootstrap another GM without enabling public `ALLOW_GM_SIGNUP`.
- **Upgrades:** pull the new source, run `docker compose up -d --build`, and keep the `./data` volume intact. Schema migrations run automatically on startup.

---

## License

This project is licensed under the **PolyForm Noncommercial License 1.0.0** — see the [LICENSE](LICENSE) file for details.

- **Personal & Private Use:** Free to self-host, modify, and use for personal tabletop RPG campaigns.
- **Attribution:** Forks and redistributions must preserve the copyright and `Required Notice` attribution.
- **Commercial Use:** Strictly prohibited without a separate commercial license. Contact `dev@zradicka.eu` or visit [zradicka.eu](https://zradicka.eu) for commercial licensing inquiries.
