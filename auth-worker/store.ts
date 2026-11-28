import type {
  AuthStoreAccess, AuthStoreCredentials, AuthStoreSession, AuthStoreSessionInput, StoredTokenPair,
} from "../shared/auth-store";

interface OAuthFlow {
  state: string;
  origin: string;
  expiresAt: number;
  claimId: string | null;
}

interface StoredSession extends AuthStoreSession {
  encryptedTokens: string;
}

export interface PersistentAuthState {
  flow: OAuthFlow | null;
  session: StoredSession | null;
}

/** Synchronous persistence keeps every related read/write free of external-I/O interleaving. */
export interface AuthPersistence {
  read(): PersistentAuthState | null;
  write(value: PersistentAuthState | null): void;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

const MAX_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FLOW_MS = 10 * 60 * 1000;
const TOKEN_API = "https://openapi.chzzk.naver.com/auth/v1/token";
const encoder = new TextEncoder();

function sameState(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function tokenPair(value: unknown): value is StoredTokenPair {
  const tokens = value as Partial<StoredTokenPair> | null;
  return Boolean(tokens && typeof tokens.accessToken === "string" && tokens.accessToken.length > 0 && tokens.accessToken.length <= 2048
    && typeof tokens.refreshToken === "string" && tokens.refreshToken.length > 0 && tokens.refreshToken.length <= 2048
    && Number.isSafeInteger(tokens.accessExpiresAt) && tokens.accessExpiresAt! > 0);
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary);
}

function unbase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

async function encryptionKey(secret: string): Promise<CryptoKey> {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("인증 저장소 설정을 확인해 주세요.");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sealTokens(tokens: StoredTokenPair, secret: string, sessionVersion: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`lottery-auth-v2:${sessionVersion}`) },
    await encryptionKey(secret), encoder.encode(JSON.stringify(tokens)));
  return `v1.${base64(iv)}.${base64(new Uint8Array(encrypted))}`;
}

async function openTokens(session: StoredSession, secret: string): Promise<StoredTokenPair | null> {
  try {
    const [version, rawIv, encrypted, extra] = session.encryptedTokens.split(".");
    if (version !== "v1" || !rawIv || !encrypted || extra) return null;
    const iv = unbase64(rawIv);
    if (iv.byteLength !== 12) return null;
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`lottery-auth-v2:${session.sessionVersion}`) },
      await encryptionKey(secret), unbase64(encrypted));
    const value: unknown = JSON.parse(new TextDecoder().decode(decrypted));
    return tokenPair(value) ? value : null;
  } catch {
    return null;
  }
}

function publicSession(session: StoredSession): AuthStoreSession {
  return { channel: session.channel, origin: session.origin, expiresAt: session.expiresAt, sessionVersion: session.sessionVersion };
}

function access(session: StoredSession, tokens: StoredTokenPair): AuthStoreAccess {
  return { accessToken: tokens.accessToken, channel: session.channel, origin: session.origin, sessionVersion: session.sessionVersion };
}

async function readTokenResponse(response: Response): Promise<{ accessToken: string; refreshToken: string; expiresIn: unknown } | null> {
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 400 || response.status === 401 || response.status === 403) return null;
    throw new Error("치지직 인증 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.");
  }
  if (Number(response.headers.get("content-length")) > 65_536) throw new Error("치지직 인증 응답을 확인할 수 없습니다.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("치지직 인증 응답을 확인할 수 없습니다.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) throw new Error("치지직 인증 응답을 확인할 수 없습니다.");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let envelope: { code?: number; content?: { accessToken: string; refreshToken: string; expiresIn: unknown } };
  try { envelope = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error("치지직 인증 응답을 확인할 수 없습니다."); }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new Error("치지직 인증 응답을 확인할 수 없습니다.");
  if (envelope.code !== undefined && envelope.code !== 200) {
    if ([400, 401, 403].includes(envelope.code)) return null;
    throw new Error("치지직 인증 응답을 확인할 수 없습니다.");
  }
  return envelope.content ?? null;
}

/** One instance coordinates one opaque browser session, including its unfinished OAuth flow. */
export class AuthStoreCore {
  private refreshFlight: { version: string; promise: Promise<AuthStoreAccess | null> } | null = null;
  private alarmQueue: Promise<void> = Promise.resolve();

  constructor(private storage: AuthPersistence, private now = Date.now) {}

  private state(): PersistentAuthState {
    const state = this.storage.read() ?? { session: null, flow: null };
    let changed = false;
    if (state.flow && state.flow.expiresAt <= this.now()) { state.flow = null; changed = true; }
    if (state.session && state.session.expiresAt <= this.now()) { state.session = null; changed = true; }
    if (changed) this.save(state);
    return state;
  }

  private save(state: PersistentAuthState): void {
    this.storage.write(state.flow || state.session ? state : null);
  }

  private scheduleCleanup(): Promise<void> {
    // Serialize alarm writes and re-read committed state in the queued operation.
    const operation = this.alarmQueue.catch(() => undefined).then(async () => {
      const state = this.state();
      const expiries = [state.flow?.expiresAt, state.session?.expiresAt].filter((value): value is number => value !== undefined);
      if (!expiries.length) await this.storage.deleteAlarm();
      else await this.storage.setAlarm(Math.min(...expiries));
    });
    this.alarmQueue = operation;
    return operation;
  }

