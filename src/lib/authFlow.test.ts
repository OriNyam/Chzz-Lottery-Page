import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginOAuthLogin,
  finishOAuthLogin,
  oauthLoginWasCancelled,
  recordOAuthLogout,
  recordVerifiedAuthSession,
  verifiedAuthVersion,
} from "./authFlow";
import type { AuthSession } from "./auth";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => { values.clear(); },
    key: index => [...values.keys()][index] ?? null,
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
});

afterEach(() => { vi.unstubAllGlobals(); });

const guest: AuthSession = { authenticated: false, available: true };
const loggedIn: AuthSession = {
  authenticated: true, available: true, sessionVersion: "public-session-version-123456789",
  channel: { channelId: "a".repeat(32), channelName: "로그인 채널", channelImageUrl: "", followerCount: 1, verifiedMark: false },
};

describe("verified session changes", () => {
  it("records an initial observation without treating it as a changed login", () => {
    expect(recordVerifiedAuthSession(loggedIn)).toBe(false);
    expect(recordVerifiedAuthSession(loggedIn)).toBe(false);
    expect(localStorage.getItem(localStorage.key(0)!)).toBe(loggedIn.sessionVersion);
  });

  it("signals an actual login, account replacement and logout exactly once", () => {
    expect(recordVerifiedAuthSession(guest)).toBe(false);
    expect(recordVerifiedAuthSession(loggedIn)).toBe(true);
    expect(recordVerifiedAuthSession(loggedIn)).toBe(false);
    const replacement: AuthSession = { ...loggedIn, sessionVersion: "another-public-session-version" };
    expect(recordVerifiedAuthSession(replacement)).toBe(true);
    expect(recordVerifiedAuthSession(guest)).toBe(true);
    expect(recordVerifiedAuthSession(guest)).toBe(false);
  });

  it("does not signal changes for forged success URLs when the verified session is unchanged", () => {
    recordVerifiedAuthSession(loggedIn);
    vi.stubGlobal("window", { location: { href: "https://vote.example/?auth_success=1" } });
    expect(recordVerifiedAuthSession(loggedIn)).toBe(false);
    expect(verifiedAuthVersion(loggedIn)).toBe(loggedIn.sessionVersion);
    expect(verifiedAuthVersion(guest)).toBe("guest");
  });

  it("does not reset other tabs when local session observation storage is unavailable", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new DOMException("Denied", "SecurityError"); } });
    expect(recordVerifiedAuthSession(loggedIn)).toBe(false);
  });
});

describe("browser OAuth cancellation", () => {
  it("starts an ordinary login without changing the shared logout generation", () => {
    beginOAuthLogin();
    expect(oauthLoginWasCancelled()).toBe(false);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(1);
  });

  it("detects a logout from another tab while the callback is pending", () => {
    beginOAuthLogin();
    const loginTab = sessionStorage;
    vi.stubGlobal("sessionStorage", memoryStorage());
    recordOAuthLogout();
    vi.stubGlobal("sessionStorage", loginTab);
    expect(oauthLoginWasCancelled()).toBe(true);
  });

  it("allows a new login after logout and still detects a later logout", () => {
    beginOAuthLogin();
    recordOAuthLogout();
    expect(oauthLoginWasCancelled()).toBe(true);
    beginOAuthLogin();
    expect(oauthLoginWasCancelled()).toBe(false);
    recordOAuthLogout();
    expect(oauthLoginWasCancelled()).toBe(true);
  });

  it("does not treat an unrelated logout as cancellation without a pending login", () => {
    recordOAuthLogout();
    expect(oauthLoginWasCancelled()).toBe(false);
  });

  it("clears finished attempts without changing the shared logout event", () => {
    recordOAuthLogout();
    const previousGeneration = localStorage.getItem(localStorage.key(0)!);
    beginOAuthLogin();
    finishOAuthLogin();
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.getItem(localStorage.key(0)!)).toBe(previousGeneration);
    recordOAuthLogout();
    expect(oauthLoginWasCancelled()).toBe(false);
  });

  it("keeps login usable when local storage access is denied", () => {
    const denied = () => { throw new DOMException("Denied", "SecurityError"); };
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
    expect(beginOAuthLogin).not.toThrow();
    expect(recordOAuthLogout).not.toThrow();
    expect(oauthLoginWasCancelled()).toBe(false);
    expect(finishOAuthLogin).not.toThrow();
  });

  it("keeps login usable when per-tab storage access is denied", () => {
    const denied = () => { throw new DOMException("Denied", "SecurityError"); };
    vi.stubGlobal("sessionStorage", { getItem: denied, setItem: denied, removeItem: denied });
    expect(beginOAuthLogin).not.toThrow();
    expect(recordOAuthLogout).not.toThrow();
    expect(oauthLoginWasCancelled()).toBe(false);
    expect(finishOAuthLogin).not.toThrow();
  });
});
