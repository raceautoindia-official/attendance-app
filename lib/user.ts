export interface StoredUser {
  id: number;
  emp_id: string;
  name: string;
  role: string;
}

export const USER_KEY = 'attendance_user';
const BIOMETRIC_EMP_KEY = 'biometric_emp_id';
const USER_CHANGED_EVENT = 'attendance-user-changed';

function notifyUserChanged(): void {
  try { window.dispatchEvent(new Event(USER_CHANGED_EVENT)); } catch { /* ignore */ }
}

export function storeUser(user: StoredUser): void {
  try {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    notifyUserChanged();
  } catch { /* ignore */ }
}

export function getStoredUser(): StoredUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as StoredUser) : null;
  } catch { return null; }
}

/**
 * Take a role the server has just told us, if it differs from the stored one.
 *
 * The stored user was written at login and NOWHERE else. The server, by
 * contrast, has always been current: /api/auth/refresh re-reads the employee
 * row every time it runs and mints the access token from that. So a role
 * change took effect on the server within minutes while the browser went on
 * drawing the interface for the old role until that person happened to sign
 * out and sign in again - which, for somebody who stays signed in, is never.
 *
 * Reena was made super_admin on 11 November and still had no Edit button on
 * Schedules on 10 December, because the button is drawn from this value and
 * this value had not been written since before the promotion.
 *
 * Returns whether anything changed.
 */
export function adoptServerRole(role: unknown): boolean {
  if (typeof role !== 'string' || !role) return false;
  const stored = getStoredUser();
  if (!stored || stored.role === role) return false;
  storeUser({ ...stored, role });
  return true;
}

export function clearStoredUser(): void {
  try {
    localStorage.removeItem(USER_KEY);
    notifyUserChanged();
  } catch { /* ignore */ }
}

export function storeBiometricEmpId(empId: string): void {
  try { localStorage.setItem(BIOMETRIC_EMP_KEY, empId); } catch { /* ignore */ }
}

export function getBiometricEmpId(): string | null {
  try { return localStorage.getItem(BIOMETRIC_EMP_KEY); } catch { return null; }
}

export function clearBiometricEmpId(): void {
  try { localStorage.removeItem(BIOMETRIC_EMP_KEY); } catch { /* ignore */ }
}
