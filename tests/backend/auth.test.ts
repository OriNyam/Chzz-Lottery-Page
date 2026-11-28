import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAuth, handleOfficialApi, type AuthEnv } from "../../functions/_shared/auth";
import { AuthStoreCore, type AuthPersistence, type PersistentAuthState } from "../../auth-worker/store";
import type { AuthStoreNamespace } from "../../shared/auth-store";

const ORIGIN = "https://vote.example.com";
const CHANNEL_ID = "a".repeat(32);
const OTHER_ID = "b".repeat(32);
class MemoryPersistence implements AuthPersistence {
  value: PersistentAuthState | null = null;
  read() { return structuredClone(this.value); }
  write(value: PersistentAuthState | null) { this.value = structuredClone(value); }
  async setAlarm() {}
  async deleteAlarm() {}
}
const stores = new Map<string, { core: AuthStoreCore; storage: MemoryPersistence }>();
const lookup = vi.fn((name: string) => {
  let entry = stores.get(name);
  if (!entry) {
    const storage = new MemoryPersistence();
    entry = { core: new AuthStoreCore(storage, () => Date.now()), storage };
    stores.set(name, entry);
  }
  return entry.core;
});
const namespace: AuthStoreNamespace = { getByName: lookup };
const env: AuthEnv = {
  CHZZK_CLIENT_ID: "test-client", CHZZK_CLIENT_SECRET: "test-client-secret",
  CHZZK_SESSION_SECRET: "test-cookie-encryption-secret-at-least-32-characters", AUTH_STORE: namespace,
};
const upstream = vi.fn<typeof fetch>();
function request(path: string, init: RequestInit = {}): Request { return new Request(`${ORIGIN}${path}`, init); }
function ownRequest(path: string, sessionCookie = "", init: RequestInit = {}): Request {
  const headers = new Headers(init.headers); headers.set("Origin", ORIGIN); headers.set("Cookie", sessionCookie);
  return request(path, { ...init, headers });
}
function envelope(content: unknown, status = 200): Response { return Response.json({ code: status, content }, { status }); }
function cookiePair(response: Response): string {
  const found = (response.headers.get("Set-Cookie") ?? "").match(/(?:^|,\s*)(fair_chzzk_sid=[^;]*)/);
  if (!found) throw new Error("Missing test SID cookie");
  return found[1];
}
async function beginLogin(existingCookie = "") {
  const response = await handleAuth(ownRequest("/api/auth/login", existingCookie), env);
  const authorize = new URL(response.headers.get("Location")!);
  return { state: authorize.searchParams.get("state")!, sidCookie: cookiePair(response), response };
}
function queueLogin(expiresIn = 86400) {
  upstream.mockResolvedValueOnce(envelope({ accessToken: "test-access", refreshToken: "test-refresh", expiresIn }));
  upstream.mockResolvedValueOnce(envelope({ channelId: CHANNEL_ID, channelName: "로그인 채널" }));
  upstream.mockResolvedValueOnce(envelope({ data: [{ channelId: CHANNEL_ID, channelName: "다른 이름", channelImageUrl: "https://example.com/avatar.png", followerCount: 123, verifiedMark: true }] }));
}
async function signedIn(expiresIn = 86400): Promise<string> {
  const { state, sidCookie } = await beginLogin(); queueLogin(expiresIn);
  const response = await handleAuth(ownRequest(`/api/auth/callback?code=test-code&state=${state}`, sidCookie), env);
  expect(response.headers.get("Location")).toBe(`${ORIGIN}/?auth_success=1`);
  return cookiePair(response);
}

