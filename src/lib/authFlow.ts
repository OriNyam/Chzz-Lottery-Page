const LOGOUT_GENERATION_KEY = "fair-chzzk-logout-generation";
const PENDING_LOGIN_KEY = "fair-chzzk-pending-login-generation";
const INITIAL_GENERATION = "initial";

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
