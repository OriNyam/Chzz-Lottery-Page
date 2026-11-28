import type { Viewer } from "../types";
import { authRequest, AuthRequestError } from "./auth";

type EventType = "chat" | "donation";
export type ConnectionStatus = (status: "connected" | "error", message?: string) => void;
interface Listener {
  type: EventType;
  onMessage: (viewer: Viewer, message: string, payAmount: number) => void;
  onStatus: ConnectionStatus;
}
interface Message {
  viewer: Viewer;
  message: string;
  payAmount: number;
  key: string | null;
}
const MAX_FRAME_SIZE = 1_048_576;
const MAX_RETRIES = 5;
const SUBSCRIBER_REFRESH_MS = 60_000;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
function parsedRecord(value: unknown): Record<string, unknown> | null {
  try { return record(typeof value === "string" ? JSON.parse(value) : value); }
  catch { return null; }
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
function hidden(row: Record<string, unknown>): boolean {
  if ([row.hidden, row.blind, row.isHidden, row.isBlind].some(value => value === true)) return true;
  return [row.msgStatusType, row.messageStatusType].some(value => typeof value === "string"
    && ["HIDDEN", "BLIND", "CBOTBLIND", "DELETED"].includes(value.trim().toUpperCase()));
}
function imageUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}

/** Official senderChannelId is the same stable viewer identity used by the legacy chat. */
export function parseOfficialMessage(
  value: unknown,
  channelId: string,
  subscribers: ReadonlySet<string>,
  type: EventType = "chat",
): Message | null {
  const row = parsedRecord(value);
  if (!row || row.channelId !== channelId || hidden(row)) return null;
  const profile = parsedRecord(row.profile);
  const sender = type === "chat" ? row.senderChannelId : row.donatorChannelId;
  const nickname = profile?.nickname ?? row.donatorNickname;
  if (!text(nickname, 128) || (type === "chat" && !text(sender, 256))) return null;
  const message = row.content ?? row.donationText;
  if (typeof message !== "string" || message.length > 2000 || (type === "chat" && !message)) return null;
  const rawAmount = row.payAmount;
  const amount = typeof rawAmount === "string" && /^\d+$/.test(rawAmount) ? Number(rawAmount) : rawAmount;
  const payAmount = typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
  if (type === "donation" && payAmount <= 0) return null;
  const badges = Array.isArray(profile?.badges) ? profile.badges
    .map(value => record(value)?.imageUrl).filter(imageUrl) : [];
  const timestamp = typeof row.messageTime === "number" && Number.isFinite(row.messageTime) ? row.messageTime : null;
  // Anonymous donations must remain distinct; do not merge different donors by nickname.
  const userId = text(sender, 256) ? sender : `anonymous-donation-${crypto.randomUUID()}`;
  return {
    viewer: { userIdHash: userId, nickname, badges, subscribe: subscribers.has(userId) },
    message,
    payAmount,
    key: timestamp === null ? null : `${type}:${sender ?? "anonymous"}:${timestamp}:${payAmount}:${message}`,
  };
}

export function officialWebSocketUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("치지직 채팅 서버 주소를 확인할 수 없습니다.");
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".nchat.naver.com")
    || url.username || url.password || url.port || url.hash) {
    throw new Error("치지직 채팅 서버 주소를 확인할 수 없습니다.");
  }
  url.protocol = "wss:";
  url.pathname = "/socket.io/";
  url.searchParams.set("EIO", "3");
  url.searchParams.set("transport", "websocket");
  return url.href;
}

/** One upstream session is shared by collection, voting and winner-chat consumers. */
export class OfficialChatHub {
  private listeners = new Set<Listener>();
  private socket: WebSocket | null = null;
  private abort: AbortController | null = null;
  private stopped = false;
  private started = false;
  private generation = 0;
  private failures = 0;
  private lastSeenAt = 0;
  private sessionKey = "";
  private subscribers = new Set<string>();
  private subscribed = new Set<EventType>();
  private subscribing = new Set<EventType>();
  private seen = new Set<string>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private subscriberTimer?: ReturnType<typeof setInterval>;
  private stableTimer?: ReturnType<typeof setTimeout>;
  private subscriberRefreshGeneration: number | null = null;

  constructor(readonly channelId: string, private onEmpty: () => void) {}

