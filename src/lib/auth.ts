import type { Channel } from "../types";

export type AuthSession =
  | { authenticated: false; available: boolean }
  | { authenticated: true; available: boolean; channel: Channel; sessionVersion: string };

export class AuthRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

let requestQueue: Promise<unknown> = Promise.resolve();

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Coordinate browser requests; the server independently owns sessions and token rotation. */
export function authRequest(path: string, init: RequestInit = {}): Promise<unknown> {
  const abort = new AbortController();
  let timedOut = false;
  const cancel = () => abort.abort();
  if (init.signal?.aborted) abort.abort();
  else init.signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => { timedOut = true; abort.abort(); }, 15_000);
  const execute = async () => {
    if (abort.signal.aborted) throw new DOMException("요청이 취소되었습니다.", "AbortError");
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    const response = await fetch(path, {
      ...init,
      signal: abort.signal,
      credentials: "same-origin",
      cache: "no-store",
      headers,
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = record(data)?.error;
      throw new AuthRequestError(response.status,
        typeof error === "string" && error.length <= 500 ? error : "치지직 연결에 실패했습니다. 다시 시도해 주세요.");
    }
    if (!record(data)) throw new Error("치지직 연결 응답을 확인할 수 없습니다.");
    return data;
  };
  const run = () => typeof navigator !== "undefined" && navigator.locks
    ? navigator.locks.request("fair-chzzk-auth-tokens", { signal: abort.signal }, execute)
    : execute();
  const result = requestQueue.then(run, run).catch(error => {
    if (timedOut) throw new Error("치지직 연결 응답이 없습니다. 다시 시도해 주세요.");
    throw error;
  }).finally(() => {
    clearTimeout(timeout);
    init.signal?.removeEventListener("abort", cancel);
  });
  requestQueue = result.catch(() => undefined);
  return result;
}

export async function fetchAuthSession(signal?: AbortSignal): Promise<AuthSession> {
  const data = record(await authRequest("/api/auth/session", { signal }));
  if (typeof data?.authenticated !== "boolean" || typeof data.available !== "boolean") {
    throw new Error("로그인 정보를 확인할 수 없습니다.");
  }
  if (!data.authenticated) return { authenticated: false, available: data.available };
  // This public marker is independent of the credential carried by the HttpOnly SID cookie.
  if (typeof data.sessionVersion !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(data.sessionVersion)) {
    throw new Error("로그인 세션 정보를 확인할 수 없습니다.");
  }
  const channel = record(data.channel);
  if (!channel || typeof channel.channelId !== "string" || !/^[a-f\d]{32}$/i.test(channel.channelId)
    || typeof channel.channelName !== "string" || !channel.channelName.trim()
    || typeof channel.channelImageUrl !== "string" || typeof channel.verifiedMark !== "boolean"
    || typeof channel.followerCount !== "number" || !Number.isFinite(channel.followerCount)) {
    throw new Error("로그인한 채널 정보를 확인할 수 없습니다.");
  }
  return {
    authenticated: true,
    available: data.available,
    sessionVersion: data.sessionVersion,
    channel: {
      channelId: channel.channelId,
      channelName: channel.channelName,
      channelImageUrl: channel.channelImageUrl,
      verifiedMark: channel.verifiedMark,
      followerCount: channel.followerCount,
    },
  };
}

export async function logout(): Promise<void> {
  await authRequest("/api/auth/logout", { method: "POST" });
}
