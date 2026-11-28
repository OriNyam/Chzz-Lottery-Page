import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ clients: [] as Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; handlers: Map<string, (data?: unknown) => void> }> }));
vi.mock("chzzk", () => ({
  ChzzkChat: class {
    connect = vi.fn(async () => undefined);
    disconnect = vi.fn();
    handlers = new Map<string, (data?: unknown) => void>();
    constructor() { mocks.clients.push(this); }
    on(type: string, handler: (data?: unknown) => void) { this.handlers.set(type, handler); }
  },
}));
import { configureChatAuth, connectChat, connectDonation } from "./chat";

const CHANNEL = "a".repeat(32);
beforeEach(() => { configureChatAuth(null); mocks.clients.length = 0; });
afterEach(() => { configureChatAuth(CHANNEL); configureChatAuth(null); vi.unstubAllGlobals(); });

describe("authenticated source selection", () => {
  it("preserves guest crawler message identity, subscriber flag and donation source", async () => {
    const onChat = vi.fn();
    const onStatus = vi.fn();
    const chat = await connectChat(CHANNEL, onChat, onStatus);
    const client = mocks.clients[0];
    client.handlers.get("connect")?.();
    client.handlers.get("chat")?.({ profile: { userIdHash: "legacy-id", nickname: "기존 시청자", streamingProperty: { subscription: { badge: { imageUrl: "https://example.test/sub.png" } } } }, message: "기존 채팅" });
    expect(onStatus).toHaveBeenCalledWith("connected");
    expect(onChat).toHaveBeenCalledWith({ userIdHash: "legacy-id", nickname: "기존 시청자", badges: ["https://example.test/sub.png"], subscribe: true }, "기존 채팅");
    const donation = await connectDonation(CHANNEL, vi.fn(), vi.fn());
    expect(mocks.clients).toHaveLength(2);
    chat.disconnect(); donation.disconnect();
  });

  it("rejects another channel while logged in without creating a crawler", async () => {
    configureChatAuth(CHANNEL);
    await expect(connectChat("b".repeat(32), vi.fn(), vi.fn())).rejects.toThrow("로그인한 채널");
    expect(mocks.clients).toHaveLength(0);
  });

  it("stops a pending guest crawler when the account changes and suppresses late callbacks", async () => {
    const status = vi.fn();
    const pending = connectChat(CHANNEL, vi.fn(), status);
    const client = mocks.clients[0];
    configureChatAuth(CHANNEL);
    const rejected = expect(pending).rejects.toThrow("로그인 상태가 변경");
    client.handlers.get("connect")?.();
    await rejected;
    expect(status).not.toHaveBeenCalled();
    expect(client.disconnect).toHaveBeenCalled();
  });
});
