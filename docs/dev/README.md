# rpg-manager — Developer & Architecture Wiki

- **Date:** 2026-12-03 (updated 2026-12-06)
- **Tags:** typescript, react-19, fastify, sqlite, websockets, konva, docker, byok-ai, undo-redo, ui-overhaul, minimap, token-icons, floating-glass, option-a, production-ready, security, admin-cli, cyberpunk-red-demo, auto-seed, docker-non-root

Authoritative architecture, schema, WebSocket protocol, Konva rendering, and build reference for contributors maintaining rpg-manager.

> Interactive standalone Arch Wiki page: [`index.html`](index.html)

## Contents

1. **Technical Stack & Monorepo Layout**
2. **Runtime Architecture & Composition Root**
3. **Build Process, Typechecking & Testing**
4. **SQLite Schema & Persistence Contracts**
5. **Internal Mechanics: Auth, Projection & Export/Import**
   - Authentication & Authorization (`server/src/auth/`)
   - Server-Side Visibility & Fog Projection (`server/src/services/projection.ts`)
   - Portable ZIP Bundles (`server/src/services/exportImport.ts`)
6. **WebSocket Event Protocol (`/ws`)**
7. **Konva Canvas & Map Engine Architecture**
8. **Developer Tutorial: Adding a Custom Sheet Field Type**
9. **BYOK AI Assistant & Undo/Redo Additions**
10. **Visual Workspace, Navigation & Token Pack Overhaul**
11. **Option A Floating Glass Canvas Redesign**
12. **Production Hardening, Auth Lifecycle & Operator CLI**
13. **Bundled Cyberpunk RED Demo & Auto-Seed**

## 1. Technical Stack & Monorepo Layout

`rpg-manager` is a single-repository npm workspaces monorepo (`type: "module"`, Node.js `>=24.0.0`, tested on Node.js `v26.13.1`) split into three packages compiled with TypeScript `^5.8.0`:

| Workspace | Package Name | Runtime / Libraries | Responsibility |
| --- | --- | --- | --- |
| `shared/` | `@rpg-manager/shared` | Pure TypeScript (`ES2023` / `NodeNext`) | Canonical DTOs, starter presets, square/hex grid math, fog evaluator, visibility predicate |
| `server/` | `@rpg-manager/server` | Fastify 5, `@fastify/cookie`, `@fastify/multipart`, `@fastify/static`, `ws`, `jszip`, `node:sqlite` | REST API, WebSocket hub, projection engine, SQLite persistence, asset storage, ZIP export/import, SPA host |
| `client/` | `@rpg-manager/client` | React 19.3, Vite 6, Tailwind CSS v4, Konva 10 + `react-konva`, `lucide-react` | Tactical dark UI, campaign workspace, entity/template editors, Konva map engine, Table Display SPA |

**Directory Layout**
```
rpg-manager/
├── shared/src/{types,presets,grid,fog,visibility}.ts
├── server/src/{app,index,config}.ts
├── server/src/db/{sqlite,schema}.ts
├── server/src/auth/{crypto,middleware}.ts
├── server/src/services/{permissions,templates,projection,exportImport}.ts
├── server/src/routes/{auth,campaigns,assets,templates,entities,scenes,exportImport}.ts
├── server/src/ws/hub.ts
├── client/src/{App,main,index.css}
├── client/src/api/client.ts
├── client/src/hooks/useCampaignSocket.ts
├── client/src/pages/{CampaignWorkspace,TableDisplayPage}.tsx
└── client/src/components/{AuthScreen,CampaignLobby,LayoutShell,VisibilityModal,TurnTrackerPanel,CampaignSettingsModal}.tsx
```


## 2. Runtime Architecture & Composition Root

In production, `server/src/index.ts` boots a single Node.js process via `buildApp()` in `server/src/app.ts` listening on `0.0.0.0:${PORT}` (default `3000`).

- **Data directory bootstrap**: Ensures `${DATA_DIR}`, `${DATA_DIR}/uploads`, and `${DATA_DIR}/.session-secret` exist before accepting traffic.
- **SQLite & migrations**: Opens `${DATA_DIR}/rpg-manager.db` via `node:sqlite` (`DatabaseSync`) with zero native C++ addons and executes idempotent `CREATE TABLE IF NOT EXISTS` + index DDL via `initSchema(db)`.
- **Fastify plugins & routes**: Registers `@fastify/cookie`, `@fastify/multipart` (bounded by `MAX_UPLOAD_MB`), attaches `attachWebSocketHub(app, db, config)` on `app.server` `upgrade`, and mounts all 7 route plugins under `/api/...`.
- **Static SPA & deep-link fallback**: Serves `client/dist` via `@fastify/static` (`wildcard: false`). Any `GET` request not matching `/api/*`, `/ws`, or a static asset falls back to `client/dist/index.html` so `/display/:campaignId?token=...` and `/campaigns/:id` survive hard browser reloads.

