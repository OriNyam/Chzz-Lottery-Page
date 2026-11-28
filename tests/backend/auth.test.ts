import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAuth, handleOfficialApi, type AuthEnv } from "../../functions/_shared/auth";

const ORIGIN = "https://vote.example.com";
const CHANNEL_ID = "a".repeat(32);
const OTHER_ID = "b".repeat(32);
const env: AuthEnv = {
  CHZZK_CLIENT_ID: "test-client",
  CHZZK_CLIENT_SECRET: "test-client-secret",
  CHZZK_SESSION_SECRET: "test-cookie-encryption-secret-at-least-32-characters",
};

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`${ORIGIN}${path}`, init);
}

function ownRequest(path: string, sessionCookie: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("Origin", ORIGIN);
  headers.set("Cookie", sessionCookie);
  return request(path, { ...init, headers });
}

function envelope(content: unknown, status = 200): Response {
  return Response.json({ code: status, content }, { status });
}

function cookiePair(response: Response, name: string): string {
  const values = response.headers.get("Set-Cookie") ?? "";
  const found = values.match(new RegExp(`(?:^|,\\s*)(${name}=[^;]*)`));
  if (!found) throw new Error(`Missing test cookie: ${name}`);
  return found[1];
}

const upstream = vi.fn<typeof fetch>();

async function beginLogin(): Promise<{ state: string; stateCookie: string }> {
  const response = await handleAuth(request("/api/auth/login"), env);
  const authorize = new URL(response.headers.get("Location")!);
  return {
    state: authorize.searchParams.get("state")!,
    stateCookie: cookiePair(response, "fair_chzzk_oauth_state"),
  };
}

async function signedIn(expiresIn = 86400): Promise<string> {
  const { state, stateCookie } = await beginLogin();
  upstream.mockResolvedValueOnce(envelope({ accessToken: "test-access", refreshToken: "test-refresh", expiresIn }));
  upstream.mockResolvedValueOnce(envelope({ channelId: CHANNEL_ID, channelName: "로그인 채널" }));
  upstream.mockResolvedValueOnce(envelope({ data: [{ channelId: CHANNEL_ID, channelName: "다른 이름", channelImageUrl: "https://example.com/avatar.png", followerCount: 123, verifiedMark: true }] }));
  const response = await handleAuth(request(`/api/auth/callback?code=test-code&state=${state}`, { headers: { Cookie: stateCookie } }), env);
  expect(response.headers.get("Location")).toBe(`${ORIGIN}/?auth_success=1`);
  return cookiePair(response, "fair_chzzk_session");
}