beforeEach(() => { vi.useRealTimers(); stores.clear(); lookup.mockClear(); upstream.mockReset(); vi.stubGlobal("fetch", upstream); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("server-side OAuth sessions", () => {
  it("preserves guest mode if settings or the server store are missing", async () => {
    for (const configuration of [{}, { ...env, AUTH_STORE: undefined }]) {
      const response = await handleAuth(request("/api/auth/session"), configuration);
      expect(await response.json()).toEqual({ authenticated: false, available: false });
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(upstream).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
  });

  it("sets only an opaque signed HttpOnly SID while storing state on the server", async () => {
    const { state, sidCookie, response } = await beginLogin();
    const authorize = new URL(response.headers.get("Location")!);
    expect(authorize.origin).toBe("https://chzzk.naver.com");
    expect(authorize.searchParams.get("redirectUri")).toBe(`${ORIGIN}/api/auth/callback`);
    expect(sidCookie).toMatch(/^fair_chzzk_sid=s1\.[\w-]{43}\.[\w-]{43}$/);
    expect(sidCookie).not.toContain(state);
    const value = response.headers.get("Set-Cookie")!;
    for (const flag of ["HttpOnly", "SameSite=Lax", "Secure", "Path=/api"]) expect(value).toContain(flag);
    expect(value).not.toContain("fair_chzzk_oauth_state=");
    expect(lookup.mock.calls[0][0]).toMatch(/^session:[a-f0-9]{64}$/);
    expect(lookup.mock.calls[0][0]).not.toContain(sidCookie.split(".")[1]);
  });

  it("rejects third-party starts and incorrect redirect configuration before store allocation", async () => {
    expect((await handleAuth(request("/api/auth/login", { headers: { Origin: "https://evil.example" } }), env)).status).toBe(403);
    const response = await handleAuth(request("/api/auth/login"), { ...env, CHZZK_REDIRECT_URI: "https://evil.example/callback" });
    expect(response.headers.get("Location")).toContain("auth_not_configured");
    expect(lookup).not.toHaveBeenCalled(); expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects missing, mismatched, tampered, expired and consumed state before token exchange", async () => {
    const { state, sidCookie } = await beginLogin();
    for (const [value, cookie] of [[state, ""], [state, `${sidCookie}tampered`], ["wrong-state", sidCookie]]) {
      const response = await handleAuth(ownRequest(`/api/auth/callback?code=test&state=${value}`, cookie), env);
      expect(response.headers.get("Location")).toContain("invalid_state");
    }
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + 601_000);
    const expired = await handleAuth(ownRequest(`/api/auth/callback?code=test&state=${state}`, sidCookie), env);
    expect(expired.headers.get("Location")).toContain("invalid_state"); expect(upstream).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const next = await beginLogin(); queueLogin();
    await handleAuth(ownRequest(`/api/auth/callback?code=first&state=${next.state}`, next.sidCookie), env);
    const count = upstream.mock.calls.length;
    const replay = await handleAuth(ownRequest(`/api/auth/callback?code=replay&state=${next.state}`, next.sidCookie), env);
    expect(replay.headers.get("Location")).toContain("invalid_state"); expect(upstream).toHaveBeenCalledTimes(count);
  });

  it("keeps OAuth tokens out of cookies, JSON and plaintext storage, with separate public session version", async () => {
    const sidCookie = await signedIn();
    const response = await handleAuth(ownRequest("/api/auth/session", sidCookie), env);
    const body = await response.json();
    expect(body).toEqual({ authenticated: true, available: true, sessionVersion: expect.stringMatching(/^[\w-]{16,128}$/),
      channel: { channelId: CHANNEL_ID, channelName: "로그인 채널", channelImageUrl: "https://example.com/avatar.png", verifiedMark: true, followerCount: 123 } });
    expect(JSON.stringify(body)).not.toContain(sidCookie.split(".")[1]);
    for (const secret of ["test-access", "test-refresh"]) {
      expect(JSON.stringify(body)).not.toContain(secret);
      expect(sidCookie).not.toContain(secret);
    }
    expect(JSON.stringify([...stores.values()].map(entry => entry.storage.read()))).not.toContain("test-access");
    expect(JSON.stringify([...stores.values()].map(entry => entry.storage.read()))).not.toContain("test-refresh");
  });

  it("rejects forged, cross-origin, duplicate and legacy cookies without DO access", async () => {
    const sidCookie = await signedIn(); lookup.mockClear();
    const altered = sidCookie.slice(0, -8) + "AAAAAAAA";
    for (const cookie of [altered, `${sidCookie}; ${sidCookie}`]) {
      expect((await (await handleAuth(ownRequest("/api/auth/session", cookie), env)).json()).authenticated).toBe(false);
    }
    const copied = await handleAuth(new Request("https://preview.example.com/api/auth/session", { headers: { Cookie: sidCookie } }), env);
    expect((await copied.json()).authenticated).toBe(false);
    const legacy = await handleAuth(ownRequest("/api/auth/session", "fair_chzzk_session=v1.previous.encrypted; fair_chzzk_oauth_state=v1.old.state"), env);
    expect((await legacy.json()).authenticated).toBe(false);
    expect(legacy.headers.get("Set-Cookie")).toContain("fair_chzzk_session=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
    expect(legacy.headers.get("Set-Cookie")).toContain("fair_chzzk_oauth_state=; Path=/api/auth;");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("revokes copied SID locally even when provider revocation fails", async () => {
    const sidCookie = await signedIn();
    const denied = await handleAuth(request("/api/auth/logout", { method: "POST", headers: { Cookie: sidCookie, Origin: "https://evil.example" } }), env);
    expect(denied.status).toBe(403);
    upstream.mockRejectedValueOnce(new Error("simulated provider outage"));
    const loggedOut = await handleAuth(ownRequest("/api/auth/logout", sidCookie, { method: "POST" }), env);
    expect(loggedOut.status).toBe(200); expect(loggedOut.headers.get("Set-Cookie")).toContain("fair_chzzk_sid=; Path=/api;");
    const before = upstream.mock.calls.length;
    expect((await handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env)).status).toBe(401);
    expect((await (await handleAuth(ownRequest("/api/auth/session", sidCookie), env)).json()).authenticated).toBe(false);
    expect(upstream).toHaveBeenCalledTimes(before);
  });

  it("cancels a pending callback on logout and never reissues an authenticated cookie", async () => {
    const pending = await beginLogin();
    let exchange!: (response: Response) => void;
    upstream.mockImplementationOnce(() => new Promise<Response>(resolve => { exchange = resolve; }));
    const callback = handleAuth(ownRequest(`/api/auth/callback?code=pending&state=${pending.state}`, pending.sidCookie), env);
    await vi.waitFor(() => expect(exchange).toBeTypeOf("function"));
    const logout = await handleAuth(ownRequest("/api/auth/logout", pending.sidCookie, { method: "POST" }), env);
    expect(logout.status).toBe(200);
    upstream.mockResolvedValueOnce(envelope({ channelId: CHANNEL_ID, channelName: "테스트 채널" }));
    upstream.mockResolvedValueOnce(envelope({ data: [] }));
    upstream.mockResolvedValueOnce(envelope(null));
    exchange(envelope({ accessToken: "late-access", refreshToken: "late-refresh", expiresIn: 86400 }));
    const result = await callback;
    expect(result.headers.get("Location")).toContain("login_cancelled");
    expect(result.headers.get("Set-Cookie")).toBeNull();
    expect((await (await handleAuth(ownRequest("/api/auth/session", pending.sidCookie), env)).json()).authenticated).toBe(false);
  });

  it("revokes the old SID before starting a replacement login", async () => {
    const previous = await signedIn(); upstream.mockResolvedValueOnce(envelope(null));
    const replacement = await beginLogin(previous);
    expect(replacement.sidCookie).not.toBe(previous);
    expect((await (await handleAuth(ownRequest("/api/auth/session", previous), env)).json()).authenticated).toBe(false);
    expect((await (await handleAuth(ownRequest("/api/auth/session", replacement.sidCookie), env)).json()).authenticated).toBe(false);
  });

  it("fails closed on store outages and does not report a completed logout", async () => {
    const sidCookie = await signedIn();
    vi.spyOn([...stores.values()][0].core, "getSession").mockRejectedValue(new Error("store offline"));
    expect((await handleAuth(ownRequest("/api/auth/session", sidCookie), env)).status).toBe(503);
    expect((await handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env)).status).toBe(503);
    vi.restoreAllMocks();
    vi.spyOn([...stores.values()][0].core, "revoke").mockRejectedValue(new Error("store offline"));
    const response = await handleAuth(ownRequest("/api/auth/logout", sidCookie, { method: "POST" }), env);
    expect(response.status).toBe(503); expect(response.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("official chat with server sessions", () => {
  it("requires a signed-in session and same-origin request metadata", async () => {
    expect((await handleOfficialApi(ownRequest("/api/chzzk/session"), env)).status).toBe(401);
    expect((await handleOfficialApi(request("/api/chzzk/session"), env)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns only the authenticated channel and validates socket hosts", async () => {
    const sidCookie = await signedIn();
    upstream.mockResolvedValueOnce(envelope({ url: "https://ssio08.nchat.naver.com:443?auth=short-lived-socket-token" }));
    const response = await handleOfficialApi(ownRequest(`/api/chzzk/session?channelId=${OTHER_ID}`, sidCookie), env);
    expect(await response.json()).toEqual({ url: "https://ssio08.nchat.naver.com/?auth=short-lived-socket-token", channelId: CHANNEL_ID });
    expect(new Headers(upstream.mock.calls.at(-1)![1]?.headers).get("Authorization")).toBe("Bearer test-access");
    upstream.mockResolvedValueOnce(envelope({ url: "https://evil.example?auth=token" }));
    expect((await handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env)).status).toBe(502);
  });

  it("subscribes chat and donation without accepting caller identities or tokens", async () => {
    const sidCookie = await signedIn();
    for (const type of ["chat", "donation"]) {
      upstream.mockResolvedValueOnce(envelope(null));
      const response = await handleOfficialApi(ownRequest("/api/chzzk/subscribe", sidCookie, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, sessionKey: "key with ? special", channelId: OTHER_ID, accessToken: "attacker" }) }), env);
      expect(await response.json()).toEqual({ ok: true, channelId: CHANNEL_ID });
      expect(String(upstream.mock.calls.at(-1)![0])).toBe(`https://openapi.chzzk.naver.com/open/v1/sessions/events/subscribe/${type}?sessionKey=key%20with%20%3F%20special`);
      expect(new Headers(upstream.mock.calls.at(-1)![1]?.headers).get("Authorization")).toBe("Bearer test-access");
    }
    const before = upstream.mock.calls.length;
    for (const body of [{ type: "../bad", sessionKey: "key" }, { sessionKey: "key\n" }, { sessionKey: "x".repeat(3000) }]) {
      expect((await handleOfficialApi(ownRequest("/api/chzzk/subscribe", sidCookie, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), env)).status).toBe(400);
    }
    expect(upstream).toHaveBeenCalledTimes(before);
  });

  it("coordinates concurrent one-use token refresh on the server without changing the SID", async () => {
    const sidCookie = await signedIn(1);
    upstream.mockImplementation(async input => String(input).endsWith("/auth/v1/token")
      ? envelope({ accessToken: "rotated-access", refreshToken: "rotated-refresh", expiresIn: 86400 })
      : envelope({ url: "https://ssio08.nchat.naver.com?auth=socket-token" }));
    const results = await Promise.all([handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env), handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env)]);
    expect(results.map(response => response.status)).toEqual([200, 200]);
    const refreshCalls = upstream.mock.calls.filter(call => String(call[0]).endsWith("/auth/v1/token") && JSON.parse(String(call[1]?.body)).grantType === "refresh_token");
    expect(refreshCalls).toHaveLength(1);
    for (const response of results) expect(response.headers.get("Set-Cookie")).toBeNull();
    expect((await (await handleAuth(ownRequest("/api/auth/session", sidCookie), env)).json()).authenticated).toBe(true);
  });

  it("retries an expired access token once and preserves server rotation after scope failure", async () => {
    const sidCookie = await signedIn();
    upstream.mockResolvedValueOnce(envelope(null, 401));
    upstream.mockResolvedValueOnce(envelope({ accessToken: "rotated", refreshToken: "rotated-refresh", expiresIn: 86400 }));
    upstream.mockResolvedValueOnce(envelope(null, 403));
    const response = await handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env);
    expect(response.status).toBe(403); expect((await response.json()).code).toBe("scope_required"); expect(response.headers.get("Set-Cookie")).toBeNull();
    upstream.mockResolvedValueOnce(envelope({ url: "https://ssio08.nchat.naver.com?auth=socket-token" }));
    expect((await handleOfficialApi(ownRequest("/api/chzzk/session", sidCookie), env)).status).toBe(200);
    expect(new Headers(upstream.mock.calls.at(-1)![1]?.headers).get("Authorization")).toBe("Bearer rotated");
  });

  it("loads complete subscriber pages and rejects repeated or unauthorized lists", async () => {
    const sidCookie = await signedIn();
    const first = Array.from({ length: 50 }, (_, index) => ({ channelId: index.toString(16).padStart(32, "0") }));
    upstream.mockResolvedValueOnce(envelope({ data: first })); upstream.mockResolvedValueOnce(envelope({ data: [{ channelId: OTHER_ID }] }));
    const body = await (await handleOfficialApi(ownRequest("/api/chzzk/subscribers", sidCookie), env)).json();
    expect(body).toEqual({ channelId: CHANNEL_ID, subscriberChannelIds: [...first.map(entry => entry.channelId), OTHER_ID], nextPage: null });
    upstream.mockResolvedValueOnce(envelope({ data: first })); upstream.mockResolvedValueOnce(envelope({ data: first }));
    expect((await handleOfficialApi(ownRequest("/api/chzzk/subscribers", sidCookie), env)).status).toBe(502);
    upstream.mockResolvedValueOnce(envelope(null, 403));
    expect((await handleOfficialApi(ownRequest("/api/chzzk/subscribers", sidCookie), env)).status).toBe(403);
  });

  it("continues large subscriber lists across bounded requests without truncation", async () => {
    const sidCookie = await signedIn();
    for (let page = 0; page < 20; page++) upstream.mockResolvedValueOnce(envelope({ data: Array.from({ length: 50 }, (_, index) => ({ channelId: (page * 50 + index).toString(16).padStart(32, "0") })) }));
    const first = await (await handleOfficialApi(ownRequest("/api/chzzk/subscribers?page=0", sidCookie), env)).json();
    expect(first.subscriberChannelIds).toHaveLength(1000); expect(first.nextPage).toBe(20);
    upstream.mockResolvedValueOnce(envelope({ data: [{ channelId: OTHER_ID }] }));
    expect(await (await handleOfficialApi(ownRequest("/api/chzzk/subscribers?page=20", sidCookie), env)).json()).toEqual({ channelId: CHANNEL_ID, subscriberChannelIds: [OTHER_ID], nextPage: null });
    const before = upstream.mock.calls.length;
    for (const page of ["-1", "1.5", "Infinity", "1000001", "1e3"]) expect((await handleOfficialApi(ownRequest(`/api/chzzk/subscribers?page=${page}`, sidCookie), env)).status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(before);
  });
});
