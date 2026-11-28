import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OfficialChatHub, officialWebSocketUrl, parseOfficialMessage } from "./officialChat";
import { selectEligibleViewers } from "./draw";

const CHANNEL = "a".repeat(32);
const SUBSCRIBER = "b".repeat(32);
class MockSocket {
  static OPEN = 1;
  static instances: MockSocket[] = [];
  readyState = 1;
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onclose: ((event: CloseEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  close = vi.fn(() => { this.readyState = 3; });
  send = vi.fn();
  constructor(readonly url: string) { MockSocket.instances.push(this); }
  receive(packet: string) { this.onmessage?.({ data: packet } as MessageEvent); }
  event(name: string, data: unknown) { this.receive(`42${JSON.stringify([name, JSON.stringify(data)])}`); }
}
const hubs: OfficialChatHub[] = [];
let fetchMock: ReturnType<typeof vi.fn>;
function hub() {
  const onEmpty = vi.fn();
  const value = new OfficialChatHub(CHANNEL, onEmpty);
  hubs.push(value);
  return { value, onEmpty };
}
function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}
async function settle() {
  for (let index = 0; index < 100; index++) await Promise.resolve();
}
async function subscribe(socket: MockSocket, type = "CHAT") {
  socket.event("SYSTEM", { type: "connected", data: { sessionKey: "official-session-key" } });
  await settle();
  socket.event("SYSTEM", { type: "subscribed", data: { eventType: type, channelId: CHANNEL } });
}
function chat(content = "!투표 1", senderChannelId = SUBSCRIBER) {
  return { channelId: CHANNEL, senderChannelId, profile: { nickname: "시청자", badges: [{ imageUrl: "https://example.com/badge.png" }] }, content, messageTime: 123 };
}

beforeEach(() => {
  vi.useFakeTimers();
  MockSocket.instances = [];
  vi.stubGlobal("WebSocket", MockSocket);
  fetchMock = vi.fn(async (path: string) => {
    if (path.startsWith("/api/chzzk/subscribers")) return json({ channelId: CHANNEL, subscriberChannelIds: [SUBSCRIBER], nextPage: null });
    if (path === "/api/chzzk/session") return json({ channelId: CHANNEL, url: "https://ssio08.nchat.naver.com?auth=opaque" });
    if (path === "/api/chzzk/subscribe") return json({ ok: true, channelId: CHANNEL });
    throw new Error(`Unexpected request ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.stop();
  await settle();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("official event mapping", () => {
  it("keeps sender identity, messages, subscriber filtering and valid badges", () => {
    const message = parseOfficialMessage(chat(), CHANNEL, new Set([SUBSCRIBER]));
    expect(message?.viewer).toEqual({ userIdHash: SUBSCRIBER, nickname: "시청자", badges: ["https://example.com/badge.png"], subscribe: true });
    expect(message?.message).toBe("!투표 1");
    expect(selectEligibleViewers([message!.viewer], [], { subscriberOnly: true, excludePreviousWinners: false })).toHaveLength(1);
    expect(parseOfficialMessage(chat(), CHANNEL, new Set())?.viewer.subscribe).toBe(false);
  });
  it("rejects wrong-channel, hidden and malformed messages without guessing subscription from badges", () => {
    expect(parseOfficialMessage({ ...chat(), channelId: "other" }, CHANNEL, new Set())).toBeNull();
    expect(parseOfficialMessage({ ...chat(), blind: true }, CHANNEL, new Set())).toBeNull();
    expect(parseOfficialMessage({ ...chat(), senderChannelId: "" }, CHANNEL, new Set())).toBeNull();
    expect(parseOfficialMessage({ ...chat(), profile: { nickname: "같은 닉네임", badges: [{ imageUrl: "javascript:alert(1)" }] } }, CHANNEL, new Set())?.viewer).toMatchObject({ badges: [], subscribe: false });
  });
  it("maps documented donation string amounts and donator identity", () => {
    const value = { channelId: CHANNEL, donationType: "CHAT", donatorChannelId: SUBSCRIBER, donatorNickname: "후원자", payAmount: "1000", donationText: "기존 후원 투표" };
    expect(parseOfficialMessage(value, CHANNEL, new Set([SUBSCRIBER]), "donation")).toMatchObject({ viewer: { userIdHash: SUBSCRIBER, nickname: "후원자", subscribe: true }, message: "기존 후원 투표", payAmount: 1000 });
  });
  it("only opens verified official EIO3 websocket hosts", () => {
    const url = new URL(officialWebSocketUrl("https://ssio08.nchat.naver.com?auth=opaque"));
    expect(url.protocol).toBe("wss:");
    expect(url.pathname).toBe("/socket.io/");
    expect(url.searchParams.get("EIO")).toBe("3");
    expect(url.searchParams.get("auth")).toBe("opaque");
    for (const value of ["https://nchat.naver.com.evil.test", "http://ssio08.nchat.naver.com", "https://user@ssio08.nchat.naver.com"]) {
      expect(() => officialWebSocketUrl(value)).toThrow();
    }
  });
});

describe("official shared connection", () => {
  it("shares upstream, waits for channel-matched subscription ack and closes after the final consumer", async () => {
    const { value, onEmpty } = hub();
    const firstMessage = vi.fn();
    const secondMessage = vi.fn();
    const firstStatus = vi.fn();
    const secondStatus = vi.fn();
    const first = value.listen("chat", firstMessage, firstStatus);
    const second = value.listen("chat", secondMessage, secondStatus);
    await settle();
    expect(MockSocket.instances).toHaveLength(1);
    const socket = MockSocket.instances[0];
    socket.event("SYSTEM", { type: "connected", data: { sessionKey: "official-session-key" } });
    await settle();
    expect(firstStatus).not.toHaveBeenCalled();
    socket.event("SYSTEM", { type: "subscribed", data: { eventType: "CHAT", channelId: "other" } });
    expect(firstStatus).not.toHaveBeenCalled();
    socket.event("SYSTEM", { type: "subscribed", data: { eventType: "CHAT", channelId: CHANNEL } });
    expect(firstStatus).toHaveBeenCalledExactlyOnceWith("connected");
    expect(secondStatus).toHaveBeenCalledExactlyOnceWith("connected");
    socket.event("CHAT", chat());
    socket.event("CHAT", chat());
    expect(firstMessage).toHaveBeenCalledOnce();
    expect(secondMessage).toHaveBeenCalledOnce();
    first.disconnect();
    expect(socket.close).not.toHaveBeenCalled();
    socket.event("CHAT", { ...chat("두번째 채팅"), messageTime: 124 });
    expect(firstMessage).toHaveBeenCalledOnce();
    expect(secondMessage).toHaveBeenCalledTimes(2);
    second.disconnect();
    second.disconnect();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(onEmpty).toHaveBeenCalledOnce();
  });

  it("cancels startup before a late subscriber response creates any socket", async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
    const { value } = hub();
    const onStatus = vi.fn();
    const listener = value.listen("chat", vi.fn(), onStatus);
    await settle();
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    listener.disconnect();
    expect(signal.aborted).toBe(true);
    resolve(json({ channelId: CHANNEL, subscriberChannelIds: [], nextPage: null }));
    await settle();
    expect(MockSocket.instances).toHaveLength(0);
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("loads every subscriber page before opening the session", async () => {
    fetchMock.mockImplementationOnce(async () => json({ channelId: CHANNEL, subscriberChannelIds: [], nextPage: 20 }));
    const { value } = hub();
    const onMessage = vi.fn();
    value.listen("chat", onMessage, vi.fn());
    await settle();
    expect(fetchMock.mock.calls.slice(0, 3).map(call => call[0])).toEqual(["/api/chzzk/subscribers?page=0", "/api/chzzk/subscribers?page=20", "/api/chzzk/session"]);
    await subscribe(MockSocket.instances[0]);
    MockSocket.instances[0].event("CHAT", chat());
    expect(onMessage.mock.calls[0][0].subscribe).toBe(true);
  });

  it("reports missing permission without silently opening a crawler or retrying authorization", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "구독자 목록 조회 권한이 필요합니다." }, 403));
    const { value } = hub();
    const onStatus = vi.fn();
    value.listen("chat", vi.fn(), onStatus);
    await settle();
    expect(onStatus).toHaveBeenCalledExactlyOnceWith("error", "구독자 목록 조회 권한이 필요합니다.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(MockSocket.instances).toHaveLength(0);
  });

  it("refreshes subscriber membership and reconnects after unsubscribed events", async () => {
    const { value } = hub();
    const onMessage = vi.fn();
    const onStatus = vi.fn();
    value.listen("chat", onMessage, onStatus);
    await settle();
    const socket = MockSocket.instances[0];
    await subscribe(socket);
    socket.receive('0{"pingInterval":25000,"pingTimeout":20000}');
    // Keep the provider alive through the subscriber refresh interval.
    socket.receive("3");
    await vi.advanceTimersByTimeAsync(50_000);
    socket.receive("3");
    fetchMock.mockResolvedValueOnce(json({ channelId: CHANNEL, subscriberChannelIds: [], nextPage: null }));
    await vi.advanceTimersByTimeAsync(10_000);
    socket.event("CHAT", chat());
    expect(onMessage.mock.calls[0][0].subscribe).toBe(false);
    socket.event("SYSTEM", { type: "unsubscribed", data: { eventType: "CHAT", channelId: CHANNEL } });
    expect(socket.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(MockSocket.instances).toHaveLength(2);
    expect(onStatus).toHaveBeenLastCalledWith("error", expect.stringContaining("재연결"));
  });
});