  async startFlow(state: string, expiresAt: number, origin: string): Promise<void> {
    if (!/^[\w-]{43}$/.test(state) || !Number.isSafeInteger(expiresAt) || expiresAt <= this.now() || expiresAt > this.now() + MAX_FLOW_MS
      || typeof origin !== "string" || new URL(origin).origin !== origin) throw new Error("로그인 요청을 확인해 주세요.");
    const stored = this.state();
    stored.flow = { state, expiresAt, origin, claimId: null };
    this.save(stored);
    await this.scheduleCleanup();
  }

  async consumeFlow(state: string, origin: string): Promise<{ claimId: string } | null> {
    const stored = this.state();
    const flow = stored.flow;
    if (!flow || flow.claimId || flow.origin !== origin || typeof state !== "string" || !sameState(flow.state, state)) return null;
    const claimId = crypto.randomUUID();
    flow.claimId = claimId;
    this.save(stored);
    await this.scheduleCleanup();
    return { claimId };
  }

  async commitSession(claimId: string, input: AuthStoreSessionInput, secret: string): Promise<boolean> {
    const initial = this.state().flow;
    if (!initial || initial.claimId !== claimId || input.origin !== initial.origin) return false;
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= this.now() || input.expiresAt > this.now() + MAX_SESSION_MS
      || !input.channel || !/^[a-f\d]{32}$/i.test(input.channel.channelId) || typeof input.channel.channelName !== "string"
      || !tokenPair(input.tokens)) throw new Error("로그인 정보를 확인해 주세요.");
    const version = crypto.randomUUID();
    const encryptedTokens = await sealTokens(input.tokens, secret, version);
    // Encryption/provider I/O can overlap a logout or another login. Never resurrect a consumed/cancelled flow.
    const stored = this.state();
    if (!stored.flow || stored.flow.claimId !== claimId || stored.flow.origin !== input.origin) return false;
    stored.session = { channel: input.channel, origin: input.origin, expiresAt: input.expiresAt, sessionVersion: version, encryptedTokens };
    stored.flow = null;
    this.save(stored);
    await this.scheduleCleanup();
    return true;
  }

  async getSession(): Promise<AuthStoreSession | null> {
    const session = this.state().session;
    return session ? publicSession(session) : null;
  }

  private invalidateSession(version: string): void {
    const stored = this.state();
    if (stored.session?.sessionVersion === version) { stored.session = null; this.save(stored); }
  }

  async getAccessToken(credentials: AuthStoreCredentials, forceRefresh = false, rejectedAccessToken?: string): Promise<AuthStoreAccess | null> {
    const snapshot = this.state().session;
    if (!snapshot) return null;
    const tokens = await openTokens(snapshot, credentials.encryptionKey);
    const current = this.state().session;
    if (!current || current.sessionVersion !== snapshot.sessionVersion) return null;
    if (!tokens) { this.invalidateSession(snapshot.sessionVersion); await this.scheduleCleanup(); return null; }
    if (current.encryptedTokens !== snapshot.encryptedTokens) return this.getAccessToken(credentials, forceRefresh, rejectedAccessToken);
    const unexpired = tokens.accessExpiresAt > this.now() + 60_000;
    if (unexpired && (!forceRefresh || (rejectedAccessToken !== undefined && tokens.accessToken !== rejectedAccessToken))) return access(current, tokens);
    if (this.refreshFlight?.version === current.sessionVersion) return this.refreshFlight.promise;
    const promise = this.refresh(current, tokens, credentials);
    this.refreshFlight = { version: current.sessionVersion, promise };
    try { return await promise; }
    finally { if (this.refreshFlight?.promise === promise) this.refreshFlight = null; }
  }

  private async refresh(snapshot: StoredSession, previous: StoredTokenPair, credentials: AuthStoreCredentials): Promise<AuthStoreAccess | null> {
    if (!credentials.clientId || !credentials.clientSecret) throw new Error("치지직 로그인 설정을 확인해 주세요.");
    const response = await fetch(TOKEN_API, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grantType: "refresh_token", refreshToken: previous.refreshToken,
        clientId: credentials.clientId, clientSecret: credentials.clientSecret }), signal: AbortSignal.timeout(12_000), redirect: "manual" });
    const result = await readTokenResponse(response);
    if (!result) { this.invalidateSession(snapshot.sessionVersion); await this.scheduleCleanup(); return null; }
    const expiresIn = Number(result.expiresIn);
    const rotated: StoredTokenPair = { accessToken: result.accessToken, refreshToken: result.refreshToken, accessExpiresAt: this.now() + expiresIn * 1000 };
    if (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 7 * 24 * 60 * 60 || !tokenPair(rotated)) throw new Error("치지직 인증 응답을 확인할 수 없습니다.");
    const encryptedTokens = await sealTokens(rotated, credentials.encryptionKey, snapshot.sessionVersion);
    const stored = this.state();
    if (!stored.session || stored.session.sessionVersion !== snapshot.sessionVersion) return null;
    stored.session.encryptedTokens = encryptedTokens;
    this.save(stored);
    await this.scheduleCleanup();
    return access(stored.session, rotated);
  }

  async revoke(secret: string): Promise<{ refreshToken: string } | null> {
    const session = this.state().session;
    // Persist local cancellation before awaiting decryption or provider revocation.
    this.storage.write(null);
    await this.scheduleCleanup();
    if (!session) return null;
    const tokens = await openTokens(session, secret);
    return tokens ? { refreshToken: tokens.refreshToken } : null;
  }

  async alarm(): Promise<void> {
    this.state();
    await this.scheduleCleanup();
  }
}
