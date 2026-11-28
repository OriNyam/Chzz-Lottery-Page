import type { AuthSession } from "./auth";

const LOGOUT_GENERATION_KEY = "fair-chzzk-logout-generation";
const PENDING_LOGIN_KEY = "fair-chzzk-pending-login-generation";
const OBSERVED_SESSION_KEY = "fair-chzzk-observed-session-version";
const INITIAL_GENERATION = "initial";

/** A public change marker, never the HttpOnly session ID or an OAuth token. */
export function verifiedAuthVersion(session: AuthSession): string {
  return session.authenticated ? session.sessionVersion : "guest";
}

/** Notify other tabs only after a verified server session differs from the last observation. */
export function recordVerifiedAuthSession(session: AuthSession): boolean {
  try {
    const previous = localStorage.getItem(OBSERVED_SESSION_KEY);
    const next = verifiedAuthVersion(session);
    localStorage.setItem(OBSERVED_SESSION_KEY, next);
    return previous !== null && previous !== next;
  } catch {
    return false;
  }
}

/** Keep the login attempt in this tab while sharing only explicit logout events. */
export function beginOAuthLogin(): void {
  try {
    sessionStorage.removeItem(PENDING_LOGIN_KEY);
    const generation = localStorage.getItem(LOGOUT_GENERATION_KEY) ?? INITIAL_GENERATION;
    sessionStorage.setItem(PENDING_LOGIN_KEY, generation);
  } catch { /* Storage restrictions must not prevent an ordinary OAuth login. */ }
}

export function recordOAuthLogout(): void {
  try {
    localStorage.setItem(LOGOUT_GENERATION_KEY, crypto.randomUUID());
  } catch { /* Cancellation is enforced only when the browser provides evidence. */ }
}

export function oauthLoginWasCancelled(): boolean {
  try {
    const pending = sessionStorage.getItem(PENDING_LOGIN_KEY);
    if (pending === null) return false;
    return pending !== (localStorage.getItem(LOGOUT_GENERATION_KEY) ?? INITIAL_GENERATION);
  } catch {
    return false;
  }
}

export function finishOAuthLogin(): void {
  try {
    sessionStorage.removeItem(PENDING_LOGIN_KEY);
  } catch { /* A blocked session store must not interrupt the existing app. */ }
}
