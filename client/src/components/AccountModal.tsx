/**
 * Account modal (spec Section 4.6, issue #14): shows the signed-in identity
 * and performs the authenticated password change against
 * `POST /api/auth/password`.
 *
 * The form validates locally (non-empty current password, 8..200 char new
 * password, matching confirmation) so the server is only reached with a
 * well-formed request; on success the fields clear and a `role="status"`
 * confirmation appears, while failures surface as a `role="alert"` inline
 * error carrying the server's message.
 */

import { useState, type ChangeEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  KeyRound,
  Loader2,
  Shield,
  User,
  X,
} from 'lucide-react';
import type { UserDTO } from '@rpg-manager/shared';
import { ApiError, authApi } from '../api/client';

export interface AccountModalProps {
  /** Renders nothing (and sends no requests) until opened. */
  isOpen: boolean;
  user: UserDTO;
  onClose: () => void;
}

const NEW_PASSWORD_MIN = 8;
const NEW_PASSWORD_MAX = 200;

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The password change failed. Please try again.';
}

export function AccountModal({ isOpen, user, onClose }: AccountModalProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  if (!isOpen) return null;

  /** Any edit clears stale feedback so the modal never mixes messages. */
  function edit(apply: (value: string) => void) {
    return (event: ChangeEvent<HTMLInputElement>) => {
      apply(event.target.value);
      setError(null);
      setSuccess(null);
    };
  }

  async function submit(): Promise<void> {
    if (!currentPassword) {
      setSuccess(null);
      setError('Enter your current password.');
      return;
    }
    if (
      newPassword.length < NEW_PASSWORD_MIN ||
      newPassword.length > NEW_PASSWORD_MAX
    ) {
      setSuccess(null);
      setError(
        `New password must be between ${NEW_PASSWORD_MIN} and ${NEW_PASSWORD_MAX} characters.`,
      );
      return;
    }
    if (newPassword !== confirmPassword) {
      setSuccess(null);
      setError('New password and confirmation do not match.');
      return;
    }

    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      await authApi.changePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSuccess(
        'Password updated. Use your new password next time you sign in.',
      );
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit();
  }

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/75 p-3 sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-modal-title"
        className="glass-surface-strong mx-auto flex w-full max-w-md flex-col rounded-2xl"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <KeyRound size={13} className="text-gm" aria-hidden="true" />
              <span className="tactical-label text-gm/80">Account</span>
            </div>
            <h2
              id="account-modal-title"
              className="flex flex-wrap items-center gap-2 text-base font-semibold tracking-tight"
            >
              <span className="truncate">{user.username}</span>
              <span
                className={`tactical-badge ${
                  user.role === 'gm' ? 'text-gm' : 'text-player'
                }`}
              >
                {user.role === 'gm' ? (
                  <Shield size={10} aria-hidden="true" />
                ) : (
                  <User size={10} aria-hidden="true" />
                )}
                {user.role === 'gm' ? 'GM' : 'PLAYER'}
              </span>
            </h2>
          </div>
          <button
            type="button"
            className="tactical-btn tactical-btn-ghost min-h-0 shrink-0 px-1.5 py-1"
            title="Close account settings"
            aria-label="Close account settings"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <form
          className="grid gap-2.5 px-4 py-3"
          onSubmit={handleSubmit}
          noValidate
        >
          <label className="block">
            <span className="tactical-label mb-1 block">Current password</span>
            <input
              type="password"
              aria-label="Current password"
              className="tactical-input"
              autoComplete="current-password"
              value={currentPassword}
              onChange={edit(setCurrentPassword)}
            />
          </label>

          <label className="block">
            <span className="tactical-label mb-1 block">New password</span>
            <input
              type="password"
              aria-label="New password"
              className="tactical-input"
              autoComplete="new-password"
              maxLength={NEW_PASSWORD_MAX}
              value={newPassword}
              onChange={edit(setNewPassword)}
            />
          </label>

          <label className="block">
            <span className="tactical-label mb-1 block">
              Confirm new password
            </span>
            <input
              type="password"
              aria-label="Confirm new password"
              className="tactical-input"
              autoComplete="new-password"
              maxLength={NEW_PASSWORD_MAX}
              value={confirmPassword}
              onChange={edit(setConfirmPassword)}
            />
          </label>

          <p className="text-[10px] text-ink-faint">
            Changing your password keeps this session signed in; the new
            password applies on your next sign-in.
          </p>

          {error ? (
            <div
              role="alert"
              className="flex items-center gap-2 border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger"
            >
              <AlertTriangle size={12} aria-hidden="true" />
              {error}
            </div>
          ) : null}

          {success ? (
            <div
              role="status"
              className="flex items-center gap-2 border border-success/40 bg-success/10 px-2.5 py-1.5 text-[11px] text-success"
            >
              <Check size={12} aria-hidden="true" />
              {success}
            </div>
          ) : null}

          <div className="mt-0.5 flex flex-wrap items-center justify-end gap-1.5">
            <button
              type="button"
              className="tactical-btn"
              onClick={onClose}
              disabled={busy}
            >
              Close
            </button>
            <button
              type="submit"
              className="tactical-btn tactical-btn-gm"
              disabled={busy}
            >
              {busy ? (
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              ) : (
                <KeyRound size={12} aria-hidden="true" />
              )}
              Update password
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
