/**
 * First-run field manual for the tactical workspace.
 *
 * The tutorial teaches the shared, system-agnostic toolset (map controls,
 * staging, fog, templates, display TV and AI). Each step also carries an
 * optional Cyberpunk RED walkthrough for the bundled "Redline at Kabuki Market"
 * demo so new tables have concrete things to click.
 */

import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  EyeOff,
  Layers,
  MousePointer2,
  Ruler,
  ScrollText,
  Tv,
  X,
} from 'lucide-react';

export const TUTORIAL_STORAGE_KEY = 'rpg_manager_tutorial_seen_v1';

function safeStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

// Some locked-down browsers (and Node test environments) expose no Storage at
// all; keep the flag for the current session rather than crashing.
const memoryStorage = new Map<string, string>();

function readStoredValue(key: string): string | null {
  const storage = safeStorage();
  if (storage) {
    try {
      return storage.getItem(key);
    } catch {
      // Fall through to memory.
    }
  }
  return memoryStorage.get(key) ?? null;
}

function writeStoredValue(key: string, value: string | null): void {
  const storage = safeStorage();
  if (storage) {
    try {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
      return;
    } catch {
      // Fall through to memory.
    }
  }
  if (value === null) memoryStorage.delete(key);
  else memoryStorage.set(key, value);
}

/** `true` once the user has dismissed the automatic startup tutorial. */
export function hasSeenTutorial(): boolean {
  const value = readStoredValue(TUTORIAL_STORAGE_KEY);
  return value !== null && value !== '0' && value !== 'false';
}

/** Persist (or clear) the startup-tutorial flag. */
export function markTutorialSeen(seen: boolean): void {
  writeStoredValue(TUTORIAL_STORAGE_KEY, seen ? 'true' : null);
}

export type TutorialRole = 'gm' | 'player';

interface TutorialStep {
  id: string;
  title: string;
  icon: ReactNode;
  gm: string[];
  player: string[];
  /** Concrete Cyberpunk RED demo guidance, tailored per role. */
  walkthrough: { gm: string; player: string };
}

