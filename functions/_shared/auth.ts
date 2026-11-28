import type { Channel } from "../../src/types";

export interface AuthEnv {
  CHZZK_CLIENT_ID?: string;
  CHZZK_CLIENT_SECRET?: string;
  CHZZK_REDIRECT_URI?: string;
  CHZZK_SESSION_SECRET?: string;
}

interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number | string;
}

interface Session {
  version: 1;
  channel: Channel;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  expiresAt: number;
}

interface OAuthState {
  state: string;
  expiresAt: number;
}

const API = "https://openapi.chzzk.naver.com";
const SESSION_COOKIE = "fair_chzzk_session";
const STATE_COOKIE = "fair_chzzk_oauth_state";
const SESSION_TTL = 30 * 24 * 60 * 60;
const STATE_TTL = 600;
const encoder = new TextEncoder();

class ApiError extends Error {
  constructor(readonly status: number) {
    super("chzzk_api_error");
  }
}

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function authConfigured(env: AuthEnv): boolean {
  return Boolean(
    env.CHZZK_CLIENT_ID?.trim() && env.CHZZK_CLIENT_SECRET?.trim() &&
    env.CHZZK_SESSION_SECRET && env.CHZZK_SESSION_SECRET.length >= 32,
  );
}

function json(data: unknown, status = 200, headers = new Headers()): Response {
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return Response.json(data, { status, headers });
}

function errorResponse(error: unknown, headers = new Headers()): Response {
  if (error instanceof RequestError) {
    return json({ error: error.message, code: error.code }, error.status, headers);
  }
  if (error instanceof ApiError && error.status === 401) {
    return json({ error: "치지직에 다시 로그인해 주세요.", code: "auth_expired" }, 401, headers);
  }
  if (error instanceof ApiError && error.status === 403) {
    return json({ error: "치지직 앱의 API 권한을 확인한 뒤 다시 로그인해 주세요.", code: "scope_required" }, 403, headers);
  }
  return json({ error: "치지직 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.", code: "upstream_error" }, 502, headers);
}

function cookie(request: Request, name: string, value: string, maxAge: number): string {
  const url = new URL(request.url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // Plain HTTP cookies are permitted only for the local Pages development server.
  const secure = url.protocol === "https:" || !local ? "; Secure" : "";
  const path = name === STATE_COOKIE ? "/api/auth" : "/api";
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readCookie(request: Request, name: string): string {
  const prefix = `${name}=`;
  const entries = (request.headers.get("Cookie") ?? "").split(";").map((entry) => entry.trim());
  // Ambiguous duplicate cookies must never select a different identity by path order.
  const matching = entries.filter((entry) => entry.startsWith(prefix));
  return matching.length === 1 ? matching[0].slice(prefix.length) : "";
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64(value: string): Uint8Array {
  if (!/^[\w-]+$/.test(value)) throw new Error("invalid_cookie");
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function encryptionKey(env: AuthEnv): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(env.CHZZK_SESSION_SECRET!));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(request: Request, env: AuthEnv, purpose: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(`${new URL(request.url).origin}:${purpose}:v1`);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    await encryptionKey(env), encoder.encode(JSON.stringify(value)),
  );
  const result = `v1.${base64Url(iv)}.${base64Url(new Uint8Array(encrypted))}`;
  if (result.length > 3800) throw new Error("cookie_too_large");
  return result;
}

async function unseal<T>(request: Request, env: AuthEnv, purpose: string, value: string): Promise<T | null> {
  if (!value || value.length > 3800) return null;
  try {
    const [version, rawIv, encrypted, extra] = value.split(".");
    if (version !== "v1" || !rawIv || !encrypted || extra) return null;
    const iv = decodeBase64(rawIv);
    if (iv.byteLength !== 12) return null;
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(`${new URL(request.url).origin}:${purpose}:v1`) },
      await encryptionKey(env), decodeBase64(encrypted),
    );
    return JSON.parse(new TextDecoder().decode(decrypted)) as T;
  } catch {
    return null;
  }
}

function sameOrigin(request: Request): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "cross-site" || site === "same-site") return false;
  const expected = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin) return origin === expected;
  const referer = request.headers.get("Referer");
  if (referer) {
    try { return new URL(referer).origin === expected; } catch { return false; }
  }
  return site === "same-origin";
}

