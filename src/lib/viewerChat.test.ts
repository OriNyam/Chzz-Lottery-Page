import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Viewer } from "../types";
import type { ChatConnection } from "./chat";

const mocks = vi.hoisted(() => ({
  connectChat: vi.fn(),
  speakMessage: vi.fn(),
  stopSpeaking: vi.fn(),
}));
vi.mock("./chat", () => ({ connectChat: mocks.connectChat }));
vi.mock("./speech", () => ({
  speakMessage: mocks.speakMessage,
  stopSpeaking: mocks.stopSpeaking,
}));

import { watchViewerChat } from "./viewerChat";

let onChat: (viewer: Viewer, message: string) => void;
let onConnectionStatus: (status: "connected" | "error") => void;
let resolveConnection: (connection: ChatConnection) => void;
let rejectConnection: (error: Error) => void;
const viewer: Viewer = { userIdHash: "selected", nickname: "같은 닉네임", badges: [], subscribe: false };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.speakMessage.mockResolvedValue(undefined);
  mocks.connectChat.mockImplementation((_channelId, chat, status) => {
    onChat = chat;
    onConnectionStatus = status;
    return new Promise<ChatConnection>((resolve, reject) => {
      resolveConnection = resolve;
      rejectConnection = reject;
    });
  });
});

function watch(ttsEnabled = false) {
  const onMessage = vi.fn();
  const onStatus = vi.fn();
  const close = watchViewerChat({
    channelId: "channel",
    userIdHash: viewer.userIdHash,
    ttsEnabled,
    onMessage,
    onStatus,
  });
  return { close, onMessage, onStatus };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("selected viewer chat", () => {
  it("filters by user identity even when another viewer has the same nickname", () => {
    const { close, onMessage, onStatus } = watch();
    expect(mocks.connectChat).toHaveBeenCalledWith("channel", expect.any(Function), expect.any(Function));
    expect(onStatus).toHaveBeenCalledWith("connecting");
    onConnectionStatus("connected");
    onChat({ ...viewer, userIdHash: "other" }, "다른 시청자 메시지");
    onChat(viewer, "선택한 시청자 메시지");
    expect(onMessage.mock.calls).toEqual([["선택한 시청자 메시지"]]);
    expect(onStatus).toHaveBeenLastCalledWith("connected");
    expect(mocks.speakMessage).not.toHaveBeenCalled();
    close();
  });

  it("only speaks selected viewer messages when TTS is enabled", () => {
    const { close } = watch(true);
    onChat({ ...viewer, userIdHash: "other" }, "다른 메시지");
    onChat(viewer, "읽을 메시지");
    expect(mocks.speakMessage).toHaveBeenCalledExactlyOnceWith("읽을 메시지", expect.any(AbortSignal));
    const signal = mocks.speakMessage.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    close();
    expect(signal.aborted).toBe(true);
    expect(mocks.stopSpeaking).toHaveBeenCalledOnce();
  });

  it("disconnects an established session and ignores messages and status after close", async () => {
    const { close, onMessage, onStatus } = watch();
    const disconnect = vi.fn();
    resolveConnection({ disconnect });
    await settle();
    close();
    onChat(viewer, "늦은 메시지");
    onConnectionStatus("error");
    expect(disconnect).toHaveBeenCalledOnce();
    expect(onMessage).not.toHaveBeenCalled();
    expect(onStatus.mock.calls).toEqual([["connecting"]]);
  });

  it("disconnects a connection that finishes after the popup was closed", async () => {
    const { close, onMessage, onStatus } = watch(true);
    close();
    onChat(viewer, "늦은 메시지");
    onConnectionStatus("connected");
    const disconnect = vi.fn();
    resolveConnection({ disconnect });
    await settle();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(onMessage).not.toHaveBeenCalled();
    expect(mocks.speakMessage).not.toHaveBeenCalled();
    expect(onStatus.mock.calls).toEqual([["connecting"]]);
  });

  it("reports connection failure only while the popup is active", async () => {
    const first = watch();
    rejectConnection(new Error("연결 실패"));
    await settle();
    expect(first.onStatus).toHaveBeenLastCalledWith("error");
    first.close();

    const second = watch();
    second.close();
    rejectConnection(new Error("늦은 연결 실패"));
    await settle();
    expect(second.onStatus.mock.calls).toEqual([["connecting"]]);
  });
});
