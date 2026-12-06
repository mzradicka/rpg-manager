/**
 * Compact dice roller popover (Option A glass).
 *
 * `placement='top-right'` renders the compact header pill; `placement=
 * 'bottom-left'` renders the workspace bottom-left pill whose panel expands
 * upward so it never clips off-screen.
 *
 * Expressions are intentionally system-agnostic: `NdM[+/-K]` (for example
 * `d20+3`, `2d6+4`, `3D8-2`). Invalid input is rejected without throwing so the
 * popover can stay mounted inside menus and command bars.
 */

import { useState, type FormEvent } from 'react';
import { Dices, Trash2, X } from 'lucide-react';

export interface ParsedRollExpression {
  /** Number of dice, clamped to `1..50`. */
  count: number;
  /** Sides per die, clamped to `2..1000`. */
  sides: number;
  /** Flat modifier appended to the total, clamped to `-10000..10000`. */
  modifier: number;
  /** Canonical expression, e.g. `1d20+3`. */
  normalized: string;
}

export interface RollResult extends ParsedRollExpression {
  expression: string;
  dice: number[];
  total: number;
}

const ROLL_PATTERN = /^(\d*)[dD](\d+)([+-]\d+)?$/;
const MIN_DICE = 1;
const MAX_DICE = 50;
const MIN_SIDES = 2;
const MAX_SIDES = 1000;
const MAX_MODIFIER = 10_000;
const MAX_RECENT = 8;
const QUICK_DICE = [4, 6, 8, 10, 12, 20, 100] as const;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Parse `NdM[+/-K]`, tolerating whitespace and a missing die count. */
export function parseRollExpression(expr: string): ParsedRollExpression | null {
  const compact = expr.replace(/\s+/g, '');
  const match = ROLL_PATTERN.exec(compact);
  if (!match) return null;

  const rawCount = match[1] ? Number.parseInt(match[1], 10) : 1;
  const rawSides = Number.parseInt(match[2] ?? '', 10);
  const rawModifier = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isFinite(rawSides)) return null;

  const count = clamp(Number.isFinite(rawCount) ? rawCount : 1, MIN_DICE, MAX_DICE);
  const sides = clamp(rawSides, MIN_SIDES, MAX_SIDES);
  const modifier = clamp(
    Number.isFinite(rawModifier) ? rawModifier : 0,
    -MAX_MODIFIER,
    MAX_MODIFIER,
  );
  const suffix =
    modifier === 0 ? '' : modifier > 0 ? `+${modifier}` : `${modifier}`;

  return {
    count,
    sides,
    modifier,
    normalized: `${count}d${sides}${suffix}`,
  };
}

/** Roll a parsed expression. Returns `null` for malformed input. */
export function executeRoll(
  expr: string,
  rng: () => number = Math.random,
): RollResult | null {
  const parsed = parseRollExpression(expr);
  if (!parsed) return null;

  const dice: number[] = [];
  for (let index = 0; index < parsed.count; index += 1) {
    const sample = clamp(rng(), 0, 0.999999999);
    dice.push(Math.floor(sample * parsed.sides) + 1);
  }
  const total =
    dice.reduce((sum, die) => sum + die, 0) + parsed.modifier;

  return {
    ...parsed,
    expression: expr.trim(),
    dice,
    total,
  };
}

export interface DiceRollerPopoverProps {
  className?: string;
  /** Anchoring variant: header pill (top-right) or canvas pill (bottom-left). */
  placement?: 'top-right' | 'bottom-left';
}