  listen(type: EventType, onMessage: Listener["onMessage"], onStatus: ConnectionStatus): { disconnect(): void } {
    if (this.stopped) throw new Error("채팅 연결을 다시 시작해 주세요.");
    const listener = { type, onMessage, onStatus };
    this.listeners.add(listener);
    if (!this.started) {
      this.started = true;
      void this.open();
    } else if (this.subscribed.has(type)) {
      onStatus("connected");
    } else if (this.sessionKey) {
      void this.subscribe(type, this.generation);
    }
    let active = true;
    return { disconnect: () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.stop();
        this.onEmpty();
      }
    } };
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.retryTimer);
    this.clearSocket();
    this.listeners.clear();
    this.seen.clear();
  }

  private current(generation: number): boolean {
    return !this.stopped && generation === this.generation;
  }

  private clearSocket(): void {
    this.abort?.abort();
    this.abort = null;
    clearTimeout(this.handshakeTimer);
    clearTimeout(this.stableTimer);
    clearInterval(this.heartbeat);
    clearInterval(this.subscriberTimer);
    this.subscribed.clear();
    this.subscribing.clear();
    this.sessionKey = "";
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
    }
  }

  private notifyError(message: string): void {
    for (const listener of this.listeners) listener.onStatus("error", message);
  }

  private fail(error: unknown): void {
    if (this.stopped) return;
    this.generation++;
    this.clearSocket();
    const message = error instanceof Error ? error.message : "치지직 채팅 연결에 실패했습니다.";
    const permanent = error instanceof AuthRequestError && [400, 401, 403, 404].includes(error.status);
    if (permanent || this.failures >= MAX_RETRIES) {
      this.notifyError(message);
      // Keep listener handles cancellable; a new explicit collection creates another hub.
      this.stopped = true;
      this.onEmpty();
      return;
    }
    this.notifyError(`${message} 재연결 중입니다.`);
    const delay = Math.min(30_000, 1000 * 2 ** this.failures++);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { void this.open(); }, delay);
  }

  private async refreshSubscribers(generation: number): Promise<void> {
    if (this.subscriberRefreshGeneration === generation) return;
    this.subscriberRefreshGeneration = generation;
    try {
      let page = 0;
      const subscribers = new Set<string>();
      for (let count = 0; count < 1000; count++) {
        const data = record(await authRequest(`/api/chzzk/subscribers?page=${page}`, { signal: this.abort?.signal }));
        if (!this.current(generation)) return;
        if (data?.channelId !== this.channelId || !Array.isArray(data.subscriberChannelIds)
          || !data.subscriberChannelIds.every(value => text(value, 256))) {
          throw new Error("구독자 정보를 확인할 수 없습니다.");
        }
        for (const id of data.subscriberChannelIds as string[]) subscribers.add(id);
        if (data.nextPage === null) {
          this.subscribers = subscribers;
          return;
        }
        if (typeof data.nextPage !== "number" || !Number.isSafeInteger(data.nextPage) || data.nextPage <= page) {
          throw new Error("구독자 목록의 다음 페이지를 확인할 수 없습니다.");
        }
        page = data.nextPage;
      }
      throw new Error("구독자 목록을 모두 불러오지 못했습니다. 다시 시도해 주세요.");
    } finally {
      if (this.subscriberRefreshGeneration === generation) this.subscriberRefreshGeneration = null;
    }
  }

  private async subscribe(type: EventType, generation: number): Promise<void> {
    if (!this.current(generation) || !this.sessionKey || this.subscribing.has(type) || this.subscribed.has(type)) return;
    this.subscribing.add(type);
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      if (this.current(generation)) this.fail(new Error("치지직 채팅 구독 응답이 없습니다."));
    }, 15_000);
    try {
      const data = record(await authRequest("/api/chzzk/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionKey: this.sessionKey, type }),
        signal: this.abort?.signal,
      }));
      if (!this.current(generation)) return;
      if (data?.ok !== true || data.channelId !== this.channelId) throw new AuthRequestError(403, "로그인한 채널의 채팅만 연결할 수 있습니다.");
      // Readiness waits for the provider's matching SYSTEM subscribed acknowledgement.
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    }
  }

  private ready(type: EventType, generation: number): void {
    if (!this.current(generation) || this.subscribed.has(type)) return;
    this.subscribed.add(type);
    this.subscribing.delete(type);
    for (const listener of this.listeners) if (listener.type === type) listener.onStatus("connected");
    if (!this.current(generation)) return;
    const needed = [...this.listeners].every(listener => this.subscribed.has(listener.type));
    if (needed) {
      clearTimeout(this.handshakeTimer);
      clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => { this.failures = 0; }, 60_000);
    }
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    this.abort = new AbortController();
    try {
      await this.refreshSubscribers(generation);
      if (!this.current(generation)) return;
      this.handshakeTimer = setTimeout(() => {
        if (this.current(generation)) this.fail(new Error("치지직 채팅 연결 응답이 없습니다."));
      }, 20_000);
      const data = record(await authRequest("/api/chzzk/session", { signal: this.abort.signal }));
      if (!this.current(generation)) return;
      if (data?.channelId !== this.channelId) throw new AuthRequestError(403, "로그인한 채널의 채팅만 연결할 수 있습니다.");
      const socket = new WebSocket(officialWebSocketUrl(data.url));
      this.socket = socket;
      this.lastSeenAt = Date.now();
      const current = () => this.current(generation) && this.socket === socket;
      socket.onclose = socket.onerror = () => {
        if (current()) this.fail(new Error("치지직 채팅 연결이 끊어졌습니다."));
      };
      socket.onmessage = event => {
        if (!current() || typeof event.data !== "string" || event.data.length > MAX_FRAME_SIZE) return;
        this.lastSeenAt = Date.now();
        const packet = event.data;
        try {
          if (packet.startsWith("0")) {
            const handshake = parsedRecord(packet.slice(1));
            if (!handshake) return;
            const interval = typeof handshake.pingInterval === "number" ? Math.max(1000, Math.min(60_000, handshake.pingInterval)) : 25_000;
            const timeout = typeof handshake.pingTimeout === "number" ? Math.max(1000, Math.min(60_000, handshake.pingTimeout)) : 20_000;
            clearInterval(this.heartbeat);
            this.heartbeat = setInterval(() => {
              if (!current()) return;
              if (Date.now() - this.lastSeenAt > interval + timeout + 10_000) {
                this.fail(new Error("치지직 채팅 응답이 없습니다."));
              } else if (socket.readyState === WebSocket.OPEN) socket.send("2");
            }, interval);
          } else if (packet === "2") socket.send("3");
          else if (packet === "1" || packet === "41") this.fail(new Error("치지직 채팅 연결이 종료되었습니다."));
          else if (packet.startsWith("42")) {
            const event: unknown = JSON.parse(packet.slice(2));
            if (!Array.isArray(event) || event.length < 2) return;
            const [name, payload] = event;
            const row = parsedRecord(payload);
            if (name === "SYSTEM") {
              if (row?.type === "connected") {
                const key = record(row.data)?.sessionKey;
                if (!text(key, 512)) return;
                this.sessionKey = key;
                for (const type of new Set([...this.listeners].map(listener => listener.type))) void this.subscribe(type, generation);
              } else if (row?.type === "revoked") {
                this.fail(new AuthRequestError(401, "치지직 채팅 권한이 해제되었습니다. 다시 로그인해 주세요."));
              } else if (row?.type === "subscribed") {
                const subscription = record(row.data);
                const type = subscription?.eventType === "CHAT" ? "chat" : subscription?.eventType === "DONATION" ? "donation" : null;
                if (type && subscription?.channelId === this.channelId && this.subscribing.has(type)) this.ready(type, generation);
              } else if (row?.type === "unsubscribed") {
                const subscription = record(row.data);
                const type = subscription?.eventType === "CHAT" ? "chat" : subscription?.eventType === "DONATION" ? "donation" : null;
                if (type && subscription?.channelId === this.channelId && this.subscribed.has(type)) {
                  this.fail(new Error("치지직 채팅 구독이 종료되었습니다."));
                }
              }
            } else if (name === "CHAT" || name === "DONATION") {
              const type = name === "CHAT" ? "chat" : "donation";
              if (!this.subscribed.has(type)) return;
              const message = parseOfficialMessage(payload, this.channelId, this.subscribers, type);
              if (!message || (message.key && this.seen.has(message.key))) return;
              if (message.key) {
                this.seen.add(message.key);
                if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!);
              }
              for (const listener of this.listeners) {
                if (!current()) break;
                if (listener.type === type) listener.onMessage(message.viewer, message.message, message.payAmount);
              }
            }
          }
        } catch { /* Malformed provider frames never enter a draw or vote. */ }
      };
      this.subscriberTimer = setInterval(() => {
        void this.refreshSubscribers(generation).catch(error => { if (current()) this.fail(error); });
      }, SUBSCRIBER_REFRESH_MS);
    } catch (error) {
      if (this.current(generation)) this.fail(error);
    }
  }
}
