/**
 * Task 32 gate tests (issue #14): `AuthScreen` server-status awareness and the
 * password visibility affordance.
 *
 * Covers the one-shot `GET /api/auth/status` probe, the GM radio lockout plus
 * operator hint when a bootstrapped server disallows GM sign-ups, the
 * `COOKIE_SECURE` over plain HTTP warning banner, and the Show/Hide password
 * toggle — which must stay named via `title` + `sr-only` text so
 * `getByLabelText(/password/i)` keeps resolving to exactly `#auth-password`.
 */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { AuthStatusDTO } from '@rpg-manager/shared';
import { AuthScreen } from '../components/AuthScreen';
import { authApi } from '../api/client';

const OPEN_STATUS: AuthStatusDTO = {
  initialized: false,
  allowGmSignup: true,
  cookieSecure: false,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function statusSpy(): MockInstance<typeof authApi.status> {
  return vi.spyOn(authApi, 'status');
}

/**
 * Drains the best-effort probe's promise chain inside `act` so the resulting
 * `setStatus` render never escapes the testing environment's act scope.
 */
async function flushProbe(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Spy whose promise the test resolves manually to order probe vs. clicks. */
function deferredStatus(): {
  spy: MockInstance<typeof authApi.status>;
  settle: (status: AuthStatusDTO) => void;
} {
  let settle!: (status: AuthStatusDTO) => void;
  const spy = vi.spyOn(authApi, 'status').mockReturnValue(
    new Promise<AuthStatusDTO>((resolve) => {
      settle = resolve;
    }),
  );
  return { spy, settle };
}

/* --------------------------------------------------------------------------
 * Password visibility toggle
 * ------------------------------------------------------------------------ */

describe('AuthScreen password visibility', () => {
  it('toggles the input between password and text without stealing its label', async () => {
    statusSpy().mockResolvedValue(OPEN_STATUS);
    render(<AuthScreen onLogin={vi.fn()} />);
    await flushProbe();

    const input = screen.getByLabelText(/password/i);
    expect(input).toHaveAttribute('id', 'auth-password');
    expect(input).toHaveAttribute('type', 'password');
    // The toggle names itself with `title`/`sr-only` text, never `aria-label`.
    expect(screen.queryAllByLabelText(/password/i)).toHaveLength(1);

    fireEvent.change(input, { target: { value: 'secret123' } });

    const show = screen.getByRole('button', { name: 'Show password' });
    expect(show).toHaveAttribute('title', 'Show password');
    fireEvent.click(show);

    const revealed = screen.getByLabelText(/password/i);
    expect(revealed).toHaveAttribute('type', 'text');
    expect(revealed).toHaveValue('secret123');
    expect(screen.queryAllByLabelText(/password/i)).toHaveLength(1);

    const hide = screen.getByRole('button', { name: 'Hide password' });
    expect(hide).toHaveAttribute('title', 'Hide password');
    fireEvent.click(hide);

    expect(screen.getByLabelText(/password/i)).toHaveAttribute(
      'type',
      'password',
    );
    expect(screen.getByLabelText(/password/i)).toHaveValue('secret123');
  });

  it('offers the toggle in registration mode too', async () => {
    statusSpy().mockResolvedValue(OPEN_STATUS);
    render(<AuthScreen initialMode="register" onRegister={vi.fn()} />);
    await flushProbe();

    const input = screen.getByLabelText(/password/i);
    expect(input).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(screen.getByLabelText(/password/i)).toHaveAttribute('type', 'text');
  });

  it('still submits credentials through the hidden field', async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    statusSpy().mockResolvedValue(OPEN_STATUS);
    render(<AuthScreen onLogin={onLogin} />);
    await flushProbe();

    fireEvent.change(screen.getByLabelText(/username/i), {
      target: { value: 'vellum' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    fireEvent.change(screen.getByLabelText(/password/i), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() =>
      expect(onLogin).toHaveBeenCalledWith('vellum', 'secret123'),
    );
  });
});

/* --------------------------------------------------------------------------
 * One-shot status probe
 * ------------------------------------------------------------------------ */

describe('AuthScreen status probe', () => {
  it('probes /api/auth/status exactly once per mount', async () => {
    const spy = statusSpy().mockResolvedValue(OPEN_STATUS);
    const { rerender } = render(<AuthScreen onLogin={vi.fn()} />);

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await flushProbe();
    rerender(<AuthScreen onLogin={vi.fn()} />);
    await flushProbe();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('ignores a failed probe and leaves both roles selectable', async () => {
    const spy = statusSpy().mockRejectedValue(new Error('offline'));
    render(<AuthScreen initialMode="register" onRegister={vi.fn()} />);

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await flushProbe();

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(
      screen.getByText(/first account on a fresh server can register as gm/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/npm run admin -- promote/i),
    ).not.toBeInTheDocument();

    const gm = screen.getByRole('radio', { name: /^gm$/i });
    expect(gm).toBeEnabled();
    fireEvent.click(gm);
    expect(gm).toBeChecked();
  });

  it('keeps the GM radio open while GM sign-ups are allowed', async () => {
    const spy = statusSpy().mockResolvedValue({
      initialized: true,
      allowGmSignup: true,
      cookieSecure: false,
    });
    render(<AuthScreen initialMode="register" onRegister={vi.fn()} />);

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await flushProbe();

    const gm = screen.getByRole('radio', { name: /^gm$/i });
    expect(gm).toBeEnabled();
    fireEvent.click(gm);
    expect(gm).toBeChecked();
    expect(
      screen.queryByText(/npm run admin -- promote/i),
    ).not.toBeInTheDocument();
  });

  it('locks the GM role and shows the operator hint once GM sign-ups close', async () => {
    const onRegister = vi.fn().mockResolvedValue(undefined);
    const { spy, settle } = deferredStatus();
    render(<AuthScreen initialMode="register" onRegister={onRegister} />);
    expect(spy).toHaveBeenCalledTimes(1);

    // A GM choice made before the probe settles is coerced back to player.
    const gm = screen.getByRole('radio', { name: /^gm$/i });
    fireEvent.click(gm);
    expect(gm).toBeChecked();

    await act(async () => {
      settle({ initialized: true, allowGmSignup: false, cookieSecure: false });
    });

    await waitFor(() => expect(gm).toBeDisabled());
    expect(gm).not.toBeChecked();
    expect(screen.getByRole('radio', { name: /player/i })).toBeChecked();

    // Guidance stays intact and the concise operator hint appears below it.
    expect(
      screen.getByText(/first account on a fresh server can register as gm/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/GM sign-ups are locked on this server/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/npm run admin -- promote <user>/),
    ).toBeInTheDocument();
    expect(screen.getByText(/ALLOW_GM_SIGNUP=true/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/username/i), {
      target: { value: 'locked_out_gm' },
    });
    fireEvent.change(screen.getByLabelText(/password/i), {
      target: { value: 'password123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create Account' }));

    await waitFor(() =>
      expect(onRegister).toHaveBeenCalledWith(
        'locked_out_gm',
        'password123',
        'player',
      ),
    );
  });
});

/* --------------------------------------------------------------------------
 * COOKIE_SECURE over plain HTTP
 * ------------------------------------------------------------------------ */

describe('AuthScreen cookie security warning', () => {
  it('warns in a live status region when secure cookies meet plain HTTP', async () => {
    // jsdom serves the suite from http://localhost:3000.
    expect(window.location.protocol).toBe('http:');

    const spy = statusSpy().mockResolvedValue({
      initialized: true,
      allowGmSignup: true,
      cookieSecure: true,
    });
    render(<AuthScreen onLogin={vi.fn()} />);

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await flushProbe();
    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent(/COOKIE_SECURE=true/i);
    expect(banner).toHaveTextContent(/plain HTTP/i);
    expect(banner).toHaveTextContent(/HTTPS/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays quiet when cookies are not forced secure', async () => {
    const spy = statusSpy().mockResolvedValue({
      initialized: true,
      allowGmSignup: true,
      cookieSecure: false,
    });
    render(<AuthScreen initialMode="register" onRegister={vi.fn()} />);

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await flushProbe();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^gm$/i })).toBeEnabled();
  });
});