export function DiceRollerPopover({
  className = '',
  placement = 'top-right',
}: DiceRollerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [formula, setFormula] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<RollResult | null>(null);
  const [recent, setRecent] = useState<RollResult[]>([]);

  function roll(expression: string) {
    const result = executeRoll(expression);
    if (!result) {
      setError('Use NdM+K — for example 2d6+4.');
      return;
    }
    setError(null);
    setLast(result);
    setRecent((current) => [result, ...current].slice(0, MAX_RECENT));
  }

  function submitFormula() {
    const expression = formula.trim();
    if (!expression) {
      setError('Enter a formula such as 2d6+4.');
      return;
    }
    roll(expression);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitFormula();
  }

  function quickRoll(sides: number) {
    setFormula(`1d${sides}`);
    roll(`1d${sides}`);
  }

  function clearLog() {
    setRecent([]);
    setLast(null);
    setError(null);
  }

  return (
    <div className={`relative inline-block ${className}`}>
      <button
        type="button"
        className={
          placement === 'bottom-left'
            ? 'flex h-11 items-center gap-2 rounded-full glass-surface px-4 text-[13px] font-semibold text-ink transition-colors hover:bg-white/[0.08]'
            : 'tactical-btn tactical-btn-ghost min-h-0 rounded-full px-2.5 py-1'
        }
        title="Dice roller"
        aria-label="Dice roller"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <Dices size={placement === 'bottom-left' ? 15 : 13} aria-hidden="true" />
        <span className={placement === 'bottom-left' ? '' : 'hidden lg:inline'}>
          Dice
        </span>
        <span
          className={`tnum tactical-badge ml-0.5 ${
            last ? 'text-gm' : 'text-ink-faint'
          }`}
          title={last ? `Last roll: ${last.expression} = ${last.total}` : 'No rolls yet'}
        >
          {last ? last.total : '—'}
        </span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Dice roller panel"
          className={
            placement === 'bottom-left'
              ? 'absolute bottom-full left-0 z-[70] mb-2.5 w-[312px] overflow-hidden rounded-2xl glass-surface-strong shadow-2xl'
              : 'absolute right-0 top-full z-[70] mt-1 w-[300px] overflow-hidden rounded-2xl glass-surface-strong shadow-2xl'
          }
        >
          <header className="flex items-center justify-between border-b border-white/10 px-2.5 py-1.5">
            <span className="flex items-center gap-1.5">
              <Dices size={13} className="text-gm" aria-hidden="true" />
              <span className="tactical-label text-gm/80">Dice Roller</span>
            </span>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
              title="Close dice roller"
              aria-label="Close dice roller"
              onClick={() => setOpen(false)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </header>

          <div className="grid gap-2 px-2.5 py-2">
            <div className="grid grid-cols-4 gap-1" aria-label="Quick dice">
              {QUICK_DICE.map((sides) => (
                <button
                  key={sides}
                  type="button"
                  className="tactical-btn min-h-0 px-1 py-1 text-[11px]"
                  title={`Roll d${sides}`}
                  onClick={() => quickRoll(sides)}
                >
                  d{sides}
                </button>
              ))}
            </div>

            <form className="flex items-center gap-1.5" onSubmit={handleSubmit}>
              <input
                className="tactical-input min-h-0 flex-1 py-1 text-[12px]"
                aria-label="Dice formula"
                placeholder="2d6+4"
                value={formula}
                onChange={(event) => setFormula(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    submitFormula();
                  }
                }}
              />
              <button
                type="submit"
                className="tactical-btn tactical-btn-gm min-h-0 shrink-0 px-2 py-1"
              >
                Roll
              </button>
            </form>

            {error ? (
              <p role="alert" className="text-[10px] text-danger">
                {error}
              </p>
            ) : null}

            <div
              aria-live="polite"
              className="tactical-panel-raised px-2 py-1.5"
            >
              {last ? (
                <>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-ink-dim">
                      {last.expression}
                    </span>
                    <span className="font-mono text-sm font-bold text-gm">
                      {last.total}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    {last.dice.map((die, index) => (
                      <span
                        key={`${die}-${index}`}
                        className="tactical-badge text-ink-dim"
                        title={`Die ${index + 1}: ${die}`}
                      >
                        {die}
                      </span>
                    ))}
                    {last.modifier !== 0 ? (
                      <span className="tactical-badge text-player">
                        {last.modifier > 0 ? `+${last.modifier}` : last.modifier}
                      </span>
                    ) : null}
                  </div>
                </>
              ) : (
                <p className="text-[10px] text-ink-faint">
                  Quick-roll a die or type a formula and press Enter.
                </p>
              )}
            </div>

            <div className="flex items-center justify-between border-t border-line pt-1.5">
              <span className="tactical-label">Recent Rolls // {recent.length}</span>
              <button
                type="button"
                className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                title="Clear roll log"
                aria-label="Clear roll log"
                onClick={clearLog}
                disabled={recent.length === 0}
              >
                <Trash2 size={11} aria-hidden="true" />
                <span className="text-[10px]">Clear</span>
              </button>
            </div>

            <ul aria-label="Recent rolls" className="grid max-h-36 gap-0.5 overflow-y-auto">
              {recent.length === 0 ? (
                <li className="px-1 py-1 text-[10px] text-ink-faint">
                  No rolls this session.
                </li>
              ) : (
                recent.map((entry, index) => (
                  <li
                    key={`${entry.expression}-${entry.total}-${index}`}
                    className="flex items-center justify-between gap-2 border-b border-line/50 px-1 py-0.5 last:border-b-0"
                  >
                    <span className="truncate font-mono text-[10px] text-ink-dim">
                      {entry.expression}
                    </span>
                    <span className="font-mono text-[11px] font-semibold text-ink">
                      {entry.total}
                    </span>
                  </li>
                ))
              )}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  );
}
