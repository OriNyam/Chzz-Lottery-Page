import { connectChat, type ChatConnection } from "./chat";
import { speakMessage, stopSpeaking } from "./speech";

export type ViewerChatStatus = "connecting" | "connected" | "error";

export function watchViewerChat({
  channelId,
  userIdHash,
  ttsEnabled,
  onMessage,
  onStatus,
}: {
  channelId: string;
  userIdHash: string;
  ttsEnabled: boolean;
  onMessage: (message: string) => void;
  onStatus: (status: ViewerChatStatus) => void;
}): () => void {
  let active = true;
  let connection: ChatConnection | null = null;
  const speechController = new AbortController();
  onStatus("connecting");

  void connectChat(
    channelId,
    (viewer, message) => {
      if (!active || viewer.userIdHash !== userIdHash) return;
      onMessage(message);
      if (ttsEnabled) void speakMessage(message, speechController.signal).catch(() => undefined);
    },
    (status) => {
      if (active) onStatus(status);
    }
  )
    .then((nextConnection) => {
      if (!active) {
        nextConnection.disconnect();
        return;
      }
      connection = nextConnection;
    })
    .catch(() => {
      if (active) onStatus("error");
    });

  return () => {
    active = false;
    speechController.abort();
    connection?.disconnect();
    stopSpeaking();
  };
}
