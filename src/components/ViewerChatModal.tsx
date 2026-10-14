import { useEffect, useId, useRef, useState } from "react";
import { watchViewerChat, type ViewerChatStatus } from "../lib/viewerChat";
import type { Viewer } from "../types";
import { ViewerChip } from "./ViewerChip";

export function ViewerChatModal({
  channelId,
  viewer,
  ttsEnabled,
  onClose,
}: {
  channelId: string;
  viewer: Viewer;
  ttsEnabled: boolean;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const [messages, setMessages] = useState<string[]>([]);
  const [status, setStatus] = useState<ViewerChatStatus>("connecting");
  const statusLabels: Record<ViewerChatStatus, string> = {
    connecting: "연결 중",
    connected: "채팅 연결됨",
    error: "연결 오류",
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    setMessages([]);
    return watchViewerChat({
      channelId,
      userIdHash: viewer.userIdHash,
      ttsEnabled,
      onMessage: (message) => setMessages((current) => [...current.slice(-199), message]),
      onStatus: setStatus,
    });
  }, [channelId, viewer.userIdHash, ttsEnabled]);

  useEffect(() => {
    const list = messagesRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages]);

  return (
    <dialog
      ref={dialogRef}
      className="slot-modal complete viewer-chat-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="winner">
        <ViewerChip viewer={viewer} className="winner-viewer-chip" />
        <div className="winner-chat">
          <div className="winner-chat-title">
            <strong id={titleId}>시청자 채팅</strong>
            <span className={`status ${status}`}>{statusLabels[status]}</span>
          </div>
          <div className="winner-chat-messages" ref={messagesRef}>
            {messages.length === 0 ? (
              <p className="small muted">채팅 대기 중입니다.</p>
            ) : (
              messages.map((message, index) => (
                <p className="chat-balloon" key={index}>{message}</p>
              ))
            )}
          </div>
        </div>
        <button className="primary large" type="button" onClick={onClose} autoFocus>
          닫기
        </button>
      </div>
    </dialog>
  );
}
