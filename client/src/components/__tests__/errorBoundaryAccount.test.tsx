/**
 * Task 30 gate tests: `ErrorBoundary` glass fallback + recovery paths,
 * `AccountModal` password-change validation/feedback, and the manual
 * `useCampaignSocket.reconnect()` socket lifecycle restart.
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
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { UserDTO } from '@rpg-manager/shared';
import { AccountModal } from '../AccountModal';
import { ErrorBoundary } from '../ErrorBoundary';
import { ApiError, authApi } from '../../api/client';
import {
  useCampaignSocket,
  type UseCampaignSocketOptions,
  type UseCampaignSocketResult,
} from '../../hooks/useCampaignSocket';

const ISO = '2026-01-01T00:00:00.000Z';

const USER: UserDTO = {
  id: 'user-1',
  username: 'vellum',
  role: 'gm',
  createdAt: ISO,
};

afterEach(() => {
  cleanup();
});

/* --------------------------------------------------------------------------
 * ErrorBoundary
 * ------------------------------------------------------------------------ */

/** Unconditionally throws during render. */
function Bomb(): never {
  throw new Error('kaboom');
}

/** Throws only while `shouldThrow` is set, so recovery can be scripted. */
let shouldThrow = true;

function ToggleBomb() {
  if (shouldThrow) throw new Error('reset please');
  return <p>Recovered</p>;
}

