/**
 * Session state for the SPA.
 *
 * The server stores the session in the httpOnly `rpg_session` cookie, so the
 * provider only has to hydrate `GET /api/auth/me` on boot and keep the user
 * DTO in React state after login/registration.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { UserDTO, UserRole } from '@rpg-manager/shared';
import { ApiError, authApi } from '../api/client';

export interface AuthContextValue {
  user: UserDTO | null;
  /** True only while the initial session probe is in flight. */
  loading: boolean;
  error: string | null;
  login(username: string, password: string): Promise<void>;
  register(
    username: string,
    password: string,
    role?: UserRole,
  ): Promise<void>;
  logout(): Promise<void>;
  refresh(): Promise<void>;
  clearError(): void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Authentication failed. Please try again.';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const { user: currentUser } = await authApi.me();
      setUser(currentUser);
      setError(null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        // A missing session is a normal logged-out state, not an error.
        setUser(null);
        setError(null);
      } else {
        setUser(null);
        setError(errorMessage(caught));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async (username: string, password: string) => {
    setError(null);
    try {
      const { user: currentUser } = await authApi.login({ username, password });
      setUser(currentUser);
    } catch (caught) {
      setError(errorMessage(caught));
      throw caught;
    }
  }, []);

  const register = useCallback(
    async (username: string, password: string, role: UserRole = 'player') => {
      setError(null);
      try {
        const { user: currentUser } = await authApi.register({
          username,
          password,
          role,
        });
        setUser(currentUser);
      } catch (caught) {
        setError(errorMessage(caught));
        throw caught;
      }
    },
    [],
  );

  const logout = useCallback(async () => {
    setError(null);
    try {
      await authApi.logout();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setUser(null);
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      loading,
      error,
      login,
      register,
      logout,
      refresh,
      clearError,
    }),
    [user, loading, error, login, register, logout, refresh, clearError],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Strict accessor for components that must live inside `<AuthProvider>`. */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside an <AuthProvider>');
  }
  return context;
}

/**
 * Non-throwing accessor used by presentational shells. This keeps the lobby and
 * auth panel testable without a provider while still wiring production state
 * when one is mounted.
 */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}
