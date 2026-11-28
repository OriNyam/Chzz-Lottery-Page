import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStoreCore, type AuthPersistence, type PersistentAuthState } from "./store";
import type { AuthStoreCredentials, AuthStoreSessionInput } from "../shared/auth-store";

const ORIGIN = "https://vote.example";
const STATE = "a".repeat(43);
const SECRET = "a-long-random-encryption-key-used-only-in-unit-tests";
const credentials: AuthStoreCredentials = { clientId: "test-client", clientSecret: "test-client-secret", encryptionKey: SECRET };

class MemoryPersistence implements AuthPersistence {
  value: PersistentAuthState | null = null;
  alarmAt: number | null = null;
  read() { return structuredClone(this.value); }
  write(value: PersistentAuthState | null) { this.value = structuredClone(value); }
  async setAlarm(at: number) { this.alarmAt = at; }
  async deleteAlarm() { this.alarmAt = null; }
}

let now: number;
let storage: MemoryPersistence;
let core: AuthStoreCore;
const request = vi.fn<typeof fetch>();

function input(accessExpiresAt = now + 86_400_000): AuthStoreSessionInput {
  return { channel: { channelId: "a".repeat(32), channelName: "테스트 채널", channelImageUrl: "", followerCount: 12, verifiedMark: false },
    origin: ORIGIN, expiresAt: now + 2_592_000_000,
    tokens: { accessToken: "access-secret-value", refreshToken: "refresh-secret-value", accessExpiresAt } };
}

async function signedIn(accessExpiresAt?: number) {
  await core.startFlow(STATE, now + 600_000, ORIGIN);
  const claim = await core.consumeFlow(STATE, ORIGIN);
  expect(claim).not.toBeNull();
  expect(await core.commitSession(claim!.claimId, input(accessExpiresAt), SECRET)).toBe(true);
}

function tokenResponse(accessToken = "rotated-access", refreshToken = "rotated-refresh") {
  return Response.json({ code: 200, content: { accessToken, refreshToken, expiresIn: 86400 } });
}

beforeEach(() => {
  now = 1_900_000_000_000;
  storage = new MemoryPersistence();
  core = new AuthStoreCore(storage, () => now);
  request.mockReset();
  vi.stubGlobal("fetch", request);
});
afterEach(() => vi.unstubAllGlobals());