function redirect(request: Request, path: string, cookies: string[] = []): Response {
  const headers = new Headers({
    Location: new URL(path, request.url).href,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

async function limitedText(body: Request | Response, limit: number): Promise<string> {
  const declaredLength = Number(body.headers.get("Content-Length"));
  if (declaredLength > limit) throw new Error("body_too_large");
  if (!body.body) return "";
  const reader = body.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error("body_too_large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...init, signal: AbortSignal.timeout(12_000), redirect: "manual",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApiError(response.status);
  }
  const text = await limitedText(response, 256_000);
  if (!text) return null as T;
  const envelope = JSON.parse(text) as { code?: number; content?: T };
  if (envelope.code !== undefined && envelope.code !== 200) throw new ApiError(envelope.code);
  return envelope.content as T;
}

function tokenBody(env: AuthEnv, values: Record<string, string>): RequestInit {
  return {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...values, clientId: env.CHZZK_CLIENT_ID, clientSecret: env.CHZZK_CLIENT_SECRET }),
  };
}

function applyTokens(session: Session, token: TokenResponse): void {
  const duration = Number(token?.expiresIn);
  if (typeof token?.accessToken !== "string" || !token.accessToken || token.accessToken.length > 2048 ||
    typeof token.refreshToken !== "string" || !token.refreshToken || token.refreshToken.length > 2048 ||
    !Number.isFinite(duration) || duration <= 0 || duration > 7 * 24 * 60 * 60) {
    throw new Error("invalid_token_response");
  }
  session.accessToken = token.accessToken;
  session.refreshToken = token.refreshToken;
  session.accessExpiresAt = Date.now() + duration * 1000;
}

async function readSession(request: Request, env: AuthEnv): Promise<Session | null> {
  if (!authConfigured(env)) return null;
  const session = await unseal<Session>(request, env, "session", readCookie(request, SESSION_COOKIE));
  if (!session || session.version !== 1 || !session.channel ||
    !/^[a-fA-F0-9]{32}$/.test(session.channel.channelId) ||
    typeof session.channel.channelName !== "string" ||
    !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now() ||
    !Number.isFinite(session.accessExpiresAt) ||
    typeof session.accessToken !== "string" || !session.accessToken ||
    typeof session.refreshToken !== "string" || !session.refreshToken) return null;
  return session;
}

async function writeSession(request: Request, env: AuthEnv, session: Session, headers: Headers): Promise<void> {
  headers.append("Set-Cookie", cookie(request, SESSION_COOKIE, await seal(request, env, "session", session),
    Math.max(1, Math.floor((session.expiresAt - Date.now()) / 1000))));
}

async function refreshSession(request: Request, env: AuthEnv, session: Session, headers: Headers): Promise<void> {
  const token = await api<TokenResponse>("/auth/v1/token", tokenBody(env, {
    grantType: "refresh_token", refreshToken: session.refreshToken,
  }));
  applyTokens(session, token);
  // This header is preserved even if a later API request fails after rotation.
  await writeSession(request, env, session, headers);
}

async function authenticatedApi<T>(
  request: Request, env: AuthEnv, session: Session, headers: Headers, path: string, method = "GET",
): Promise<T> {
  let refreshed = false;
  if (session.accessExpiresAt <= Date.now() + 60_000) {
    await refreshSession(request, env, session, headers);
    refreshed = true;
  }
  const send = () => api<T>(path, { method, headers: { Authorization: `Bearer ${session.accessToken}` } });
  try { return await send(); } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401 || refreshed) throw error;
    await refreshSession(request, env, session, headers);
    return send();
  }
}

function callbackUri(request: Request, env: AuthEnv): string {
  const expected = new URL("/api/auth/callback", request.url);
  const configured = new URL(env.CHZZK_REDIRECT_URI || expected.href);
  if (configured.href !== expected.href) throw new Error("invalid_callback_configuration");
  return configured.href;
}

async function login(request: Request, env: AuthEnv): Promise<Response> {
  if (!authConfigured(env)) return redirect(request, "/?auth_error=auth_not_configured");
  const direct = !request.headers.has("Origin") && !request.headers.has("Referer") &&
    (!request.headers.has("Sec-Fetch-Site") || request.headers.get("Sec-Fetch-Site") === "none");
  if (!direct && !sameOrigin(request)) {
    return json({ error: "다른 사이트의 요청은 허용하지 않습니다.", code: "cross_origin" }, 403);
  }
  try {
    const state: OAuthState = {
      state: base64Url(crypto.getRandomValues(new Uint8Array(32))),
      expiresAt: Date.now() + STATE_TTL * 1000,
    };
    const authorize = new URL("https://chzzk.naver.com/account-interlock");
    authorize.searchParams.set("clientId", env.CHZZK_CLIENT_ID!);
    authorize.searchParams.set("redirectUri", callbackUri(request, env));
    authorize.searchParams.set("state", state.state);
    return redirect(request, authorize.href, [cookie(request, STATE_COOKIE, await seal(request, env, "oauth-state", state), STATE_TTL)]);
  } catch {
    return redirect(request, "/?auth_error=auth_not_configured");
  }
}

