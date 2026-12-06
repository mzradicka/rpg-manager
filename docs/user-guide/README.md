# rpg-manager — User & Self-Hosting Guide

- **Date:** 2026-12-03 (updated 2026-12-06)
- **Tags:** self-hosting, docker, ttrpg, gm-guide, table-display, ai-assistant, shortcuts, tutorial, minimap, token-icons, breadcrumbs, floating-glass, scene-filmstrip, admin-cli, account, members, cyberpunk-red, friend-server, walkthrough

Setup, deployment, and gameplay guide for Game Masters and Players running self-hosted tabletop RPG campaigns with rpg-manager.

> Interactive standalone Arch Wiki page: [`index.html`](index.html)

## Contents

1. **Overview & Key Concepts**
2. **Self-Hosting Setup & Docker Deployment**
   - Single-Command Docker Compose
3. **First-Run Accounts & Joining Campaigns**
4. **GM Workflow: Maps, Staging & Live Push**
   - Hierarchical Scenes & Pins
   - Staging Scenes Before Players See Them
5. **Grids, Tokens, Drawing & Fog of War**
6. **Custom Character Templates & Entities**
7. **Granular Visibility & Turn Tracker**
8. **Table Display Mode & ZIP Backups**
   - Casting to a Shared TV or Monitor
   - Exporting & Importing Campaigns
9. **Tutorial: Running Your First 5-Minute Session**
10. **AI Co-GM, Undo/Redo & Quality-of-Life Shortcuts**
11. **Visual Navigation, Built-In Token Icons & Contextual Controls**
12. **Floating Glass Workspace Layout**
13. **User Administration, Co-GMs & Campaign Management**
14. **Deploying for Friends & Playing Redline at Kabuki Market**

## 1. Overview & Key Concepts

`rpg-manager` is a self-hosted, dark-mode tabletop RPG campaign manager designed for both online groups and in-person tables using a shared TV or projector.

- **System-Agnostic**: Zero hardcoded D&D or Cyberpunk rules. Customize character sheets, NPC stat blocks, items, factions, and locations using flexible JSON templates.
- **Three Viewer Modes**: **GM Workspace** (full staging, fog preview, private notes), **Player Workspace** (only revealed maps, permitted sheets, own tokens), and **Table Display** (clean fullscreen TV view with zero GM controls).
- **Portable Backups**: Entire campaigns—including maps, portraits, tokens, templates, and fog states—export to a single `.zip` archive.


## 2. Self-Hosting Setup & Docker Deployment

### Single-Command Docker Compose

**Terminal**
```
git clone https://github.com/mzradicka/rpg-manager.git
cd rpg-manager
docker compose up -d --build
```

Once running, open `http://localhost:3000` (or your LAN IP `http://<server-ip>:3000`). All SQLite data and uploaded artwork persist in `./data` mounted to `/data` inside the container.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Host & container HTTP/WebSocket port |
| `DATA_DIR` | `/data` (Docker) / `./data` (local) | Directory storing `rpg-manager.db`, `uploads/`, and `.session-secret` |
| `SESSION_SECRET` | Auto-generated in `DATA_DIR` | Optional explicit HMAC cookie signing secret |
| `ALLOW_GM_SIGNUP` | `false` | Set `true` to allow additional GM accounts after the first user registers |
| `COOKIE_SECURE` | `false` | Set `true` ONLY when serving exclusively behind an HTTPS reverse proxy |
| `MAX_UPLOAD_MB` | `20` | Maximum map/portrait image upload size in megabytes |

> **TIP — Reverse Proxy WebSockets:** If exposing over HTTPS via Caddy or Nginx, ensure HTTP `Upgrade` and `Connection: upgrade` headers are forwarded for `/ws`, and set `COOKIE_SECURE=true`.


## 3. First-Run Accounts & Joining Campaigns

- **First Account (GM)**: Open the app on a fresh server and register with role **GM**. The very first registered account is always permitted to become a GM even when `ALLOW_GM_SIGNUP=false`.
- **Creating a Campaign**: From the Lobby, click **Create Campaign**. By default, `rpg-manager` seeds 3 starter templates (*Minimal Homebrew*, *Neon Streetrunner*, *High Fantasy Adventurer*) and an initial *Landing Scene*.
- **Inviting Players**: Copy the 8-character **Invite Code** from the Campaign Lobby or **Campaign Settings** modal. Players register with role **Player** and paste the code into **Join Campaign**.


## 4. GM Workflow: Maps, Staging & Live Push

### Hierarchical Scenes & Pins

Use the left **Scenes** panel to organize **World**, **Battle**, and **Theater** maps in a parent/child hierarchy (for example, *Night Sector* world map -> *Warehouse Raid* battle map).