> **NOTE — Session Secret Persistence:** If `SESSION_SECRET` is unset, `server/src/config.ts` generates 32 random bytes and persists them to `${DATA_DIR}/.session-secret` (`0600`). Single-command `docker compose up` keeps user cookies valid across container restarts.


## 3. Build Process, Typechecking & Testing

`@rpg-manager/shared` compiles TypeScript declarations and ESM output into `shared/dist/` (`npm -w shared run build`), which both `server` and `client` consume via workspace symlinks.

**Root Build & Verification Commands**
```
npm install                  # Links shared, server, client workspaces
npm run typecheck            # tsc --noEmit across shared, server, client
npm run build                # Builds shared/dist, server/dist, client/dist
npm test                     # Runs Vitest suites in shared (node), server (node), client (jsdom)
npm start                    # Runs node server/dist/index.js
```

| Suite | Environment | Coverage Focus |
| --- | --- | --- |
| `shared/src/__tests__/grid-fog.test.ts` | Node | Square snap, pointy/flat hex round-trips, `isPointFogged` composite shapes, `canViewerSeeItem` |
| `server/src/__tests__/auth-campaigns.test.ts` | Node + Fastify inject | First-GM bootstrap, `scrypt` login, invite join, role guards, MIME/size asset checks |
| `server/src/__tests__/entities-export.test.ts` | Node + Fastify inject | Template schema validation, `gmNotes` stripping, `visibility_rules`, remapped ZIP round-trip |
| `server/src/__tests__/ws-projection.test.ts` | Node + live HTTP/WS | Simultaneous GM/Player/Display sockets, staging isolation, fog-boundary `token:move` |
| `server/src/__tests__/integration-e2e.test.ts` | Node + live HTTP/WS | End-to-end lifecycle from GM registration through ZIP export/import & SPA fallback |
| `client/src/__tests__/{auth,entities,map-konva}.test.tsx` | jsdom + RTL | Auth/lobby flows, dynamic sheet/template/visibility UI, Konva layer stack & Table Display |


## 4. SQLite Schema & Persistence Contracts

