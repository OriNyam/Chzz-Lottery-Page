import type { Channel } from "../../src/types";
import type {
  AuthStoreCredentials,
  AuthStoreNamespace,
  AuthStoreSession,
  AuthStoreStub,
  StoredTokenPair,
} from "../../shared/auth-store";

export interface AuthEnv {
  CHZZK_CLIENT_ID?: string;
  CHZZK_CLIENT_SECRET?: string;
  CHZZK_REDIRECT_URI?: string;
  CHZZK_SESSION_SECRET?: string;
  AUTH_STORE?: AuthStoreNamespace;
}

interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number | string;
}

interface SessionHandle {
  store: AuthStoreStub;
  session: AuthStoreSession;
}

const API = "https://openapi.chzzk.naver.com";
const SESSION_COOKIE = "fair_chzzk_sid";
const LEGACY_SESSION_COOKIE = "fair_chzzk_session";
const LEGACY_STATE_COOKIE = "fair_chzzk_oauth_state";
const SESSION_TTL = 30 * 24 * 60 * 60;
const STATE_TTL = 600;
const encoder = new TextEncoder();

class ApiError extends Error {
  constructor(readonly status: number) { super("chzzk_api_error"); }
}

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function authConfigured(env: AuthEnv): boolean {
  return Boolean(env.CHZZK_CLIENT_ID?.trim() && env.CHZZK_CLIENT_SECRET?.trim() &&
    env.CHZZK_SESSION_SECRET && env.CHZZK_SESSION_SECRET.length >= 32 && env.AUTH_STORE);
}

function credentials(env: AuthEnv): AuthStoreCredentials {
  return {
    clientId: env.CHZZK_CLIENT_ID!,
    clientSecret: env.CHZZK_CLIENT_SECRET!,
    encryptionKey: env.CHZZK_SESSION_SECRET!,
  };
}

function json(data: unknown, status = 200, headers = new Headers()): Response {
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return Response.json(data, { status, headers });
}

function errorResponse(error: unknown): Response {
  if (error instanceof RequestError) return json({ error: error.message, code: error.code }, error.status);
  if (error instanceof ApiError && error.status === 401) {
    return json({ error: "치지직에 다시 로그인해 주세요.", code: "auth_expired" }, 401);
  }
  if (error instanceof ApiError && error.status === 403) {
    return json({ error: "치지직 앱의 API 권한을 확인한 뒤 다시 로그인해 주세요.", code: "scope_required" }, 403);
  }
  return json({ error: "치지직 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.", code: "upstream_error" }, 502);
}