- Click the **Pin** tool on the toolbar to place markers on a world map and link them to a child scene or an entity sheet.
- Clicking a scene-linked pin jumps straight into that sub-map; clicking an entity-linked pin opens its character/location sheet.

### Staging Scenes Before Players See Them

Clicking any scene in the left tree opens it for you to prep tokens, drawings, and fog privately. Whenever you are viewing a scene that is not currently live, an amber **`STAGING VIEW`** banner appears at the top of the map. Players and the Table Display continue seeing the current live scene until you click **`Push Scene Live`**.


## 5. Grids, Tokens, Drawing & Fog of War

| Tool / Feature | How to Use |
| --- | --- |
| **Square & Hex Grids** | Open the **Grid** popover in the toolbar to switch between `none`, `square`, `hex_pointy`, and `hex_flat`, adjust cell size/opacity, toggle coordinate labels, and enable **Snap to Grid**. |
| **Tokens** | Click **Place Token** on any entity in the right sidebar to drop it onto the current scene. Drag tokens to move (snaps automatically when enabled). Lock or hide individual tokens via the token bar. |
| **Drawing & Annotations** | Select Freehand, Rectangle, Circle, Arrow, or Text tools, pick stroke color/width, and sketch directly on the map. Enable *Allow Player Drawing* in Settings to let players sketch too. |
| **Fog of War** | Enable Fog in the toolbar. Choose **Brush**, **Rectangle**, or **Polygon** in either **Reveal** or **Hide** mode. GMs see fog at 55% opacity; Players and the Table Display see solid opaque fog—and any tokens or pins inside fogged coordinates are stripped server-side. |


## 6. Custom Character Templates & Entities

Every character, NPC, item, location, or faction is backed by a JSON template schema.

- **Using Starter Presets**: Pick *Neon Streetrunner* for Cyberpunk-style stats/humanity/cyberware, *High Fantasy Adventurer* for 5e-style abilities/HP/equipment, or *Minimal Homebrew* for lightweight narrative games.
- **Editing Templates**: Click **Templates** in the right panel to clone any preset or build from scratch. Add sections (1–3 columns) and mix field types: `text`, `textarea`, `number` (with optional units), `resource` (current/max bar), `boolean`, `select`, `tags` (conditions), `inventory` (quantity/weight/equipped table), and `dice_expr` (clickable quick-roller).
- **Private GM Notes**: Every entity sheet includes a **GM Notes** tab visible exclusively to the GM.


## 7. Granular Visibility & Turn Tracker

Click the **Visibility** (eye) button on any scene, entity, token, or pin to set:

- **GM Only**: Hidden from all players and the Table Display.
- **All Players**: Visible to every campaign member.
- **Custom**: Per-player checkboxes for **Can View** and **Can Edit** (e.g., letting a player edit their own character sheet or move a shared party token).
- **Visible on Table Display (TV)**: Independent toggle controlling whether the item appears on the big-screen display.

Use the **Turn Tracker** in the left panel to track combat rounds and initiative order, and toggle whether players or the TV display can see it.


## 8. Table Display Mode & ZIP Backups

### Casting to a Shared TV or Monitor

Open **Campaign Settings** and copy the **Table Display URL** (`/display/<campaignId>?token=<displayToken>`). Open that URL in a browser on your TV, tablet, or second monitor—no login is required, and zero GM controls or hidden staging scenes are ever exposed. Click **Sync Display Viewport** in the GM toolbar to pan/zoom the TV to match your current view.

> **WARNING — Token Rotation:** If a Table Display URL is shared by mistake, click **Rotate Display Token** in Campaign Settings to immediately invalidate the old link.

### Exporting & Importing Campaigns

In **Campaign Settings**, click **Export Campaign (.zip)** to download a full portable archive (`campaign.json` + all uploaded map/portrait/token images). To restore or migrate to another server, click **Import Campaign (.zip)** in the Campaign Lobby.


## 9. Tutorial: Running Your First 5-Minute Session

- 1. Start `docker compose up -d --build` and register the first user as **GM**.
- 2. Create a campaign and open **Campaign Settings** to share the **Invite Code** with players and open the **Table Display URL** on your TV.
- 3. In **Scenes**, create a battle map, upload your map PNG/JPG, enable a Square or Hex grid, and turn on **Fog of War** (`Default Hidden`).
- 4. In the right **Entities** panel, create a character from *Minimal Homebrew*, set visibility to **All Players** + **TV**, and click **Place Token**.
- 5. Click **Push Scene Live**, reveal the starting room with the **Fog Reveal Brush**, and drag tokens in real time.