const STEPS: TutorialStep[] = [
  {
    id: 'workspace',
    title: 'Workspace & Map Controls',
    icon: <MousePointer2 size={15} aria-hidden="true" />,
    gm: [
      'Select (V) picks tokens and objects; Pan (H) moves the viewport; Measure (M) checks range.',
      'Zoom with the mouse wheel, the toolbar controls, or fit-to-scene.',
      'Ctrl+Z undoes and Ctrl+Y (or Ctrl+Shift+Z) redoes fog, tokens, drawings and pins.',
      'Collapse either sidebar for a wider map and reopen it from the edge rail.',
      'Demo: open Afterlife Alleyway Ambush inside Kabuki Sector (District); the parent breadcrumb above the map walks you back up.',
      'The bottom Scene Filmstrip and the two map pins jump straight between the district and the ambush.',
    ],
    player: [
      'Select (V) inspects tokens; Pan (H) moves the viewport; Measure (M) checks range.',
      'Zoom with the mouse wheel or the toolbar controls.',
      'Collapse either sidebar to give the map more room.',
      'Ctrl+Z / Ctrl+Y undo and redo when map editing is enabled for players.',
      'Demo: you start live in Afterlife Alleyway Ambush under Kabuki Sector (District); the breadcrumb above the map shows where you are.',
      'Use the bottom Scene Filmstrip and the map pins to follow the scenes your GM has revealed.',
    ],
    walkthrough: {
      gm: 'Open Redline at Kabuki Market, expand Kabuki Sector (District), and select Afterlife Alleyway Ambush in the bottom Scene Filmstrip. Confirm Select (V), Pan (H) and Measure (M), then rewind a stray drag with Ctrl+Z / Ctrl+Y.',
      player:
        'Your table is live on Redline at Kabuki Market in Afterlife Alleyway Ambush, beneath the Kabuki Sector (District) breadcrumb. Pan with H, measure with M, and follow the Scene Filmstrip as your GM cues scenes.',
    },
  },
  {
    id: 'staging',
    title: 'Staging vs Push Live',
    icon: <Layers size={15} aria-hidden="true" />,
    gm: [
      'Privately prep scenes in the Scenes panel while players stay on the live scene.',
      'An amber STAGING VIEW marks a private scene; press Push Scene Live when it is ready.',
      'Players never see staged maps, fog changes, or tokens until you push live.',
      'Demo: preview Kiroshi Sub-Basement Vault privately — the STAGING VIEW badge tells you players are still on the alleyway.',
      'Click Push Scene Live only once the vault is framed; players snap over instantly and the staging view disappears.',
    ],
    player: [
      'You always see the live scene that your GM has pushed to the table.',
      'Your GM can privately stage scenes before revealing them.',
      'STAGING VIEW content is GM-only; the live scene updates appear automatically.',
      'Demo: an amber STAGING VIEW notice belongs to the GM; your map only changes after Push Scene Live.',
    ],
    walkthrough: {
      gm: 'Select Kiroshi Sub-Basement Vault in the Scenes panel and confirm the STAGING VIEW badge. Frame the vault privately, then press Push Scene Live when you are ready to reveal it.',
      player:
        'Your GM stages scenes privately before the table sees them. An amber STAGING VIEW notice belongs to the GM; keep playing in the live alleyway until Push Scene Live updates your map.',
    },
  },
  {
    id: 'fog',
    title: 'Fog of War & Dragging Characters',
    icon: <EyeOff size={15} aria-hidden="true" />,
    gm: [
      'Use Brush, Rect, Circle and Polygon fog tools to reveal or hide areas.',
      'Drag characters directly from the Entities list onto the map to place tokens.',
      'Drag tokens on the grid to move them; snapping keeps movement aligned.',
      'Use the token quick bar or right-click actions for fast table updates.',
      'Demo: in Afterlife Alleyway Ambush, reveal the loading bay fog to expose Chromejaw Razor to players and the Display TV.',
      'Drag Brick or Vex "ZeroCool" from the Party list onto the 50px grid; snapping keeps them on the alleyway squares.',
      'Ctrl+Z / Ctrl+Y rewinds or replays each fog and token change if a reveal goes too far.',
    ],
    player: [
      'Revealed fog shows the map; hidden areas remain under Fog of War.',
      'Your GM can drag characters from the Entities list straight onto the map.',
      'Drag your token on the grid to move; snaps keep movement aligned.',
      'Demo: watch for Chromejaw Razor once the GM reveals the loading bay fog in Afterlife Alleyway Ambush.',
      'Crew tokens like Brick and Vex "ZeroCool" arrive from the Party list and move along the 50px grid.',
    ],
    walkthrough: {
      gm: 'In Afterlife Alleyway Ambush, paint away the loading bay fog so Chromejaw Razor appears for the table, then drag Brick or Vex "ZeroCool" from Party onto the 50px grid. Undo and redo the reveal with Ctrl+Z / Ctrl+Y.',
      player:
        'When the loading bay fog lifts in Afterlife Alleyway Ambush, Chromejaw Razor is exposed. Move your crew token — Brick or Vex "ZeroCool" — along the 50px grid while your GM handles Ctrl+Z / Ctrl+Y.',
    },
  },
  {
    id: 'templates',
    title: 'System-Agnostic Sheets & Templates',
    icon: <ScrollText size={15} aria-hidden="true" />,
    gm: [
      'Customize any RPG ruleset with JSON Templates — no hardcoded system rules.',
      'Track inventory, resources and dice expressions directly on entity sheets.',
      'Set per-player visibility rules and keep private GM Notes hidden from players.',
      'Demo: open Vex "ZeroCool" or Brick and read the Neon Streetrunner JSON Template — INT, REF, HP, Humanity and Cyberware update live.',
      'Keep GM Notes and the Chromejaw Razor / Arasaka K-9 Unit sheets GM-only with per-player visibility.',
      'Promote a friend to Co-GM in Settings so they can stage scenes and reveal fog beside you.',
    ],
    player: [
      'Sheets are driven by JSON Templates, so any RPG ruleset can be supported.',
      'Track inventory, resources and dice expressions on your character sheet.',
      'Per-player visibility controls what you can view or edit; GM Notes stay private.',
      'Demo: open Vex "ZeroCool" or Brick to see the Neon Streetrunner sheet — INT, REF, HP, Humanity and Cyberware.',
      'Ask your GM for edit access if a per-player visibility rule locks a field you need.',
    ],
    walkthrough: {
      gm: 'Open Vex "ZeroCool" or Brick to inspect the Neon Streetrunner template (INT / REF / HP / Humanity / Cyberware), tune per-player visibility and GM Notes, then promote a friend to Co-GM in Settings.',
      player:
        'Your Neon Streetrunner sheet for Vex "ZeroCool" or Brick tracks INT, REF, HP, Humanity and Cyberware. Per-player visibility may unlock some fields; GM Notes stay hidden.',
    },
  },
  {
    id: 'display',
    title: 'Table Display TV & AI Co-GM',
    icon: <Tv size={15} aria-hidden="true" />,
    gm: [
      'Open /display/:campaignId?token=... on the TV for a clean read-only view.',
      'Use Sync Display Viewport to keep the TV framing aligned with your map.',
      'Connect a BYOK AI Co-GM assistant and export ZIP backups from campaign settings.',
      'Demo: cast the Redline at Kabuki Market display link, then press Sync Display Viewport so the TV matches your alleyway framing.',
      'Wire up your BYOK AI Co-GM for lore and improvisation help, then export a .zip backup before the next session.',
    ],
    player: [
      'The table TV opens /display/:campaignId?token=... in a clean read-only view.',
      'Your GM can Sync Display Viewport so the TV matches the table map.',
      'AI Co-GM settings and ZIP backups are managed by the GM.',
      'Demo: the TV mirrors the live map through the display link — no login is needed on the display itself.',
    ],
    walkthrough: {
      gm: 'Cast /display/:campaignId?token=... to the table TV, press Sync Display Viewport, wire up your BYOK AI Co-GM, and export a .zip backup of Redline at Kabuki Market.',
      player:
        'The table TV mirrors the live map through /display/:campaignId?token=... in read-only mode. Your GM syncs the viewport and manages the BYOK AI Co-GM and .zip backups.',
    },
  },
];