async function callback(request: Request, env: AuthEnv): Promise<Response> {
  const clearState = cookie(request, STATE_COOKIE, "", 0);
  const fail = (code: string) => redirect(request, `/?auth_error=${code}`, [clearState]);
  if (!authConfigured(env)) return fail("auth_not_configured");
  const url = new URL(request.url);
  const state = await unseal<OAuthState>(request, env, "oauth-state", readCookie(request, STATE_COOKIE));
  if (!state || !/^[\w-]{43}$/.test(state.state) || state.state !== url.searchParams.get("state") ||
    !Number.isFinite(state.expiresAt) || state.expiresAt <= Date.now()) return fail("invalid_state");
  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || !code || code.length > 4096) return fail("auth_failed");
  try {
    callbackUri(request, env);
    const token = await api<TokenResponse>("/auth/v1/token", tokenBody(env, {
      grantType: "authorization_code", code, state: state.state,
    }));
    const session: Session = {
      version: 1, channel: { channelId: "", channelName: "", channelImageUrl: "", verifiedMark: false, followerCount: 0 },
      accessToken: "", refreshToken: "", accessExpiresAt: 0, expiresAt: Date.now() + SESSION_TTL * 1000,
    };
    applyTokens(session, token);
    const me = await api<{ channelId: string; channelName: string }>("/open/v1/users/me", {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    });
    if (!me || !/^[a-fA-F0-9]{32}$/.test(me.channelId) || typeof me.channelName !== "string") throw new Error("invalid_user");
    session.channel.channelId = me.channelId;
    session.channel.channelName = me.channelName.slice(0, 80) || "치지직 사용자";
    // Optional public metadata must never replace the identity from /users/me.
    try {
      const channels = await api<{ data: Channel[] }>(`/open/v1/channels?channelIds=${encodeURIComponent(me.channelId)}`, {
        headers: { "Client-Id": env.CHZZK_CLIENT_ID!, "Client-Secret": env.CHZZK_CLIENT_SECRET! },
      });
      const channel = channels?.data?.find((entry) => entry.channelId === me.channelId);
      if (channel) {
        const image = typeof channel.channelImageUrl === "string" ? channel.channelImageUrl : "";
        session.channel.channelImageUrl = image.startsWith("https://") && image.length <= 512 ? image : "";
        session.channel.verifiedMark = channel.verifiedMark === true;
        session.channel.followerCount = Number.isSafeInteger(channel.followerCount) && channel.followerCount >= 0 ? channel.followerCount : 0;
      }
    } catch { /* A temporary metadata failure does not invalidate OAuth identity. */ }
    return redirect(request, "/?auth_success=1", [clearState, cookie(request, SESSION_COOKIE, await seal(request, env, "session", session), SESSION_TTL)]);
  } catch {
    return fail("auth_failed");
  }
}

async function logout(request: Request, env: AuthEnv): Promise<Response> {
  if (!sameOrigin(request)) return json({ error: "다른 사이트의 요청은 허용하지 않습니다.", code: "cross_origin" }, 403);
  const session = await readSession(request, env);
  if (session) {
    try {
      await api("/auth/v1/token/revoke", tokenBody(env, { token: session.refreshToken, tokenTypeHint: "refresh_token" }));
    } catch { /* Local sign-out must still clear authentication during provider outages. */ }
  }
  const headers = new Headers();
  headers.append("Set-Cookie", cookie(request, SESSION_COOKIE, "", 0));
  headers.append("Set-Cookie", cookie(request, STATE_COOKIE, "", 0));
  return json({ ok: true }, 200, headers);
}

export async function handleAuth(request: Request, env: AuthEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/api/auth/logout") {
    if (request.method !== "POST") return json({ error: "POST 요청이 필요합니다." }, 405);
    return logout(request, env);
  }
  if (request.method !== "GET") return json({ error: "GET 요청이 필요합니다." }, 405);
  if (path === "/api/auth/login") return login(request, env);
  if (path === "/api/auth/callback") return callback(request, env);
  if (path === "/api/auth/session") {
    const session = await readSession(request, env);
    return json({ authenticated: Boolean(session), available: authConfigured(env), ...(session ? { channel: session.channel } : {}) });
  }
  return json({ error: "찾을 수 없습니다." }, 404);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new RequestError(400, "invalid_request", "요청 내용을 확인해 주세요.");
  }
  try {
    const parsed: unknown = JSON.parse(await limitedText(request, 2048));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_body");
    return parsed as Record<string, unknown>;
  } catch {
    throw new RequestError(400, "invalid_request", "요청 내용을 확인해 주세요.");
  }
}