beforeEach(() => {
  vi.useRealTimers();
  upstream.mockReset();
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("OAuth authentication", () => {
  it("keeps auth optional when configuration is absent", async () => {
    const response = await handleAuth(request("/api/auth/session"), {});
    expect(await response.json()).toEqual({ authenticated: false, available: false });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("sends the registered callback and protects state in a secure browser cookie", async () => {
    const response = await handleAuth(request("/api/auth/login"), env);
    const authorize = new URL(response.headers.get("Location")!);
    expect(authorize.origin).toBe("https://chzzk.naver.com");
    expect(authorize.searchParams.get("redirectUri")).toBe(`${ORIGIN}/api/auth/callback`);
    const value = response.headers.get("Set-Cookie")!;
    expect(value).toContain("HttpOnly");
    expect(value).toContain("SameSite=Lax");
    expect(value).toContain("Secure");
    expect(value).toContain("Path=/api/auth");
    expect(value).not.toContain(authorize.searchParams.get("state"));
  });

  it("rejects third-party login starts and misconfigured callbacks", async () => {
    expect((await handleAuth(request("/api/auth/login", { headers: { Origin: "https://evil.example" } }), env)).status).toBe(403);
    const response = await handleAuth(request("/api/auth/login"), { ...env, CHZZK_REDIRECT_URI: "https://evil.example/callback" });
    expect(response.headers.get("Location")).toContain("auth_not_configured");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects missing, mismatched, tampered, expired, and replayed browser state before token exchange", async () => {
    const { state, stateCookie } = await beginLogin();
    for (const headers of [{}, { Cookie: `${stateCookie}tampered` }, { Cookie: stateCookie }]) {
      const response = await handleAuth(request(`/api/auth/callback?code=test&state=${headers.Cookie === stateCookie ? "wrong-state" : state}`, { headers }), env);
      expect(response.headers.get("Location")).toContain("invalid_state");
      expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    }
    vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + 601_000);
    const expired = await handleAuth(request(`/api/auth/callback?code=test&state=${state}`, { headers: { Cookie: stateCookie } }), env);
    expect(expired.headers.get("Location")).toContain("invalid_state");
    vi.restoreAllMocks();
    const replay = await handleAuth(request(`/api/auth/callback?code=test&state=${state}`), env);
    expect(replay.headers.get("Location")).toContain("invalid_state");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("takes identity exclusively from the authenticated user endpoint and exposes no tokens", async () => {
    const sessionCookie = await signedIn();
    expect(sessionCookie).not.toContain("test-access");
    expect(sessionCookie).not.toContain("test-refresh");
    const response = await handleAuth(ownRequest("/api/auth/session", sessionCookie), env);
    expect(await response.json()).toEqual({
      authenticated: true, available: true,
      channel: { channelId: CHANNEL_ID, channelName: "로그인 채널", channelImageUrl: "https://example.com/avatar.png", verifiedMark: true, followerCount: 123 },
    });
  });

  it("rejects an altered session and cookies copied to another origin", async () => {
    const sessionCookie = await signedIn();
    const altered = sessionCookie.slice(0, -8) + "AAAAAAAA";
    const response = await handleAuth(ownRequest("/api/auth/session", altered), env);
    expect((await response.json()).authenticated).toBe(false);
    const copied = await handleAuth(new Request("https://preview.example.com/api/auth/session", { headers: { Cookie: sessionCookie } }), env);
    expect((await copied.json()).authenticated).toBe(false);
  });

  it("clears local authentication and revokes the grant only for same-origin logout", async () => {
    const sessionCookie = await signedIn();
    const before = upstream.mock.calls.length;
    const denied = await handleAuth(request("/api/auth/logout", { method: "POST", headers: { Cookie: sessionCookie, Origin: "https://evil.example" } }), env);
    expect(denied.status).toBe(403);
    expect(upstream.mock.calls.length).toBe(before);
    upstream.mockResolvedValueOnce(envelope(null));
    const response = await handleAuth(ownRequest("/api/auth/logout", sessionCookie, { method: "POST" }), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toContain("fair_chzzk_session=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
    expect(String(upstream.mock.calls.at(-1)![0])).toBe("https://openapi.chzzk.naver.com/auth/v1/token/revoke");
  });
});

describe("official chat API", () => {
  it("requires a signed-in session and same-origin request metadata", async () => {
    expect((await handleOfficialApi(ownRequest("/api/chzzk/session", ""), env)).status).toBe(401);
    expect((await handleOfficialApi(request("/api/chzzk/session"), env)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns only the authenticated channel even if callers supply another channel", async () => {
    const sessionCookie = await signedIn();
    upstream.mockResolvedValueOnce(envelope({ url: "https://ssio08.nchat.naver.com:443?auth=short-lived-socket-token" }));
    const response = await handleOfficialApi(ownRequest(`/api/chzzk/session?channelId=${OTHER_ID}`, sessionCookie), env);
    expect(await response.json()).toEqual({ url: "https://ssio08.nchat.naver.com/?auth=short-lived-socket-token", channelId: CHANNEL_ID });
    const [url, init] = upstream.mock.calls.at(-1)!;
    expect(String(url)).toBe("https://openapi.chzzk.naver.com/open/v1/sessions/auth");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-access");
  });

  it("rejects an unexpected socket host before returning it to the browser", async () => {
    const sessionCookie = await signedIn();
    upstream.mockResolvedValueOnce(envelope({ url: "https://evil.example?auth=token" }));
    const response = await handleOfficialApi(ownRequest("/api/chzzk/session", sessionCookie), env);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("evil.example");
  });

  it("subscribes chat and donation with a query parameter and never accepts a caller token", async () => {
    const sessionCookie = await signedIn();
    for (const type of ["chat", "donation"]) {
      upstream.mockResolvedValueOnce(envelope(null));
      const response = await handleOfficialApi(ownRequest("/api/chzzk/subscribe", sessionCookie, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, sessionKey: "key with ? special", channelId: OTHER_ID, accessToken: "attacker" }),
      }), env);
      expect(await response.json()).toEqual({ ok: true, channelId: CHANNEL_ID });
      const [url, init] = upstream.mock.calls.at(-1)!;
      expect(String(url)).toBe(`https://openapi.chzzk.naver.com/open/v1/sessions/events/subscribe/${type}?sessionKey=key%20with%20%3F%20special`);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-access");
    }
  });

  it("rejects invalid event types, control characters, and oversized request bodies", async () => {
    const sessionCookie = await signedIn();
    const before = upstream.mock.calls.length;
    for (const body of [{ type: "../bad", sessionKey: "key" }, { sessionKey: "key\n" }, { sessionKey: "x".repeat(3000) }]) {
      const response = await handleOfficialApi(ownRequest("/api/chzzk/subscribe", sessionCookie, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }), env);
      expect(response.status).toBe(400);
    }
    expect(upstream.mock.calls.length).toBe(before);
  });

  it("refreshes an expiring token and stores the rotated refresh token in a new encrypted cookie", async () => {
    const sessionCookie = await signedIn(1);
    upstream.mockResolvedValueOnce(envelope({ accessToken: "new-access", refreshToken: "new-refresh", expiresIn: "86400" }));
    upstream.mockResolvedValueOnce(envelope({ url: "https://ssio08.nchat.naver.com?auth=socket-token" }));
    const response = await handleOfficialApi(ownRequest("/api/chzzk/session", sessionCookie), env);
    expect(response.status).toBe(200);
    const refreshCall = upstream.mock.calls.at(-2)!;
    expect(JSON.parse(String(refreshCall[1]?.body))).toMatchObject({ grantType: "refresh_token", refreshToken: "test-refresh" });
    expect(new Headers(upstream.mock.calls.at(-1)![1]?.headers).get("Authorization")).toBe("Bearer new-access");
    const rotated = cookiePair(response, "fair_chzzk_session");
    expect(rotated).not.toBe(sessionCookie);
    expect(rotated).not.toContain("new-refresh");
  });

  it("retries revoked/expired access tokens once and preserves rotation even on later scope failure", async () => {
    const sessionCookie = await signedIn();
    upstream.mockResolvedValueOnce(envelope(null, 401));
    upstream.mockResolvedValueOnce(envelope({ accessToken: "rotated", refreshToken: "rotated-refresh", expiresIn: 86400 }));
    upstream.mockResolvedValueOnce(envelope(null, 403));
    const response = await handleOfficialApi(ownRequest("/api/chzzk/session", sessionCookie), env);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("scope_required");
    expect(cookiePair(response, "fair_chzzk_session")).not.toBe(sessionCookie);
  });

  it("loads all subscriber pages and rejects partial or repeated pages", async () => {
    const sessionCookie = await signedIn();
    const first = Array.from({ length: 50 }, (_, index) => ({ channelId: index.toString(16).padStart(32, "0") }));
    upstream.mockResolvedValueOnce(envelope({ data: first }));
    upstream.mockResolvedValueOnce(envelope({ data: [{ channelId: OTHER_ID }] }));
    const response = await handleOfficialApi(ownRequest("/api/chzzk/subscribers", sessionCookie), env);
    const body = await response.json();
    expect(body.channelId).toBe(CHANNEL_ID);
    expect(body.subscriberChannelIds).toHaveLength(51);
    expect(body.subscriberChannelIds).toContain(OTHER_ID);
    expect(body.nextPage).toBeNull();
    upstream.mockResolvedValueOnce(envelope({ data: first }));
    upstream.mockResolvedValueOnce(envelope({ data: first }));
    const repeated = await handleOfficialApi(ownRequest("/api/chzzk/subscribers", sessionCookie), env);
    expect(repeated.status).toBe(502);
    expect((await repeated.json()).subscriberChannelIds).toBeUndefined();
  });

  it("continues large subscriber lists across bounded requests without truncation", async () => {
    const sessionCookie = await signedIn();
    for (let page = 0; page < 20; page++) {
      upstream.mockResolvedValueOnce(envelope({ data: Array.from({ length: 50 }, (_, index) => ({
        channelId: (page * 50 + index).toString(16).padStart(32, "0"),
      })) }));
    }
    const first = await handleOfficialApi(ownRequest("/api/chzzk/subscribers?page=0", sessionCookie), env);
    const firstBody = await first.json();
    expect(firstBody.subscriberChannelIds).toHaveLength(1000);
    expect(firstBody.nextPage).toBe(20);
    upstream.mockResolvedValueOnce(envelope({ data: [{ channelId: OTHER_ID }] }));
    const last = await handleOfficialApi(ownRequest("/api/chzzk/subscribers?page=20", sessionCookie), env);
    expect(await last.json()).toEqual({ channelId: CHANNEL_ID, subscriberChannelIds: [OTHER_ID], nextPage: null });
    expect(String(upstream.mock.calls.at(-1)![0])).toContain("page=20");
    const before = upstream.mock.calls.length;
    for (const page of ["-1", "1.5", "Infinity", "1000001", "1e3"]) {
      expect((await handleOfficialApi(ownRequest(`/api/chzzk/subscribers?page=${page}`, sessionCookie), env)).status).toBe(400);
    }
    expect(upstream.mock.calls.length).toBe(before);
  });

  it("does not mistake a missing subscriber permission for an empty list", async () => {
    const sessionCookie = await signedIn();
    upstream.mockResolvedValueOnce(envelope(null, 403));
    const response = await handleOfficialApi(ownRequest("/api/chzzk/subscribers", sessionCookie), env);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "scope_required" });
  });
});
