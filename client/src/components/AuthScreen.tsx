/**
 * Dense dark authentication panel (login + self-registration).
 */

import { useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Layers,
  Loader2,
  Lock,
  Map,
  Monitor,
  Shield,
  Sparkles,
  User,
} from 'lucide-react';
import type { UserRole } from '@rpg-manager/shared';
import { useOptionalAuth } from '../state/auth';

const HERO_HIGHLIGHTS = [
  {
    label: 'System-Agnostic Sheets',
    detail: 'Any ruleset, one roster.',
    icon: Layers,
  },
  {
    label: 'Hierarchical Fog Maps',
    detail: 'Reveal exactly what matters.',
    icon: Map,
  },
  {
    label: 'Live Table Display',
    detail: 'Player-facing second screen.',
    icon: Monitor,
  },
  {
    label: 'BYOK AI Co-GM',
    detail: 'Your key, your campaign.',
    icon: Sparkles,
  },
] as const;

export interface AuthScreenProps {
  initialMode?: 'login' | 'register';
  onLogin?: (username: string, password: string) => Promise<unknown> | void;
  onRegister?: (
    username: string,
    password: string,
    role: UserRole,
  ) => Promise<unknown> | void;
}

export function AuthScreen({
  initialMode = 'login',
  onLogin,
  onRegister,
}: AuthScreenProps) {
  const auth = useOptionalAuth();
  const [mode, setMode] = useState<'login' | 'register'>(initialMode);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('player');
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const isRegister = mode === 'register';
  const busy = submitting || Boolean(auth?.loading);
  const error = localError ?? auth?.error ?? null;

  function switchMode(next: 'login' | 'register') {
    setMode(next);
    setLocalError(null);
    auth?.clearError();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLocalError(null);
    auth?.clearError();
    setSubmitting(true);

    try {
      if (isRegister) {
        if (onRegister) {
          await onRegister(username.trim(), password, role);
        } else if (auth) {
          await auth.register(username.trim(), password, role);
        } else {
          throw new Error('Registration is unavailable.');
        }
      } else if (onLogin) {
        await onLogin(username.trim(), password);
      } else if (auth) {
        await auth.login(username.trim(), password);
      } else {
        throw new Error('Sign in is unavailable.');
      }
    } catch (caught) {
      setLocalError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'Authentication failed. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen bg-canvas text-ink">
      <div className="mx-auto flex min-h-screen w-full max-w-5xl items-center justify-center px-4 py-10">
        <div className="grid w-full items-stretch gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,400px)]">
          <aside
            className="relative min-h-[320px] overflow-hidden border border-line bg-surface"
            aria-label="Feature showcase"
          >
            <img
              src="/art/auth-hero.jpg"
              alt=""
              className="absolute inset-0 h-full w-full object-cover"
              draggable={false}
            />
            <div
              className="absolute inset-0 bg-gradient-to-br from-[#0b0d11] via-[#0b0d11]/75 to-[#0b0d11]/45"
              aria-hidden="true"
            />
            <div
              className="absolute inset-0 opacity-[0.18]"
              aria-hidden="true"
              style={{
                backgroundImage:
                  'linear-gradient(to right, #38bdf8 1px, transparent 1px), linear-gradient(to bottom, #38bdf8 1px, transparent 1px)',
                backgroundSize: '32px 32px',
              }}
            />
            <div className="relative flex h-full flex-col justify-between gap-8 p-6">
              <div>
                <div className="mb-2 flex items-center gap-2">
                  <span className="h-1.5 w-1.5 bg-gm" aria-hidden="true" />
                  <span className="tactical-label">Tactical Campaign OS</span>
                </div>
                <h2 className="max-w-md text-2xl leading-tight font-semibold tracking-tight text-ink">
                  Run the table. Track the story.
                </h2>
                <p className="mt-2 max-w-sm text-xs leading-relaxed text-ink-dim">
                  Maps, fog, entities, turns and a live player display — built
                  for game masters who keep every thread in view.
                </p>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                {HERO_HIGHLIGHTS.map((highlight) => {
                  const Icon = highlight.icon;
                  return (
                    <div
                      key={highlight.label}
                      className="border border-line/80 bg-canvas/70 px-2.5 py-2 backdrop-blur-sm"
                    >
                      <div className="flex items-center gap-1.5 font-mono text-[10px] font-semibold tracking-wide text-ink uppercase">
                        <Icon
                          size={12}
                          className="shrink-0 text-gm"
                          aria-hidden="true"
                        />
                        {highlight.label}
                      </div>
                      <p className="mt-1 text-[10px] leading-snug text-ink-faint">
                        {highlight.detail}
                      </p>
                    </div>
                  );
                })}
              </div>
            </div>
          </aside>

          <div className="w-full max-w-[400px] justify-self-center lg:justify-self-end">
            <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center border border-line bg-panel text-gm">
                <Shield size={17} strokeWidth={2} />
              </span>
              <div className="leading-tight">
                <div className="font-mono text-[11px] font-semibold tracking-[0.18em] text-ink-dim">
                  RPG MANAGER
                </div>
                <div className="font-mono text-[10px] tracking-[0.12em] text-ink-faint">
                  TACTICAL TABLE
                </div>
              </div>
            </div>
            <span className="tactical-badge border-line text-ink-faint">
              v0.1
            </span>
          </div>

          <section
            className="tactical-panel border-t-2 border-t-gm p-5"
            aria-labelledby="auth-heading"
          >
            <header className="mb-5 border-b border-line pb-4">
              <div className="mb-1 flex items-center gap-2">
                <span className="h-1.5 w-1.5 bg-gm" aria-hidden="true" />
                <span className="tactical-label">Operator Access</span>
              </div>
              <h1
                id="auth-heading"
                className="text-lg font-semibold tracking-tight text-ink"
              >
                {isRegister ? 'Create account' : 'Sign in'}
              </h1>
              <p className="mt-1 text-xs text-ink-dim">
                {isRegister
                  ? 'Register a new operator account for this server.'
                  : 'Authenticate to access your campaigns.'}
              </p>
            </header>

            {error ? (
              <div
                role="alert"
                className="mb-4 flex items-start gap-2 border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}

            <form className="space-y-3.5" onSubmit={handleSubmit} noValidate>
              <div>
                <label
                  htmlFor="auth-username"
                  className="tactical-label mb-1.5 block"
                >
                  Username
                </label>
                <div className="relative">
                  <User
                    size={14}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-faint"
                    aria-hidden="true"
                  />
                  <input
                    id="auth-username"
                    name="username"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    minLength={3}
                    maxLength={32}
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="operator_name"
                    className="tactical-input pl-8 font-mono"
                  />
                </div>
                {isRegister ? (
                  <p className="mt-1 font-mono text-[10px] text-ink-faint">
                    3-32 chars: a-z, A-Z, 0-9, _ or -
                  </p>
                ) : null}
              </div>

              <div>
                <label
                  htmlFor="auth-password"
                  className="tactical-label mb-1.5 block"
                >
                  Password
                </label>
                <div className="relative">
                  <Lock
                    size={14}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-faint"
                    aria-hidden="true"
                  />
                  <input
                    id="auth-password"
                    name="password"
                    type="password"
                    autoComplete={isRegister ? 'new-password' : 'current-password'}
                    required
                    minLength={isRegister ? 8 : undefined}
                    maxLength={200}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={isRegister ? 'Minimum 8 characters' : '••••••••'}
                    className="tactical-input pl-8 font-mono"
                  />
                </div>
              </div>

              {isRegister ? (
                <fieldset>
                  <legend className="tactical-label mb-1.5">Account role</legend>
                  <div className="grid grid-cols-2 gap-2">
                    <label
                      className={`flex cursor-pointer items-center justify-between border px-2.5 py-2 font-mono text-[11px] tracking-wide uppercase transition-colors ${
                        role === 'player'
                          ? 'border-player/60 bg-player-soft text-player'
                          : 'border-line bg-surface text-ink-dim hover:border-line-strong'
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        <User size={13} aria-hidden="true" />
                        Player
                      </span>
                      <input
                        type="radio"
                        name="role"
                        value="player"
                        checked={role === 'player'}
                        onChange={() => setRole('player')}
                        className="sr-only"
                      />
                    </label>
                    <label
                      className={`flex cursor-pointer items-center justify-between border px-2.5 py-2 font-mono text-[11px] tracking-wide uppercase transition-colors ${
                        role === 'gm'
                          ? 'border-gm/60 bg-gm-soft text-gm'
                          : 'border-line bg-surface text-ink-dim hover:border-line-strong'
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        <Shield size={13} aria-hidden="true" />
                        GM
                      </span>
                      <input
                        type="radio"
                        name="role"
                        value="gm"
                        checked={role === 'gm'}
                        onChange={() => setRole('gm')}
                        className="sr-only"
                      />
                    </label>
                  </div>
                  <p className="mt-2 flex items-start gap-1.5 text-[10px] leading-snug text-ink-faint">
                    <Shield
                      size={11}
                      className="mt-0.5 shrink-0 text-gm/80"
                      aria-hidden="true"
                    />
                    The first account on a fresh server can register as GM.
                    Later GM sign-ups require ALLOW_GM_SIGNUP.
                  </p>
                </fieldset>
              ) : null}

              <button
                type="submit"
                disabled={busy}
                className={`tactical-btn w-full ${
                  isRegister ? 'tactical-btn-gm' : 'tactical-btn-player'
                }`}
              >
                {busy ? (
                  <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                ) : null}
                {isRegister ? 'Create Account' : 'Sign In'}
              </button>
            </form>

            <div className="mt-4 flex items-center justify-between border-t border-line pt-3">
              <span className="text-[11px] text-ink-faint">
                {isRegister ? 'Already registered?' : 'No account yet?'}
              </span>
              <button
                type="button"
                onClick={() => switchMode(isRegister ? 'login' : 'register')}
                className="font-mono text-[11px] font-semibold tracking-wide text-player uppercase hover:underline"
              >
                {isRegister ? 'Back to sign in' : 'Create an account'}
              </button>
            </div>
          </section>

          <p className="mt-3 text-center font-mono text-[10px] leading-relaxed tracking-wide text-ink-faint">
            SESSION COOKIE // HTTPONLY // SAME-SITE LAX
          </p>
          </div>
        </div>
      </div>
    </main>
  );
}
