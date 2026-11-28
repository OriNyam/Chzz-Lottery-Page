import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authRequest, fetchAuthSession, logout } from "./auth";

const CHANNEL = "a".repeat(32);
const SESSION_VERSION = "public-session-version-123456789";
let fetchMock: ReturnType<typeof vi.fn>;
async function settle() { for (let i = 0; i < 100; i++) await Promise.resolve(); }
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => { await settle(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("auth session client", () => {
  it("accepts only the authenticated server channel and never exposes tokens", async () => {
    const channel = { channelId: CHANNEL, channelName: "로그인 채널", channelImageUrl: "", followerCount: 123, verifiedMark: false };
    fetchMock.mockResolvedValueOnce(Response.json({
      authenticated: true, available: true, channel, sessionVersion: SESSION_VERSION,
      accessToken: "must-not-be-exposed", refreshToken: "private-refresh", sessionId: "private-cookie-id",
    }));
    expect(await fetchAuthSession()).toEqual({ authenticated: true, available: true, channel, sessionVersion: SESSION_VERSION });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: "same-origin", cache: "no-store" });
  });

  it("rejects malformed login state instead of treating it as a guest", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ authenticated: true, available: true, sessionVersion: SESSION_VERSION, channel: { channelId: "wrong" } }));
    await expect(fetchAuthSession()).rejects.toThrow("채널 정보");
  });

  it("requires an independent public session version rather than accepting a credential ID", async () => {
    const channel = { channelId: CHANNEL, channelName: "로그인 채널", channelImageUrl: "", followerCount: 123, verifiedMark: false };
    fetchMock.mockResolvedValueOnce(Response.json({ authenticated: true, available: true, channel, sessionId: "private-cookie-id" }));
    await expect(fetchAuthSession()).rejects.toThrow("세션 정보");
  });

  it("serializes session requests and posts logout", async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    const first = authRequest("/api/chzzk/session");
    const second = logout();
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    resolve(Response.json({ url: "https://example.test" }));
    await first;
    await second;
    expect(fetchMock.mock.calls[1][0]).toBe("/api/auth/logout");
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
  });

  it("aborts a stalled request, then allows the queued request to continue", async () => {
    fetchMock.mockImplementationOnce((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const pending = authRequest("/api/chzzk/session");
    const rejected = expect(pending).rejects.toThrow("응답");
    await settle();
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    fetchMock.mockResolvedValueOnce(Response.json({ authenticated: false, available: true }));
    await expect(fetchAuthSession()).resolves.toEqual({ authenticated: false, available: true });
  });

  it("uses the browser lock to serialize across tabs when available", async () => {
    const request = vi.fn(async (_name, _options, callback) => callback());
    vi.stubGlobal("navigator", { locks: { request } });
    fetchMock.mockResolvedValueOnce(Response.json({ authenticated: false, available: false }));
    await fetchAuthSession();
    expect(request).toHaveBeenCalledWith("fair-chzzk-auth-tokens", { signal: expect.any(AbortSignal) }, expect.any(Function));
  });
});