describe("durable authentication state", () => {
  it("consumes the browser-bound flow once and preserves encrypted tokens across a restart", async () => {
    await core.startFlow(STATE, now + 600_000, ORIGIN);
    expect(await core.consumeFlow(STATE, "https://other.example")).toBeNull();
    expect(await core.consumeFlow("b".repeat(43), ORIGIN)).toBeNull();
    const claim = await core.consumeFlow(STATE, ORIGIN);
    expect(await core.consumeFlow(STATE, ORIGIN)).toBeNull();
    expect(await core.commitSession(claim!.claimId, input(), SECRET)).toBe(true);
    expect(await core.commitSession(claim!.claimId, input(), SECRET)).toBe(false);
    const persisted = JSON.stringify(storage.value);
    expect(persisted).not.toContain("access-secret-value");
    expect(persisted).not.toContain("refresh-secret-value");
    expect(persisted).not.toContain("test-client-secret");
    const restarted = new AuthStoreCore(storage, () => now);
    const session = await restarted.getSession();
    expect(session?.channel.channelName).toBe("테스트 채널");
    expect(session?.sessionVersion).toBeTypeOf("string");
    expect(JSON.stringify(session)).not.toContain("Token");
    expect(await restarted.getAccessToken(credentials)).toMatchObject({ accessToken: "access-secret-value", origin: ORIGIN });
    expect(request).not.toHaveBeenCalled();
  });

  it("deletes authorization locally before provider revocation, preventing copied SID replay", async () => {
    await signedIn();
    const revoke = core.revoke(SECRET);
    expect(storage.value).toBeNull();
    expect(await core.getSession()).toBeNull();
    expect(await core.getAccessToken(credentials)).toBeNull();
    expect(await revoke).toEqual({ refreshToken: "refresh-secret-value" });
    expect(storage.alarmAt).toBeNull();
  });

  it("prevents an already-claimed OAuth callback from committing after logout", async () => {
    await core.startFlow(STATE, now + 600_000, ORIGIN);
    const claim = await core.consumeFlow(STATE, ORIGIN);
    await core.revoke(SECRET);
    expect(await core.commitSession(claim!.claimId, input(), SECRET)).toBe(false);
    expect(await core.getSession()).toBeNull();
  });

  it("prevents an old callback from replacing a newer login attempt", async () => {
    await core.startFlow(STATE, now + 600_000, ORIGIN);
    const oldClaim = await core.consumeFlow(STATE, ORIGIN);
    await core.startFlow("b".repeat(43), now + 600_000, ORIGIN);
    expect(await core.commitSession(oldClaim!.claimId, input(), SECRET)).toBe(false);
    const newClaim = await core.consumeFlow("b".repeat(43), ORIGIN);
    expect(await core.commitSession(newClaim!.claimId, input(), SECRET)).toBe(true);
  });

  it("rejects expired flows, sessions and cross-origin commits and cleans them on alarm", async () => {
    await core.startFlow(STATE, now + 100, ORIGIN);
    const claim = await core.consumeFlow(STATE, ORIGIN);
    expect(await core.commitSession(claim!.claimId, { ...input(), origin: "https://other.example" }, SECRET)).toBe(false);
    now += 101;
    expect(await core.commitSession(claim!.claimId, input(), SECRET)).toBe(false);
    await core.alarm();
    expect(storage.value).toBeNull();
    expect(storage.alarmAt).toBeNull();
    await signedIn();
    expect(storage.alarmAt).toBe(now + 2_592_000_000);
    now += 2_592_000_001;
    expect(await core.getSession()).toBeNull();
    await core.alarm();
    expect(storage.value).toBeNull();
    expect(storage.alarmAt).toBeNull();
  });

  it("does not decrypt tokens using a different server key", async () => {
    await signedIn();
    expect(await core.getAccessToken({ ...credentials, encryptionKey: "a-different-key-that-is-at-least-32-characters" })).toBeNull();
    expect(await core.getSession()).toBeNull();
  });
});

describe("server-owned token refresh", () => {
  it("uses one refresh request for concurrent calls and persists the rotated pair", async () => {
    await signedIn(now + 1);
    let finish!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const calls = [core.getAccessToken(credentials), core.getAccessToken(credentials)];
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    finish(tokenResponse());
    const result = await Promise.all(calls);
    expect(result[0]?.accessToken).toBe("rotated-access");
    expect(result[1]?.accessToken).toBe("rotated-access");
    expect(JSON.stringify(storage.value)).not.toContain("rotated-access");
    expect(await new AuthStoreCore(storage, () => now).getAccessToken(credentials)).toMatchObject({ accessToken: "rotated-access" });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({ grantType: "refresh_token", refreshToken: "refresh-secret-value" });
  });

  it("does not rotate twice for sequential 401 retries using a rejected stale access token", async () => {
    await signedIn();
    request.mockResolvedValueOnce(tokenResponse());
    expect((await core.getAccessToken(credentials, true, "access-secret-value"))?.accessToken).toBe("rotated-access");
    expect((await core.getAccessToken(credentials, true, "access-secret-value"))?.accessToken).toBe("rotated-access");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("cannot resurrect a session when logout completes during refresh", async () => {
    await signedIn(now + 1);
    let finish!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const pending = core.getAccessToken(credentials);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await core.revoke(SECRET);
    finish(tokenResponse());
    expect(await pending).toBeNull();
    expect(await core.getSession()).toBeNull();
    expect(storage.value).toBeNull();
  });

  it("invalidates unusable refresh tokens but retains session state on a temporary provider outage", async () => {
    await signedIn(now + 1);
    request.mockResolvedValueOnce(Response.json({ code: 503 }, { status: 503 }));
    await expect(core.getAccessToken(credentials)).rejects.toThrow("치지직 인증 서버");
    expect(await core.getSession()).not.toBeNull();
    request.mockResolvedValueOnce(Response.json({ code: 401 }, { status: 401 }));
    expect(await core.getAccessToken(credentials)).toBeNull();
    expect(await core.getSession()).toBeNull();
  });
});