`server/src/db/sqlite.ts` wraps `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, and nested savepoint-capable `db.transaction(fn)`.

| Table | Primary Key / FKs | JSON / Key Columns |
| --- | --- | --- |
| `users` | `id` (`username` UNIQUE NOCASE) | `password_hash` (`salt:scrypt`), `role` (`gm`\|`player`) |
| `campaigns` | `id` (`owner_gm_id` -> `users`) | `invite_code`, `display_token`, `active_scene_id`, `turn_tracker_json`, `settings_json` |
| `campaign_members` | `(campaign_id, user_id)` | `role` (`gm`\|`player`), `joined_at` |
| `assets` | `id` (`campaign_id` -> `campaigns`) | `mime_type`, `size_bytes`, `storage_rel_path` (`<campaignId>/<assetId>.<ext>`) |
| `entity_templates` | `id` (`campaign_id` -> `campaigns`) | `category`, `schema_json` (`TemplateSection[]`), `is_preset` |
| `entities` | `id` (`template_id`, `owner_user_id`, `portrait_asset_id`) | `data_json`, `gm_notes`, `tags_json`, `visibility_mode`, `visible_on_display` |
| `scenes` | `id` (`parent_scene_id` -> `scenes`, `background_asset_id`) | `map_type`, `width`, `height`, `grid_json`, `fog_json`, `visibility_mode`, `visible_on_display` |
| `tokens` | `id` (`scene_id`, `entity_id`, `owner_user_id`, `image_asset_id`) | `x`, `y`, `size_cells`, `rotation`, `locked`, `visibility_mode`, `visible_on_display` |
| `drawings` | `id` (`scene_id`, `created_by_user_id`) | `kind` (`freehand`\|`rect`\|`circle`\|`arrow`\|`text`), `data_json` |
| `map_pins` | `id` (`scene_id`, `target_scene_id`, `target_entity_id`) | `x`, `y`, `link_type` (`none`\|`scene`\|`entity`), `visibility_mode` |
| `visibility_rules` | `id` (`UNIQUE(target_type, target_id, user_id)`) | `target_type`, `target_id`, `user_id`, `can_view`, `can_edit` |


## 5. Internal Mechanics: Auth, Projection & Export/Import

### Authentication & Authorization (`server/src/auth/`)

- **Password hashing**: 16-byte random salt + `crypto.scryptSync(password, salt, 64)` compared with `crypto.timingSafeEqual`.
- **Session cookies**: HMAC-SHA256 signed `rpg_session` cookie (`httpOnly: true`, `sameSite: 'lax'`, `path: '/'`, `secure: COOKIE_SECURE === 'true'`). Every request re-verifies the user row exists in SQLite.
- **First-run bootstrap**: When `SELECT COUNT(*) FROM users` is `0`, `POST /api/auth/register` allows `role: 'gm'` regardless of `ALLOW_GM_SIGNUP`.

### Server-Side Visibility & Fog Projection (`server/src/services/projection.ts`)

Neither Players nor Table Displays ever receive raw database rows. `projectCampaignState` and `projectSceneDetail` filter every object through `canViewerSeeItem(viewer, item, rule)` and strip `gmNotes`, `inviteCode`, `displayToken`, and `members` for non-GM viewers.

> **WARNING — Fog-of-War Coordinate Stripping:** For `player` and `display` viewers, whenever `scene.fog.enabled` is true, any token or map pin whose center `(x, y)` evaluates `isPointFogged(x, y, scene.fog) === true` is omitted before serialization. Moving a token across a fog boundary over WebSockets downgrades `token:moved` to a full `scene:updated` projection so hidden coordinates never leak.

### Portable ZIP Bundles (`server/src/services/exportImport.ts`)

`exportCampaignZip` packages `campaign.json` (`CampaignExportBundle`, `version: 1`) plus binary files under `assets/<assetId>.<ext>`. `importCampaignZip` validates entries against path traversal (`..`, leading `/`, backslashes), allocates fresh UUIDs for every campaign/template/entity/scene/token/drawing/pin/asset (preserving `parent_scene_id` hierarchy), generates fresh `invite_code` and `display_token`, maps `custom` visibility safely to `gm_only`, and commits inside a single SQLite transaction.


## 6. WebSocket Event Protocol (`/ws`)

`server/src/ws/hub.ts` attaches a `WebSocketServer({ noServer: true })` to Fastify's HTTP `upgrade` listener on `/ws`. Upgrades require either a valid `rpg_session` cookie for a member of `?campaignId=` or a matching `?displayToken=`. Invalid upgrades are rejected at HTTP level (`401`/`403`) prior to handshake completion.

| Direction | Message `type` | Auth | Behavior |
| --- | --- | --- | --- |
| C2S | `ping` | Any | Replies `{ type: 'pong' }` |
| C2S | `gm:watch_scene` | GM | Switches GM socket's private `watchedSceneId` for staging without affecting Players/Display |
| C2S | `scene:activate` | GM | Sets `campaigns.active_scene_id`, optionally publishes visibility, broadcasts `state:snapshot` |
| C2S | `token:upsert` / `token:delete` | GM / Editor | Creates/updates/removes token and broadcasts `scene:updated` |
| C2S | `token:move` | GM / Owner | Moves unlocked token; emits `token:moved` or fog-safe `scene:updated` |
| C2S | `drawing:add` / `drawing:delete` | GM / Player* | Adds or deletes vector drawing (*requires `settings.allowPlayerDrawing`) |
| C2S | `pin:upsert` / `pin:delete` | GM | Manages world/sub-map pins and broadcasts `scene:updated` |
| C2S | `fog:op` / `fog:update` | GM | Appends fog operation or updates fog state; re-projects all viewers |
| C2S | `turn_tracker:update` | GM | Updates initiative round/entries and broadcasts filtered `turn_tracker:updated` |
| C2S | `display:viewport` | GM | Pushes `{ sceneId, x, y, scale }` pan/zoom to connected Table Display sockets |
| S2C | `state:snapshot` / `scene:updated` | Server | Authoritative projected campaign or scene state |
| S2C | `entity:updated` | Server | Signals client to refresh visible entities via REST |


## 7. Konva Canvas & Map Engine Architecture

`client/src/components/map/MapStage.tsx` renders a seven-layer `<Stage>` scaled via wheel zoom-to-pointer (`0.15x` to `4.0x`) and responsive `ResizeObserver` sizing:

- **1. BackgroundLayer (`listening={false}`)**: Solid scene backdrop `<Rect>` + cached asset `<Image>` loaded via `/api/assets/:id`.
- **2. GridLayer (`listening={false}`)**: Single batched `<Shape sceneFunc>` drawing `square`, `hex_pointy`, or `hex_flat` cells using `shared/src/grid.ts` plus monospace coordinate labels when `scale >= 0.45`.
- **3. DrawingLayer**: Renders `freehand`, `rect`, `circle`, `arrow`, and `text` primitives plus dashed live drag previews.
- **4. PinLayer**: Clickable map pins (`linkType: 'scene' | 'entity' | 'none'`) jumping directly into child scenes or opening linked entity sheets.
- **5. TokenLayer**: Circular-clipped avatar tokens sized by `sizeCells * cellSize`, supporting grid-snapped drag via `snapToGrid`.
- **6. FogLayer (`opacity={isGm ? 0.55 : 1}`)**: Replays ordered `FogOperation` entries using `globalCompositeOperation="destination-out"` for `reveal` and `"source-over"` for `hide` inside an isolated Konva `<Layer>`.
- **7. ToolPreviewLayer**: Renders live GM fog brush/rect/polygon outlines during drag.


## 8. Developer Tutorial: Adding a Custom Sheet Field Type

Because character sheets are schema-driven across `shared`, `server`, and `client`, adding a new `FieldType` (e.g., `'clock'` for Blades-style progress clocks) requires touching only 3 locations:

- 1. Add `'clock'` to the `FieldType` union in `shared/src/types.ts` and rebuild `@rpg-manager/shared` (`npm -w shared run build`).
- 2. Allow `'clock'` in `VALID_FIELD_TYPES` inside `server/src/services/templates.ts`.
- 3. Add the renderer branch in `FieldCell` inside `client/src/components/entities/EntitySheetModal.tsx` and list `'clock'` in `FIELD_TYPES` in `TemplateEditorModal.tsx`.

**Verify across all workspaces**
```
npm run typecheck && npm test
```


## 9. BYOK AI Assistant & Undo/Redo Additions

Added per-user OpenAI-compatible BYOK AI configuration (`ai_configs` SQLite table, 12 tables total) and client-side map mutation Undo/Redo (`client/src/hooks/useUndoRedo.ts`).

| Endpoint / Module | Auth / Scope | Contract |
| --- | --- | --- |
| `GET /api/ai/config` | `requireAuth` | Returns masked `AiConfigDTO` (`apiKeyMasked`, `hasApiKey`, `configured`); raw `api_key` never leaves the server |
| `PUT /api/ai/config` | `requireAuth` | Validates `http:`/`https:` `baseUrl`, `model`, preserves key on blank update, clears on `clearApiKey: true` |
| `POST /api/ai/test` | `requireAuth` | Probes `GET /models` with `404`/`405` fallback to minimal `/chat/completions`; sanitizes errors |
| `POST /api/campaigns/:id/ai/chat` | `requireCampaignMember` | Rejects client `'system'` roles; builds context strictly via `projectCampaignState` (strips `gmNotes` & hidden scenes for players) |
| `useUndoRedo` (`client/src/hooks/useUndoRedo.ts`) | Client Workspace | Ref-backed stack (`maxEntries = 100`) reversing/replaying `fog`, `token:move/create/delete`, `drawing:add/delete`, and `pin:create/delete` via `Ctrl+Z` / `Ctrl+Y` |


## 10. Visual Workspace, Navigation & Token Pack Overhaul

UI/UX upgrade across Auth, Lobby, Map canvas HUD, Entity cards, and MapToolbar (`Issues #6-#9`), while keeping `shared/`, `server/`, and `TableDisplayPage` (`readOnly={true}`) clean of GM overlays.