function cookie(request: Request, name: string, value: string, maxAge: number): string {
  const url = new URL(request.url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const secure = url.protocol === "https:" || !local ? "; Secure" : "";
  const path = name === LEGACY_STATE_COOKIE ? "/api/auth" : "/api";
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readCookie(request: Request, name: string): string {
  const prefix = `${name}=`;
  const entries = (request.headers.get("Cookie") ?? "").split(";").map(entry => entry.trim());
  const matching = entries.filter(entry => entry.startsWith(prefix));
  return matching.length === 1 ? matching[0].slice(prefix.length) : "";
}

function clearLegacyCookies(request: Request, response: Response): Response {
  for (const name of [LEGACY_SESSION_COOKIE, LEGACY_STATE_COOKIE]) {
    if ((request.headers.get("Cookie") ?? "").split(";").some(entry => entry.trim().startsWith(`${name}=`))) {
      response.headers.append("Set-Cookie", cookie(request, name, "", 0));
    }
  }
  return response;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(): string { return base64Url(crypto.getRandomValues(new Uint8Array(32))); }

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function signingKey(env: AuthEnv): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(env.CHZZK_SESSION_SECRET!),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function signatureInput(request: Request, sid: string): Uint8Array {
  return encoder.encode(`${new URL(request.url).origin}:sid:s1:${sid}`);
}

async function signedSid(request: Request, env: AuthEnv, sid: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await signingKey(env), signatureInput(request, sid));
  return `s1.${sid}.${base64Url(new Uint8Array(signature))}`;
}

/** Verify before looking up a DO, so forged cookie IDs cannot allocate arbitrary objects. */
async function verifiedSid(request: Request, env: AuthEnv): Promise<string | null> {
  if (!env.CHZZK_SESSION_SECRET || env.CHZZK_SESSION_SECRET.length < 32) return null;
  const value = readCookie(request, SESSION_COOKIE);
  const [version, sid, signature, extra] = value.split(".");
  if (version !== "s1" || !/^[\w-]{43}$/.test(sid ?? "") || !/^[\w-]{43}$/.test(signature ?? "") || extra !== undefined) return null;
  try {
    return await crypto.subtle.verify("HMAC", await signingKey(env), decodeBase64(signature), signatureInput(request, sid)) ? sid : null;
  } catch { return null; }
}

async function sessionStore(env: AuthEnv, sid: string): Promise<AuthStoreStub> {
  if (!env.AUTH_STORE) throw new RequestError(503, "auth_store_unavailable", "로그인 저장소에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(sid)));
  const name = [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
  try { return env.AUTH_STORE.getByName(`session:${name}`); }
  catch { throw new RequestError(503, "auth_store_unavailable", "로그인 저장소에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요."); }
}

async function storeCall<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(503, "auth_store_unavailable", "로그인 저장소에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.");
  }
}

async function readSession(request: Request, env: AuthEnv): Promise<SessionHandle | null> {
  if (!authConfigured(env)) return null;
  const sid = await verifiedSid(request, env);
  if (!sid) return null;
  const store = await sessionStore(env, sid);
  const session = await storeCall(() => store.getSession());
  if (!session || session.origin !== new URL(request.url).origin || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now() ||
    !session.channel || !/^[a-fA-F0-9]{32}$/.test(session.channel.channelId) || !/^[\w-]{16,128}$/.test(session.sessionVersion)) return null;
  return { store, session };
}

function sameOrigin(request: Request): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "cross-site" || site === "same-site") return false;
  const expected = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin) return origin === expected;
  const referer = request.headers.get("Referer");
  if (referer) { try { return new URL(referer).origin === expected; } catch { return false; } }
  return site === "same-origin";
}

function redirect(request: Request, path: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: new URL(path, request.url).href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

async function limitedText(body: Request | Response, limit: number): Promise<string> {
  if (Number(body.headers.get("Content-Length")) > limit) throw new Error("body_too_large");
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
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, signal: AbortSignal.timeout(12_000), redirect: "manual" });
  if (!response.ok) { await response.body?.cancel(); throw new ApiError(response.status); }
  const text = await limitedText(response, 256_000);
  if (!text) return null as T;
  const envelope = JSON.parse(text) as { code?: number; content?: T };
  if (envelope.code !== undefined && envelope.code !== 200) throw new ApiError(envelope.code);
  return envelope.content as T;
}

function tokenBody(env: AuthEnv, values: Record<string, string>): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...values, clientId: env.CHZZK_CLIENT_ID, clientSecret: env.CHZZK_CLIENT_SECRET }) };
}

function tokenPair(token: TokenResponse): StoredTokenPair {
  const duration = Number(token?.expiresIn);
  if (typeof token?.accessToken !== "string" || !token.accessToken || token.accessToken.length > 2048 ||
    typeof token.refreshToken !== "string" || !token.refreshToken || token.refreshToken.length > 2048 ||
    !Number.isFinite(duration) || duration <= 0 || duration > 7 * 24 * 60 * 60) throw new Error("invalid_token_response");
  return { accessToken: token.accessToken, refreshToken: token.refreshToken, accessExpiresAt: Date.now() + duration * 1000 };
}

