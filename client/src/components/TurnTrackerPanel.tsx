/**
 * Initiative turn tracker (spec Section 3 `TurnTrackerState`), restyled as an
 * Option A glass sub-panel for the floating drawer.
 *
 * Labels, initiative numbers and ordering are campaign data, never hardcoded
 * rules. GM controls (round, sorting, next/prev, visibility toggles) are hidden
 * for players; the panel reports every change through `onChange` so the
 * workspace can persist it and broadcast it over the WebSocket.
 */

import { useMemo, useState, type FormEvent } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  ListOrdered,
  Minus,
  Plus,
  Swords,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { EntityDTO, TurnEntry, TurnTrackerState } from '@rpg-manager/shared';

export interface TurnTrackerPanelProps {
  tracker: TurnTrackerState;
  /** Entities available for one-click "roll into initiative" entries. */
  entities: EntityDTO[];
  isGm: boolean;
  onChange: (tracker: TurnTrackerState) => void;
}

let entrySequence = 0;

function nextEntryId(): string {
  entrySequence += 1;
  return `turn-${entrySequence.toString(36)}${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

/** Initiative descending, ties broken by label so the order stays stable. */
export function sortEntries(entries: TurnEntry[]): TurnEntry[] {
  return entries
    .slice()
    .sort(
      (a, b) => b.initiative - a.initiative || a.label.localeCompare(b.label),
    );
}

export function TurnTrackerPanel({
  tracker,
  entities,
  isGm,
  onChange,
}: TurnTrackerPanelProps) {
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [initiative, setInitiative] = useState('');
  const [entityId, setEntityId] = useState('');

  const ordered = useMemo(() => sortEntries(tracker.entries), [tracker.entries]);
  const visible = useMemo(
    () => (isGm ? ordered : ordered.filter((entry) => entry.visibleToPlayers)),
    [isGm, ordered],
  );
  const activeIndex = ordered.findIndex((entry) => entry.active);

  function write(entries: TurnEntry[], patch: Partial<TurnTrackerState> = {}) {
    onChange({ ...tracker, ...patch, entries });
  }

  function patchEntry(id: string, patch: Partial<TurnEntry>) {
    write(tracker.entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
  }

  function setActive(id: string | null) {
    write(tracker.entries.map((entry) => ({ ...entry, active: entry.id === id })));
  }

  function step(delta: 1 | -1) {
    if (ordered.length === 0) return;
    const target =
      activeIndex < 0
        ? delta === 1
          ? 0
          : ordered.length - 1
        : (activeIndex + delta + ordered.length) % ordered.length;

    let round = tracker.round;
    if (activeIndex >= 0) {
      // Wrapping past the end advances the round; wrapping back rewinds it.
      if (delta === 1 && target < activeIndex) round = tracker.round + 1;
      if (delta === -1 && target > activeIndex) {
        round = Math.max(1, tracker.round - 1);
      }
    }

    const activeId = ordered[target]!.id;
    onChange({
      ...tracker,
      round,
      entries: tracker.entries.map((entry) => ({
        ...entry,
        active: entry.id === activeId,
      })),
    });
  }

  function addEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const source = entityId ? entities.find((e) => e.id === entityId) : null;
    const trimmedLabel = source?.name ?? label.trim();
    if (!trimmedLabel) return;
    const parsed = Number(initiative);
    const entry: TurnEntry = {
      id: nextEntryId(),
      label: trimmedLabel,
      initiative: Number.isFinite(parsed) ? parsed : 0,
      entityId: source?.id ?? null,
      tokenId: null,
      visibleToPlayers: true,
      active: tracker.entries.length === 0,
    };
    write([...tracker.entries, entry]);
    setLabel('');
    setInitiative('');
    setEntityId('');
    setAdding(false);
  }

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-transparent"
      aria-labelledby="turn-tracker-heading"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-2.5 py-2">
        <h2
          id="turn-tracker-heading"
          className="flex items-center gap-1.5 text-sm font-semibold"
        >
          <Swords size={14} className="text-gm" aria-hidden="true" />
          Turn Tracker
        </h2>
        {isGm ? (
          <button
            type="button"
            className="tactical-btn min-h-0 rounded-full px-2.5 py-1"
            title="Sort entries by initiative"
            onClick={() => write(sortEntries(tracker.entries))}
          >
            <ListOrdered size={12} aria-hidden="true" />
            <span className="hidden sm:inline">Sort</span>
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-white/10 px-2.5 py-2">
        {isGm ? (
          <>
            <span className="tactical-label">Round</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1.5 py-0.5"
                aria-label="Previous round"
                title="Previous round"
                disabled={tracker.round <= 1}
                onClick={() =>
                  onChange({ ...tracker, round: Math.max(1, tracker.round - 1) })
                }
              >
                <Minus size={12} aria-hidden="true" />
              </button>
              <input
                type="number"
                aria-label="Round number"
                className="w-16 min-h-0 rounded-xl border border-white/10 bg-white/[0.05] py-0.5 text-center text-[12px] text-ink transition-colors hover:border-white/20 focus:border-player/60 focus:outline-none focus:ring-2 focus:ring-player/20 tnum"
                value={tracker.round}
                min={1}
                onChange={(event) => {
                  const parsed = Number(event.target.value);
                  onChange({
                    ...tracker,
                    round: Number.isFinite(parsed)
                      ? Math.max(1, Math.round(parsed))
                      : 1,
                  });
                }}
              />
              <button
                type="button"
                className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1.5 py-0.5"
                aria-label="Next round"
                title="Next round"
                onClick={() => onChange({ ...tracker, round: tracker.round + 1 })}
              >
                <Plus size={12} aria-hidden="true" />
              </button>
            </div>

            <span className="ml-auto flex items-center gap-1">
              <button
                type="button"
                className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-2 py-0.5"
                title="Previous turn"
                aria-label="Previous turn"
                disabled={ordered.length === 0}
                onClick={() => step(-1)}
              >
                <ChevronLeft size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="tactical-btn tactical-btn-gm min-h-0 rounded-full px-2 py-0.5"
                title="Next turn"
                aria-label="Next turn"
                disabled={ordered.length === 0}
                onClick={() => step(1)}
              >
                <ChevronRight size={12} aria-hidden="true" />
              </button>
            </span>
          </>
        ) : (
          <span className="flex items-center gap-1.5 font-mono text-[10px] tracking-wide text-ink-dim uppercase">
            <span className="tactical-label">Round</span>
            <span className="tnum text-ink">{tracker.round}</span>
            {activeIndex >= 0 ? (
              <span className="tactical-badge ml-auto rounded-full text-gm">
                {ordered[activeIndex]?.label}
              </span>
            ) : null}
          </span>
        )}
      </div>

      {isGm ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-white/10 px-2.5 py-1.5">
          <label className="flex items-center gap-1.5 text-[10px] text-ink-dim">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 rounded accent-sky-400"
              checked={tracker.visibleToPlayers}
              onChange={(event) =>
                onChange({ ...tracker, visibleToPlayers: event.target.checked })
              }
            />
            <span className="tracking-wide uppercase">Players see tracker</span>
          </label>
          <label className="flex items-center gap-1.5 text-[10px] text-ink-dim">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 rounded accent-amber-500"
              checked={tracker.visibleOnDisplay}
              onChange={(event) =>
                onChange({ ...tracker, visibleOnDisplay: event.target.checked })
              }
            />
            <span className="tracking-wide uppercase">Table display</span>
          </label>
          <button
            type="button"
            className="tactical-btn tactical-btn-ghost ml-auto min-h-0 rounded-full px-2.5 py-0.5"
            onClick={() => setAdding((current) => !current)}
          >
            {adding ? <X size={11} aria-hidden="true" /> : <Plus size={11} aria-hidden="true" />}
            {adding ? 'Cancel' : 'Add entry'}
          </button>
        </div>
      ) : null}

      {isGm && adding ? (
        <form
          className="grid gap-1.5 border-b border-white/10 bg-white/[0.02] px-2.5 py-2 sm:grid-cols-[minmax(0,1fr)_90px_minmax(0,1fr)_auto]"
          onSubmit={addEntry}
        >
          <input
            aria-label="Entry label"
            className="min-h-0 rounded-xl border border-white/10 bg-white/[0.05] px-2 py-1 text-[12px] text-ink transition-colors placeholder:text-ink-faint hover:border-white/20 focus:border-player/60 focus:outline-none focus:ring-2 focus:ring-player/20"
            value={label}
            placeholder="Kaelen Vos"
            onChange={(event) => setLabel(event.target.value)}
          />
          <input
            type="number"
            aria-label="Entry initiative"
            className="min-h-0 rounded-xl border border-white/10 bg-white/[0.05] px-2 py-1 text-right text-[12px] text-ink transition-colors placeholder:text-ink-faint hover:border-white/20 focus:border-player/60 focus:outline-none focus:ring-2 focus:ring-player/20 tnum"
            value={initiative}
            placeholder="+12"
            onChange={(event) => setInitiative(event.target.value)}
          />
          <select
            aria-label="Entry entity"
            className="min-h-0 rounded-xl border border-white/10 bg-white/[0.05] px-2 py-1 text-[12px] text-ink transition-colors hover:border-white/20 focus:border-player/60 focus:outline-none focus:ring-2 focus:ring-player/20"
            value={entityId}
            onChange={(event) => setEntityId(event.target.value)}
          >
            <option value="">— manual —</option>
            {entities.map((entity) => (
              <option key={entity.id} value={entity.id}>
                {entity.name}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="tactical-btn tactical-btn-gm min-h-0 rounded-full px-2.5 py-1"
          >
            <Plus size={11} aria-hidden="true" />
            Add
          </button>
        </form>
      ) : null}

      <ol className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-1.5 py-2">
        {visible.length === 0 ? (
          <li className="rounded-[14px] border border-dashed border-white/10 bg-white/[0.02] px-3 py-7 text-center">
            <div className="text-[11px] font-semibold tracking-wide text-ink-dim uppercase">
              Initiative empty
            </div>
            <p className="mt-1 text-[11px] text-ink-faint">
              {isGm
                ? 'Roll initiative and add combatants here.'
                : 'The GM has not started a combat round yet.'}
            </p>
          </li>
        ) : (
          visible.map((entry) => {
            const position = ordered.findIndex((item) => item.id === entry.id);
            const active = entry.active;
            return (
              <li
                key={entry.id}
                data-entry-id={entry.id}
                className={`flex items-center gap-1.5 rounded-[14px] border px-2 py-1.5 transition-colors ${
                  active
                    ? 'border-gm/40 bg-gm/[0.12]'
                    : 'border-white/10 bg-white/[0.045] hover:bg-white/[0.08]'
                }`}
              >
                <span className="w-5 shrink-0 text-right font-mono text-[9px] text-ink-faint tnum">
                  {position + 1}
                </span>
                {isGm ? (
                  <input
                    type="number"
                    aria-label={`Initiative for ${entry.label}`}
                    className="w-14 min-h-0 shrink-0 rounded-xl border border-white/10 bg-white/[0.05] px-1 py-0.5 text-right text-[12px] text-ink transition-colors hover:border-white/20 focus:border-player/60 focus:outline-none focus:ring-2 focus:ring-player/20 tnum"
                    value={entry.initiative}
                    onChange={(event) => {
                      const parsed = Number(event.target.value);
                      patchEntry(entry.id, {
                        initiative: Number.isFinite(parsed) ? parsed : 0,
                      });
                    }}
                  />
                ) : (
                  <span className="w-12 shrink-0 text-right font-mono text-[12px] text-ink tnum">
                    {entry.initiative}
                  </span>
                )}
                <button
                  type="button"
                  className={`min-w-0 flex-1 truncate text-left text-[12px] ${
                    active
                      ? 'font-semibold text-gm'
                      : 'font-medium text-ink hover:text-player'
                  }`}
                  title={active ? 'Current turn' : entry.label}
                  onClick={() => isGm && setActive(entry.id)}
                >
                  {entry.label}
                  {entry.entityId ? (
                    <span className="ml-1 font-mono text-[9px] text-ink-faint">
                      {entities.find((entity) => entity.id === entry.entityId)
                        ?.category.toUpperCase() ?? 'entity'}
                    </span>
                  ) : null}
                </button>
                {active ? (
                  <span className="tactical-badge shrink-0 rounded-full text-gm">
                    NOW
                  </span>
                ) : null}
                {isGm ? (
                  <span className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      className={`tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5 ${
                        entry.visibleToPlayers ? 'text-player' : 'text-ink-faint'
                      }`}
                      title={
                        entry.visibleToPlayers
                          ? 'Hide entry from players'
                          : 'Show entry to players'
                      }
                      aria-label={`Toggle player visibility for ${entry.label}`}
                      onClick={() =>
                        patchEntry(entry.id, {
                          visibleToPlayers: !entry.visibleToPlayers,
                        })
                      }
                    >
                      {entry.visibleToPlayers ? (
                        <Eye size={11} aria-hidden="true" />
                      ) : (
                        <EyeOff size={11} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5 text-danger"
                      title="Remove entry"
                      aria-label={`Remove ${entry.label}`}
                      onClick={() =>
                        write(tracker.entries.filter((item) => item.id !== entry.id))
                      }
                    >
                      <Trash2 size={11} aria-hidden="true" />
                    </button>
                  </span>
                ) : null}
              </li>
            );
          })
        )}
      </ol>

      <footer className="flex items-center justify-between border-t border-white/10 px-2.5 py-1.5 font-mono text-[9px] tracking-wide text-ink-faint uppercase">
        <span className="flex items-center gap-1">
          <Users size={10} aria-hidden="true" />
          {tracker.entries.length} combatant{tracker.entries.length === 1 ? '' : 's'}
        </span>
        <span className={tracker.visibleToPlayers ? 'text-player' : 'text-ink-faint'}>
          {tracker.visibleToPlayers ? 'player-visible' : 'gm-only'}
        </span>
      </footer>
    </section>
  );
}