| Module / Asset | Purpose | Key Exports / Behavior |
| --- | --- | --- |
| `client/public/art/*.jpg` | Built-in UI artwork | `auth-hero.jpg` (AuthScreen), `campaign-cover.jpg` (CampaignLobby banner), `empty-map.jpg` (MapStage empty backdrop) |
| `client/src/assets/tokenIcons.ts` | 16-preset SVG token pack | `CATEGORY_DEFAULT_ICON`, `resolveEntityIconId`, `tokenIconSvg`, `tokenIconDataUrl`, `renderTokenIconPngBlob` |
| `client/src/components/map/MapMinimap.tsx` | Interactive canvas navigator | Collapsible `176x104` overview with viewport frame and click/drag pan (`!readOnly`) |
| `client/src/components/map/MapStage.tsx` & `SceneTreePanel.tsx` | Orientation HUD & scene thumbs | Top-right `map-compass-hud`, `map-scale-bar`, `map-zoom-controls`, plus `52x32` scene thumbnails with `LIVE`/`STAGED` borders |
| `client/src/components/map/MapToolbar.tsx` & `CampaignWorkspace.tsx` | Contextual tools & breadcrumbs | `map-toolbar-context` sub-bar for Draw/Fog/Measure and clickable `scene-breadcrumb-bar` (`buildSceneAncestors`) with `LIVE FOR PLAYERS` / `GM STAGING ONLY` pills |