async function authenticatedApi<T>(request: Request, env: AuthEnv, handle: SessionHandle, path: string, method = "GET"): Promise<T> {
  const access = await storeCall(() => handle.store.getAccessToken(credentials(env)));
  const valid = (value: typeof access) => value && value.origin === new URL(request.url).origin &&
    value.channel.channelId === handle.session.channel.channelId && value.sessionVersion === handle.session.sessionVersion;
  if (!valid(access)) throw new RequestError(401, "auth_expired", "치지직에 다시 로그인해 주세요.");
  const send = (token: string) => api<T>(path, { method, headers: { Authorization: `Bearer ${token}` } });
  try { return await send(access!.accessToken); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    const refreshed = await storeCall(() => handle.store.getAccessToken(credentials(env), true, access!.accessToken));
    if (!valid(refreshed)) throw new RequestError(401, "auth_expired", "치지직에 다시 로그인해 주세요.");
    return send(refreshed!.accessToken);
  }
}

function callbackUri(request: Request, env: AuthEnv): string {
  const expected = new URL("/api/auth/callback", request.url);
  const configured = new URL(env.CHZZK_REDIRECT_URI || expected.href);
  if (configured.href !== expected.href) throw new Error("invalid_callback_configuration");
  return configured.href;
}

async function revokeGrant(env: AuthEnv, refreshToken: string): Promise<void> {
  try { await api("/auth/v1/token/revoke", tokenBody(env, { token: refreshToken, tokenTypeHint: "refresh_token" })); }
  catch { /* Local durable revocation has already made copied cookies unusable. */ }
}

async function login(request: Request, env: AuthEnv): Promise<Response> {
  if (!authConfigured(env)) return redirect(request, "/?auth_error=auth_not_configured");
  const direct = !request.headers.has("Origin") && !request.headers.has("Referer") &&
    (!request.headers.has("Sec-Fetch-Site") || request.headers.get("Sec-Fetch-Site") === "none");
  if (!direct && !sameOrigin(request)) return json({ error: "다른 사이트의 요청은 허용하지 않습니다.", code: "cross_origin" }, 403);
  let redirectUri: string;
  try { redirectUri = callbackUri(request, env); }
  catch { return redirect(request, "/?auth_error=auth_not_configured"); }
  const previousSid = await verifiedSid(request, env);
  if (previousSid) {
    const previousStore = await sessionStore(env, previousSid);
    const grant = await storeCall(() => previousStore.revoke(env.CHZZK_SESSION_SECRET!));
    if (grant) await revokeGrant(env, grant.refreshToken);
  }
  const sid = randomToken();
  const state = randomToken();
  const store = await sessionStore(env, sid);
  await storeCall(() => store.startFlow(state, Date.now() + STATE_TTL * 1000, new URL(request.url).origin));
  const authorize = new URL("https://chzzk.naver.com/account-interlock");
  authorize.searchParams.set("clientId", env.CHZZK_CLIENT_ID!);
  authorize.searchParams.set("redirectUri", redirectUri);
  authorize.searchParams.set("state", state);
  return redirect(request, authorize.href, [cookie(request, SESSION_COOKIE, await signedSid(request, env, sid), SESSION_TTL)]);
}