## 10. AI Co-GM, Undo/Redo & Quality-of-Life Shortcuts

- **Drag & Drop Characters**: Drag any character/NPC directly from the right **Entities** panel onto the map canvas to spawn a grid-snapped token, or drag tokens across the map and double-click any token to open its sheet.
- **Fog of War Shapes**: In the **Fog** popover, use **Brush**, **Rectangle**, **Circle**, or **Polygon** (click vertices, double-click / `Enter` / click first point to close, `Escape` to cancel), plus **Reveal All** and **Hide All**.
- **Undo/Redo & Shortcuts**: `Ctrl+Z` / `Ctrl+Y` (`Cmd+Z` / `Cmd+Shift+Z`) undo/redo map edits; `V` Select, `H` Pan, `M` Measure Ruler, `F` Fit View, `Delete` remove selected token, `?` reopen the **Welcome Tutorial**.
- **Quick Dice & Token Bar**: Use the top-bar **Dice** roller (`2d6+4`, `d20`, etc.) and the floating token quick bar (`0.5x–3x` scale, `+45°` rotate, lock, visibility).
- **BYOK AI Co-GM**: Open **AI Settings** (top bar or Campaign Settings) to connect OpenAI, OpenRouter, Google Gemini, or local Ollama, then chat in the **AI Co-GM** sidebar tab and create suggested NPCs/items in one click.


## 11. Visual Navigation, Built-In Token Icons & Contextual Controls

- **Scene Breadcrumbs & Live Status**: The bar above the map canvas shows clickable parent-to-child scene breadcrumbs (`World -> Region -> Battle`) alongside a `LIVE FOR PLAYERS` or `GM STAGING ONLY` pill, map dimensions, and grid badge.
- **Map Minimap, Compass & Zoom HUD**: Use the bottom-right collapsible **Minimap** to click or drag across large maps, and the top-right HUD for compass orientation, scale bar, zoom controls, and **Fit**.
- **Contextual Draw, Fog & Measure Sub-Bar**: Selecting any **Draw/Erase**, **Fog**, or **Measure** tool opens a persistent contextual sub-bar directly below the toolbar with stroke/color swatches, Reveal/Hide mode switches, brush radius slider, polygon Finish/Cancel buttons, and scale presets.
- **Built-In 16-Preset Token & Entity Icons + HP Bars**: Entity cards display portraits or built-in SVG class/role icons with inline HP/resource mini-bars; open an entity sheet to pick from 16 built-in vector tokens when custom art is unavailable.


## 12. Floating Glass Workspace Layout

- **Full-Screen Map Stage**: Your active map now fills the entire screen beneath sleek frosted-glass floating controls.
- **Top Pill Dock**: Click breadcrumbs to climb scene hierarchy, check **Live to Players** vs **GM Staging Only**, click **Push Live**, or open **Cast TV** and settings from one single dock.
- **Left Tool Rail & Flyout**: Pick Select, Pan, Fog, Draw, Measure, Pin, Undo/Redo from the vertical left dock; tool options (Fog shapes/radius, Draw swatches/width, Measure presets) appear neatly beside the rail.
- **Unified Right Drawer & Scene Filmstrip**: Switch between **Party**, **Scenes**, **Turns**, and **Co-GM AI** inside one collapsible right drawer, and jump across maps visually using the bottom scene thumbnail filmstrip.


## 13. User Administration, Co-GMs & Campaign Management

- **Promoting GMs or Resetting Passwords**: Run `npm run admin -- promote <username>` (or `create-gm`, `reset-password`, `list-users`) against your host `DATA_DIR`.
- **Changing Password**: Click **Change password** in the Lobby header or Workspace dock to update your account password.
- **Managing Co-GMs & Deleting Campaigns**: Open **Campaign Settings** to promote a member to **Co-GM**, remove players, or permanently delete a campaign in the **Danger Zone** (or from Campaign Lobby cards).


## 14. Deploying for Friends & Playing Redline at Kabuki Market

- **Friend-Server Docker Deploy**: Copy/clone the repo to the host, run `docker compose up -d --build`, and open port `3000` (or serve behind HTTPS/Tailscale).
- **Auto-Loaded Cyberpunk RED Starter**: Registering the first GM automatically imports **Redline at Kabuki Market** (Kabuki Sector district map, Afterlife Alleyway Ambush, hidden Kiroshi Sub-Basement Vault, 4 crew + 2 threats on `Neon Streetrunner` templates). Re-import anytime via **Load Cyberpunk RED Demo** in the lobby.
- **Guided Table Tutorial**: Open **Tutorial** (`?`) to follow each step directly on *Redline at Kabuki Market*.