describe('ErrorBoundary', () => {
  // React logs every caught render error to console.error; keep the gate
  // output clean. `restoreMocks: true` (vitest config) restores the spy.
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('renders children untouched while nothing throws', () => {
    render(
      <ErrorBoundary>
        <p>operational</p>
      </ErrorBoundary>,
    );

    expect(screen.getByText('operational')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('catches render errors in the glass fallback and reports onError', () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary onError={onError}>
        <Bomb />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Try Again' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Reload Page' }),
    ).toBeInTheDocument();

    expect(onError).toHaveBeenCalledTimes(1);
    const [caught, info] = onError.mock.calls[0] as unknown as [
      Error,
      { componentStack: string },
    ];
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe('kaboom');
    expect(typeof info.componentStack).toBe('string');
  });

  it('uses a custom title when provided', () => {
    render(
      <ErrorBoundary title="Map stage error">
        <Bomb />
      </ErrorBoundary>,
    );

    expect(screen.getByText('Map stage error')).toBeInTheDocument();
    expect(
      screen.queryByText('Something went wrong'),
    ).not.toBeInTheDocument();
  });

  it('toggles error details with aria-expanded', () => {
    render(
      <ErrorBoundary>
        <Bomb />
      </ErrorBoundary>,
    );

    const toggle = screen.getByRole('button', { name: 'Show error details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/kaboom/)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    const hide = screen.getByRole('button', { name: 'Hide error details' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/kaboom/)).toBeInTheDocument();

    fireEvent.click(hide);
    expect(
      screen.getByRole('button', { name: 'Show error details' }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/kaboom/)).not.toBeInTheDocument();
  });

  it('recovers through Try Again once children stop throwing', () => {
    shouldThrow = true;
    render(
      <ErrorBoundary>
        <ToggleBomb />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

    expect(screen.getByText('Recovered')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('auto-resets when resetKey changes', async () => {
    shouldThrow = true;
    const { rerender } = render(
      <ErrorBoundary resetKey="scene-1">
        <ToggleBomb />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();

    shouldThrow = false;
    rerender(
      <ErrorBoundary resetKey="scene-2">
        <ToggleBomb />
      </ErrorBoundary>,
    );

    expect(await screen.findByText('Recovered')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('honours a custom fallback node', () => {
    render(
      <ErrorBoundary fallback={<p>custom fallback</p>}>
        <Bomb />
      </ErrorBoundary>,
    );

    expect(screen.getByText('custom fallback')).toBeInTheDocument();
    expect(
      screen.queryByText('Something went wrong'),
    ).not.toBeInTheDocument();
  });

  it('honours a custom fallback render function with reset access', () => {
    shouldThrow = true;
    render(
      <ErrorBoundary
        fallback={({ error, reset }) => (
          <div>
            <p>{`custom fn: ${error.message}`}</p>
            <button type="button" onClick={reset}>
              custom reset
            </button>
          </div>
        )}
      >
        <ToggleBomb />
      </ErrorBoundary>,
    );
    expect(screen.getByText('custom fn: reset please')).toBeInTheDocument();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: 'custom reset' }));

    expect(screen.getByText('Recovered')).toBeInTheDocument();
    expect(screen.queryByText(/custom fn/)).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * AccountModal
 * ------------------------------------------------------------------------ */

describe('AccountModal', () => {
  let changePassword: MockInstance<typeof authApi.changePassword>;

  beforeEach(() => {
    changePassword = vi
      .spyOn(authApi, 'changePassword')
      .mockResolvedValue({ ok: true });
  });

  function open(user: UserDTO = USER) {
    return render(<AccountModal isOpen user={user} onClose={vi.fn()} />);
  }

  function fill(
    current: string,
    next: string,
    confirm: string,
  ): void {
    fireEvent.change(screen.getByLabelText('Current password'), {
      target: { value: current },
    });
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: next },
    });
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: confirm },
    });
  }

  function submit(): void {
    fireEvent.click(screen.getByRole('button', { name: 'Update password' }));
  }

  it('renders nothing while closed', () => {
    const { container } = render(
      <AccountModal isOpen={false} user={USER} onClose={vi.fn()} />,
    );

    expect(container).toBeEmptyDOMElement();
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('shows the username, role pill and password fields', () => {
    const { unmount } = open();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('vellum')).toBeInTheDocument();
    expect(screen.getByText('GM')).toBeInTheDocument();
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toBeInTheDocument();
    expect(
      screen.getByLabelText('Confirm new password'),
    ).toBeInTheDocument();

    unmount();
    open({ ...USER, role: 'player' });
    expect(screen.getByText('PLAYER')).toBeInTheDocument();
  });

  it('rejects an empty current password without calling the API', () => {
    open();
    fill('', 'n3w-pass-9', 'n3w-pass-9');
    submit();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter your current password.',
    );
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('rejects a short new password', () => {
    open();
    fill('current-pass', 'short', 'short');
    submit();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'New password must be between 8 and 200 characters.',
    );
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('rejects an over-length new password', () => {
    open();
    fill('current-pass', 'x'.repeat(201), 'x'.repeat(201));
    submit();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'New password must be between 8 and 200 characters.',
    );
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('rejects a mismatched confirmation', () => {
    open();
    fill('current-pass', 'n3w-pass-9', 'other-pass');
    submit();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'New password and confirmation do not match.',
    );
    expect(changePassword).not.toHaveBeenCalled();
  });

  it('clears stale error feedback when a field is edited', () => {
    open();
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter your current password.',
    );

    fireEvent.change(screen.getByLabelText('Current password'), {
      target: { value: 'current-pass' },
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('submits the change, clears fields and shows a status confirmation', async () => {
    open();
    fill('current-pass', 'n3w-pass-9', 'n3w-pass-9');
    submit();

    await waitFor(() => expect(changePassword).toHaveBeenCalledTimes(1));
    expect(changePassword).toHaveBeenCalledWith({
      currentPassword: 'current-pass',
      newPassword: 'n3w-pass-9',
    });

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Password updated.',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Current password')).toHaveValue('');
    expect(screen.getByLabelText('New password')).toHaveValue('');
    expect(screen.getByLabelText('Confirm new password')).toHaveValue('');
  });

  it('surfaces API failures as an alert and keeps the entered values', async () => {
    changePassword.mockRejectedValueOnce(
      new ApiError(401, 'Current password is incorrect.', 'invalid_credentials'),
    );
    open();
    fill('current-pass', 'n3w-pass-9', 'n3w-pass-9');
    submit();

    await waitFor(() => expect(changePassword).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Current password is incorrect.',
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Current password')).toHaveValue(
      'current-pass',
    );
  });
});

/* --------------------------------------------------------------------------
 * useCampaignSocket.reconnect()
 * ------------------------------------------------------------------------ */

type WsListener = (event: { data?: string }) => void;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, WsListener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: WsListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: WsListener): void {
    const list = (this.listeners.get(type) ?? []).filter(
      (existing) => existing !== listener,
    );
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  emit(type: string, event: { data?: string } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  receive(message: unknown): void {
    this.emit('message', { data: JSON.stringify(message) });
  }
}

describe('useCampaignSocket.reconnect()', () => {
  let socket: UseCampaignSocketResult | undefined;

  function SocketProbe({ options }: { options: UseCampaignSocketOptions }) {
    socket = useCampaignSocket(options);
    return null;
  }

  beforeEach(() => {
    FakeWebSocket.instances = [];
    socket = undefined;
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    FakeWebSocket.instances = [];
    socket = undefined;
  });

  it('clears lastError, tears down the old socket and opens a fresh one', () => {
    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const first = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      first.open();
    });
    expect(socket?.status).toBe('connected');

    // A server-side error frame surfaces as `lastError`.
    act(() => {
      first.receive({ type: 'error', code: 'ws_error', message: 'kaboom' });
    });
    expect(socket?.lastError).toBe('ws_error: kaboom');

    act(() => {
      socket?.reconnect();
    });

    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1] as FakeWebSocket;
    expect(second).not.toBe(first);
    expect(second.url).toContain('campaignId=campaign-1');
    // The stale socket was closed by the lifecycle effect cleanup.
    expect(first.readyState).toBe(FakeWebSocket.CLOSED);
    expect(socket?.lastError).toBeNull();
    expect(socket?.status).toBe('connecting');

    act(() => {
      second.open();
    });
    expect(socket?.status).toBe('connected');
    expect(socket?.lastError).toBeNull();
  });
});