async function callback(request: Request, env: AuthEnv): Promise<Response> {
  const fail = (code: string) => redirect(request, `/?auth_error=${code}`);
  if (!authConfigured(env)) return fail("auth_not_configured");
  const url = new URL(request.url);
  const sid = await verifiedSid(request, env);
  const state = url.searchParams.get("state") ?? "";
  if (!sid || !/^[\w-]{43}$/.test(state)) return fail("invalid_state");
  const store = await sessionStore(env, sid);
  const claim = await storeCall(() => store.consumeFlow(state, url.origin));
  if (!claim) return fail("invalid_state");
  const code = url.searchParams.get("code");
  let tokens: StoredTokenPair | null = null;
  try {
    if (url.searchParams.has("error") || !code || code.length > 4096) throw new Error("invalid_code");
    callbackUri(request, env);
    tokens = tokenPair(await api<TokenResponse>("/auth/v1/token", tokenBody(env, { grantType: "authorization_code", code, state })));
    const me = await api<{ channelId: string; channelName: string }>("/open/v1/users/me", { headers: { Authorization: `Bearer ${tokens.accessToken}` } });
    if (!me || !/^[a-fA-F0-9]{32}$/.test(me.channelId) || typeof me.channelName !== "string") throw new Error("invalid_user");
    const channel: Channel = { channelId: me.channelId, channelName: me.channelName.slice(0, 80) || "치지직 사용자", channelImageUrl: "", verifiedMark: false, followerCount: 0 };
    try {
      const channels = await api<{ data: Channel[] }>(`/open/v1/channels?channelIds=${encodeURIComponent(me.channelId)}`, {
        headers: { "Client-Id": env.CHZZK_CLIENT_ID!, "Client-Secret": env.CHZZK_CLIENT_SECRET! },
      });
      const metadata = channels?.data?.find(entry => entry.channelId === me.channelId);
      if (metadata) {
        const image = typeof metadata.channelImageUrl === "string" ? metadata.channelImageUrl : "";
        channel.channelImageUrl = image.startsWith("https://") && image.length <= 512 ? image : "";
        channel.verifiedMark = metadata.verifiedMark === true;
        channel.followerCount = Number.isSafeInteger(metadata.followerCount) && metadata.followerCount >= 0 ? metadata.followerCount : 0;
      }
    } catch { /* Optional metadata never replaces /users/me identity. */ }
    const committed = await storeCall(() => store.commitSession(claim.claimId, {
      channel, origin: url.origin, tokens: tokens!, expiresAt: Date.now() + SESSION_TTL * 1000,
    }, env.CHZZK_SESSION_SECRET!));
    if (!committed) {
      await revokeGrant(env, tokens.refreshToken);
      return fail("login_cancelled");
    }
    return redirect(request, "/?auth_success=1", [cookie(request, SESSION_COOKIE, await signedSid(request, env, sid), SESSION_TTL)]);
  } catch {
    // Cancel the consumed flow so it cannot be replayed after a failed token exchange.
    await storeCall(() => store.revoke(env.CHZZK_SESSION_SECRET!));
    if (tokens) await revokeGrant(env, tokens.refreshToken);
    return fail("auth_failed");
  }
}

async function logout(request: Request, env: AuthEnv): Promise<Response> {
  if (!sameOrigin(request)) return json({ error: "다른 사이트의 요청은 허용하지 않습니다.", code: "cross_origin" }, 403);
  const sid = await verifiedSid(request, env);
  if (sid) {
    const store = await sessionStore(env, sid);
    // The durable state is removed before any provider request or browser-cookie deletion.
    const grant = await storeCall(() => store.revoke(env.CHZZK_SESSION_SECRET!));
    if (grant) await revokeGrant(env, grant.refreshToken);
  }
  return json({ ok: true }, 200, new Headers({ "Set-Cookie": cookie(request, SESSION_COOKIE, "", 0) }));
}

async function authRoute(request: Request, env: AuthEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/api/auth/logout") {
    if (request.method !== "POST") return json({ error: "POST 요청이 필요합니다." }, 405);
    return logout(request, env);
  }
  if (request.method !== "GET") return json({ error: "GET 요청이 필요합니다." }, 405);
  if (path === "/api/auth/login") return login(request, env);
  if (path === "/api/auth/callback") return callback(request, env);
  if (path === "/api/auth/session") {
    const handle = await readSession(request, env);
    return json({ authenticated: Boolean(handle), available: authConfigured(env),
      ...(handle ? { channel: handle.session.channel, sessionVersion: handle.session.sessionVersion } : {}) });
  }
  return json({ error: "찾을 수 없습니다." }, 404);
}