export async function handleOfficialApi(request: Request, env: AuthEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (!["/api/chzzk/session", "/api/chzzk/subscribe", "/api/chzzk/subscribers"].includes(path)) return json({ error: "찾을 수 없습니다." }, 404);
  const expectedMethod = path.endsWith("/subscribe") ? "POST" : "GET";
  if (request.method !== expectedMethod) return json({ error: `${expectedMethod} 요청이 필요합니다.` }, 405);
  // Fetch metadata denies third-party navigation/requests before creating a session or rotating a token.
  if (!sameOrigin(request)) return json({ error: "다른 사이트의 요청은 허용하지 않습니다.", code: "cross_origin" }, 403);
  const headers = new Headers();
  const session = await readSession(request, env);
  if (!session) return json({ error: "치지직 로그인이 필요합니다.", code: "auth_required" }, 401);
  try {
    if (path.endsWith("/session")) {
      const content = await authenticatedApi<{ url: string }>(request, env, session, headers, "/open/v1/sessions/auth");
      const url = new URL(content.url);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".nchat.naver.com") || url.username || url.password || url.port || url.hash ||
        !url.searchParams.get("auth")) throw new Error("invalid_session_url");
      return json({ url: url.href, channelId: session.channel.channelId }, 200, headers);
    }
    if (path.endsWith("/subscribe")) {
      const body = await readJsonObject(request);
      const type = body.type ?? "chat";
      if (typeof body.sessionKey !== "string" || !body.sessionKey || body.sessionKey.length > 512 ||
        /[\u0000-\u001f\u007f]/.test(body.sessionKey) || !["chat", "donation"].includes(String(type))) {
        throw new RequestError(400, "invalid_request", "채팅 연결을 다시 시작해 주세요.");
      }
      // The provider's user session only permits this access token's channel. No caller channel is accepted.
      await authenticatedApi(request, env, session, headers,
        `/open/v1/sessions/events/subscribe/${type}?sessionKey=${encodeURIComponent(body.sessionKey)}`, "POST");
      return json({ ok: true, channelId: session.channel.channelId }, 200, headers);
    }
    const rawPage = new URL(request.url).searchParams.get("page") ?? "0";
    const startPage = Number(rawPage);
    if (!/^\d{1,7}$/.test(rawPage) || !Number.isSafeInteger(startPage) || startPage > 1_000_000) {
      throw new RequestError(400, "invalid_page", "구독자 목록의 페이지를 확인해 주세요.");
    }
    const subscriberIds = new Set<string>();
    // Aggregate a bounded number of provider pages per request, then let the browser continue.
    // The caller combines chunks only after nextPage becomes null; errors never masquerade as an empty list.
    const pagesPerRequest = 20;
    for (let page = startPage; page < startPage + pagesPerRequest; page++) {
      const content = await authenticatedApi<{ data: Array<{ channelId: string }> }>(request, env, session, headers,
        `/open/v1/channels/subscribers?size=50&page=${page}&sort=LONGER`);
      if (!Array.isArray(content?.data) || content.data.length > 50) throw new Error("invalid_subscriber_response");
      let additions = 0;
      for (const subscriber of content.data) {
        if (!subscriber || !/^[a-fA-F0-9]{32}$/.test(subscriber.channelId)) throw new Error("invalid_subscriber_id");
        if (!subscriberIds.has(subscriber.channelId)) { subscriberIds.add(subscriber.channelId); additions++; }
      }
      if (content.data.length < 50) return json({ channelId: session.channel.channelId, subscriberChannelIds: [...subscriberIds], nextPage: null }, 200, headers);
      if (!additions) throw new Error("repeated_subscriber_page");
    }
    if (startPage + pagesPerRequest > 1_000_000) throw new RequestError(503, "subscriber_list_too_large", "구독자 목록을 끝까지 조회하지 못했습니다.");
    return json({ channelId: session.channel.channelId, subscriberChannelIds: [...subscriberIds], nextPage: startPage + pagesPerRequest }, 200, headers);
  } catch (error) {
    return errorResponse(error, headers);
  }
}