export interface TutorialModalProps {
  isOpen: boolean;
  defaultRole?: TutorialRole;
  onClose: () => void;
}

export function TutorialModal({
  isOpen,
  defaultRole = 'gm',
  onClose,
}: TutorialModalProps) {
  const [role, setRole] = useState<TutorialRole>(defaultRole);
  const [stepIndex, setStepIndex] = useState(0);
  const [dontShow, setDontShow] = useState(true);

  useEffect(() => {
    if (!isOpen) return;
    setRole(defaultRole);
    setStepIndex(0);
  }, [defaultRole, isOpen]);

  if (!isOpen) return null;

  const step = STEPS[stepIndex] ?? STEPS[0]!;
  const bullets = role === 'gm' ? step.gm : step.player;
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === STEPS.length - 1;

  function handleClose() {
    markTutorialSeen(dontShow);
    onClose();
  }

  function handleDontShowChange(next: boolean) {
    setDontShow(next);
    markTutorialSeen(next);
  }

  return (
    <div
      className="fixed inset-0 z-[80] overflow-y-auto bg-black/80 p-3 sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tutorial-modal-title"
        className="tactical-panel mx-auto flex w-full max-w-3xl flex-col"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5">
          <div className="min-w-0">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <span className="tactical-label text-gm/80">Field Manual // QOL</span>
              <span className="tactical-badge text-ink-faint">
                {stepIndex + 1}/{STEPS.length}
              </span>
            </div>
            <h2
              id="tutorial-modal-title"
              className="truncate text-base font-semibold tracking-tight"
            >
              Table Tutorial
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <div
              className="flex border border-line-strong bg-surface"
              role="tablist"
              aria-label="Tutorial role"
            >
              {(['gm', 'player'] as const).map((option) => {
                const active = role === option;
                return (
                  <button
                    key={option}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`px-2.5 py-1 font-mono text-[10px] font-semibold tracking-wide uppercase ${
                      active
                        ? option === 'gm'
                          ? 'bg-gm text-[#1a1204]'
                          : 'bg-player text-[#04141d]'
                        : 'text-ink-dim hover:text-ink'
                    }`}
                    onClick={() => setRole(option)}
                  >
                    {option === 'gm' ? 'GM' : 'Player'}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-1"
              title="Close tutorial"
              aria-label="Close tutorial"
              onClick={handleClose}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="grid min-h-0 flex-1 gap-2 px-3 py-2.5 md:grid-cols-[210px_1fr]">
          <div
            className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible"
            role="tablist"
            aria-label="Tutorial steps"
            aria-orientation="vertical"
          >
            {STEPS.map((item, index) => {
              const active = index === stepIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`flex min-w-[150px] items-center gap-2 border px-2 py-1.5 text-left md:min-w-0 ${
                    active
                      ? 'border-gm/70 bg-gm-soft text-gm'
                      : 'border-line bg-surface text-ink-dim hover:border-line-strong hover:text-ink'
                  }`}
                  onClick={() => setStepIndex(index)}
                >
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center border font-mono text-[9px] font-bold ${
                      active
                        ? 'border-gm/70 text-gm'
                        : 'border-line-strong text-ink-faint'
                    }`}
                  >
                    {index + 1}
                  </span>
                  <span className="min-w-0 text-[11px] font-semibold leading-tight">
                    {item.title}
                  </span>
                </button>
              );
            })}
          </div>

          <section
            role="tabpanel"
            aria-label={step.title}
            className="tactical-panel-raised flex min-h-[230px] flex-col px-3 py-2.5"
          >
            <div className="flex items-start gap-2 border-b border-line pb-2">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center border border-gm/60 bg-gm-soft text-gm">
                {step.icon}
              </span>
              <div className="min-w-0">
                <div className="tactical-label">
                  Step {stepIndex + 1} // {role === 'gm' ? 'GM view' : 'Player view'}
                </div>
                <h3 className="text-sm font-semibold text-ink">{step.title}</h3>
              </div>
            </div>

            <ul className="mt-2 grid flex-1 gap-1.5">
              {bullets.map((bullet) => (
                <li
                  key={bullet}
                  className="flex items-start gap-1.5 text-[12px] leading-snug text-ink-dim"
                >
                  <Check
                    size={12}
                    className="mt-0.5 shrink-0 text-success"
                    aria-hidden="true"
                  />
                  <span>{bullet}</span>
                </li>
              ))}
            </ul>

            {/* Cyberpunk RED demo: concrete, role-tailored next steps. */}
            <div className="mt-2 border-l-2 border-gm/70 bg-gm-soft/50 px-2 py-1.5">
              <div className="tactical-label text-gm/90">
                &quot;Redline at Kabuki Market&quot; Walkthrough
              </div>
              <p className="mt-1 text-[11.5px] leading-snug text-ink-dim">
                {step.walkthrough[role]}
              </p>
            </div>

            {step.id === 'staging' ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border border-line bg-surface px-2 py-1.5">
                <span className="tactical-badge text-warning">STAGING VIEW</span>
                <ArrowRight size={11} className="text-ink-faint" aria-hidden="true" />
                <span className="tactical-badge text-success">Push Scene Live</span>
              </div>
            ) : null}

            {step.id === 'display' ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border border-line bg-surface px-2 py-1.5 font-mono text-[10px] text-player">
                <Tv size={12} aria-hidden="true" />
                /display/:campaignId?token=...
              </div>
            ) : null}

            {step.id === 'workspace' ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border border-line bg-surface px-2 py-1.5">
                <MousePointer2 size={12} className="text-player" aria-hidden="true" />
                <span className="tactical-badge text-ink-dim">Select (V)</span>
                <Ruler size={12} className="text-gm" aria-hidden="true" />
                <span className="tactical-badge text-ink-dim">Measure (M)</span>
              </div>
            ) : null}

            {step.id === 'templates' ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border border-line bg-surface px-2 py-1.5 font-mono text-[10px] text-ink-faint">
                <ScrollText size={12} className="text-player" aria-hidden="true" />
                JSON Templates // inventory // resources // dice expressions
              </div>
            ) : null}
          </section>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2.5">
          <label className="flex cursor-pointer items-center gap-2 text-[11px] text-ink-dim">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-amber-500"
              checked={dontShow}
              onChange={(event) => handleDontShowChange(event.target.checked)}
            />
            Don't show automatically on startup
          </label>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
              onClick={() => setStepIndex((current) => Math.max(0, current - 1))}
              disabled={isFirst}
            >
              <ArrowLeft size={12} aria-hidden="true" />
              Prev
            </button>
            {isLast ? (
              <button
                type="button"
                className="tactical-btn tactical-btn-gm min-h-0 px-2.5 py-1"
                onClick={handleClose}
              >
                <Check size={12} aria-hidden="true" />
                Done
                <span className="sr-only"> — Got it</span>
              </button>
            ) : (
              <button
                type="button"
                className="tactical-btn tactical-btn-gm min-h-0 px-2.5 py-1"
                onClick={() =>
                  setStepIndex((current) => Math.min(STEPS.length - 1, current + 1))
                }
              >
                Next
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