export async function handleAuth(request: Request, env: AuthEnv): Promise<Response> {
  try { return clearLegacyCookies(request, await authRoute(request, env)); }
  catch (error) { return clearLegacyCookies(request, errorResponse(error)); }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) throw new RequestError(400, "invalid_request", "요청 내용을 확인해 주세요.");
  try {
    const parsed: unknown = JSON.parse(await limitedText(request, 2048));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_body");
    return parsed as Record<string, unknown>;
  } catch { throw new RequestError(400, "invalid_request", "요청 내용을 확인해 주세요."); }
}

export async function handleOfficialApi(request: Request, env: AuthEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (!["/api/chzzk/session", "/api/chzzk/subscribe", "/api/chzzk/subscribers"].includes(path)) return json({ error: "찾을 수 없습니다." }, 404);
  const expectedMethod = path.endsWith("/subscribe") ? "POST" : "GET";
  if (request.method !== expectedMethod) return json({ error: `${expectedMethod} 요청이 필요합니다.` }, 405);
  if (!sameOrigin(request)) return json({ error: "다른 사이트의 요청은 허용하지 않습니다.", code: "cross_origin" }, 403);
  try {
    const handle = await readSession(request, env);
    if (!handle) return json({ error: "치지직 로그인이 필요합니다.", code: "auth_required" }, 401);
    if (path.endsWith("/session")) {
      const content = await authenticatedApi<{ url: string }>(request, env, handle, "/open/v1/sessions/auth");
      const url = new URL(content.url);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".nchat.naver.com") || url.username || url.password || url.port || url.hash || !url.searchParams.get("auth")) throw new Error("invalid_session_url");
      return json({ url: url.href, channelId: handle.session.channel.channelId });
    }
    if (path.endsWith("/subscribe")) {
      const body = await readJsonObject(request);
      const type = body.type ?? "chat";
      if (typeof body.sessionKey !== "string" || !body.sessionKey || body.sessionKey.length > 512 || /[\u0000-\u001f\u007f]/.test(body.sessionKey) || !["chat", "donation"].includes(String(type))) {
        throw new RequestError(400, "invalid_request", "채팅 연결을 다시 시작해 주세요.");
      }
      await authenticatedApi(request, env, handle, `/open/v1/sessions/events/subscribe/${type}?sessionKey=${encodeURIComponent(body.sessionKey)}`, "POST");
      return json({ ok: true, channelId: handle.session.channel.channelId });
    }
    const rawPage = new URL(request.url).searchParams.get("page") ?? "0";
    const startPage = Number(rawPage);
    if (!/^\d{1,7}$/.test(rawPage) || !Number.isSafeInteger(startPage) || startPage > 1_000_000) throw new RequestError(400, "invalid_page", "구독자 목록의 페이지를 확인해 주세요.");
    const subscriberIds = new Set<string>();
    const pagesPerRequest = 20;
    for (let page = startPage; page < startPage + pagesPerRequest; page++) {
      const content = await authenticatedApi<{ data: Array<{ channelId: string }> }>(request, env, handle, `/open/v1/channels/subscribers?size=50&page=${page}&sort=LONGER`);
      if (!Array.isArray(content?.data) || content.data.length > 50) throw new Error("invalid_subscriber_response");
      let additions = 0;
      for (const subscriber of content.data) {
        if (!subscriber || !/^[a-fA-F0-9]{32}$/.test(subscriber.channelId)) throw new Error("invalid_subscriber_id");
        if (!subscriberIds.has(subscriber.channelId)) { subscriberIds.add(subscriber.channelId); additions++; }
      }
      if (content.data.length < 50) return json({ channelId: handle.session.channel.channelId, subscriberChannelIds: [...subscriberIds], nextPage: null });
      if (!additions) throw new Error("repeated_subscriber_page");
    }
    if (startPage + pagesPerRequest > 1_000_000) throw new RequestError(503, "subscriber_list_too_large", "구독자 목록을 끝까지 조회하지 못했습니다.");
    return json({ channelId: handle.session.channel.channelId, subscriberChannelIds: [...subscriberIds], nextPage: startPage + pagesPerRequest });
  } catch (error) { return errorResponse(error); }
}