## 11. Option A Floating Glass Canvas Redesign

Replaced stacked top bars and dual opaque sidebars with an edge-to-edge Floating Glass Canvas workspace (`Issues #10-#13`), while keeping `shared/`, `server/`, and `TableDisplayPage` (`readOnly={true}`) strictly untouched.

- **Design System (`client/src/index.css`)**: Added `.glass-surface`, `.glass-surface-strong`, `.glass-card`, `.glass-pill`, `.glass-chip`, and `.glass-seg` / `.glass-seg-tab` utilities, and refreshed `.tactical-*` primitives to rounded frosted obsidian glass.
- **Shell & Workspace (`LayoutShell.tsx`, `CampaignWorkspace.tsx`)**: Added `variant="canvas"` on `LayoutShell`, full-viewport `MapStage`, single top floating pill dock (`scene-breadcrumb-bar` + `Push Live` + `Cast TV` + utilities), vertical left `MapToolbar` rail + contextual flyout (`map-toolbar-context`), single collapsible 4-tab right floating drawer (`Party | Scenes | Turns | AI`), bottom-left `DiceRollerPopover`, and bottom-center `scene-filmstrip`.


## 12. Production Hardening, Auth Lifecycle & Operator CLI

| Capability | Module / Route | Contract |
| --- | --- | --- |
| Auth Status & Password | `GET /api/auth/status`, `POST /api/auth/password` | Public `{ initialized, allowGmSignup, cookieSecure }` probe; authenticated scrypt password rotation |
| Operator Admin CLI | `server/src/cli.ts` (`npm run admin`) | `list-users`, `promote`, `demote`, `create-gm`, `reset-password` directly on `DATA_DIR/rpg-manager.db` |
| Member RBAC | `PATCH / DELETE /api/campaigns/:id/members/:userId` | Promote/demote co-GMs or remove/leave members while protecting `owner_gm_id` + cleaning `visibility_rules` |
| Server & Asset Hardening | `app.ts`, `auth.ts`, `assets.ts`, `Dockerfile` | Sliding-window IP rate limit (`429`), `trustProxy`, security headers, DB `/api/health` check (`503`), image magic-byte check (`400 invalid_image`), `CSP: sandbox`, non-root `USER node` |
| Client Resilience | `ErrorBoundary.tsx`, `AccountModal.tsx`, `useCampaignSocket.ts` | SPA + MapStage error containment, `401` session refresh, `403`/`404` recovery card, WS `Reconnect` trigger, responsive Top Pill Dock |


## 13. Bundled Cyberpunk RED Demo & Auto-Seed

- **Deterministic Generator (`server/scripts/generate-demo-campaign.mjs`)**: Pure-Node RGBA rasterizer + CRC32 PNG encoder + JSZip packaging `server/bundled/cyberpunk-red-starter.zip` (`npm run build:demo`).
- **Auto-Seed & API (`server/src/services/demoSeed.ts`)**: `POST /api/auth/register` auto-imports `config.bundledDemoPath` when registering the first GM (`AUTO_SEED_DEMO=true` outside tests); `POST /api/campaigns/seed-demo` lets any GM load a fresh copy (`201`).
- **Turn Tracker UUID Remap (`server/src/services/exportImport.ts`)**: Remaps imported `turnTracker.entries[].entityId` and `tokenId` cleanly onto freshly minted UUIDs.
- **Docker Bundle (`Dockerfile`)**: Copies `server/bundled` into `/app/server/bundled` before `chown -R node:node /app /data`.
