import api from '@/lib/api';
import { getRefreshToken } from '@/lib/auth';
import { useAuthStore } from '@/store/auth.store';

/**
 * Signs out on the server too (the refresh token is revoked), then clears this browser. Used by
 * "Sign in with a different email", so the account the buyer leaves really is signed out.
 */
export async function signOutEverywhere(): Promise<void> {
  try {
    const refreshToken = getRefreshToken();
    if (refreshToken) await api.post('/auth/logout', { refreshToken });
  } catch {
    // The local sign-out below still happens.
  } finally {
    useAuthStore.getState().logout();
  }
}
