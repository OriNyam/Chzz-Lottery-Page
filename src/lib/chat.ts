import { ChzzkChat, type DonationEvent, type Profile } from "chzzk";
import type { Viewer } from "../types";
import { OfficialChatHub, type ConnectionStatus } from "./officialChat";

let authenticatedChannelId: string | null = null;
let officialHub: OfficialChatHub | null = null;
const legacyConnections = new Set<() => void>();

export function getChatConnectionFailureMessage(error: unknown): string {
  if (authenticatedChannelId !== null) {
    return error instanceof Error && error.message
      ? error.message
      : "공식 채팅 연결에 실패했습니다. 로그인 상태와 API 권한을 확인해주세요.";
  }
  return "채팅 연결에 실패했습니다. 연령제한, 지역제한 상태인지 확인해주세요.";
}

export function configureChatAuth(channelId: string | null): void {
  if (authenticatedChannelId === channelId) return;
  officialHub?.stop();
  officialHub = null;
  for (const disconnect of legacyConnections) disconnect();
  authenticatedChannelId = channelId;
}

function trackLegacyClient(client: ChzzkChat) {
  let active = true;
  const disconnect = () => {
    if (!active) return;
    active = false;
    legacyConnections.delete(disconnect);
    client.disconnect();
  };
  legacyConnections.add(disconnect);
  return { isActive: () => active, disconnect };
}

function officialConnection(
  channelId: string,
  type: "chat" | "donation",
  onMessage: (viewer: Viewer, message: string, payAmount: number) => void,
  onStatus: ConnectionStatus,
): ChatConnection {
  if (channelId !== authenticatedChannelId) {
    throw new Error("로그인한 채널의 채팅만 연결할 수 있습니다.");
  }
  if (!officialHub) {
    const hub = new OfficialChatHub(channelId, () => {
      if (officialHub === hub) officialHub = null;
    });
    officialHub = hub;
  }
  return officialHub.listen(type, onMessage, onStatus);
}

const BASE_URLS = {
  chzzkBaseUrl: "/api/proxy/chzzkBase",
  gameBaseUrl: "/api/proxy/gameBase",
};

function profileToViewer(profile: Profile): Viewer {
  const badges: string[] = [];

  if (profile.badge?.imageUrl) badges.push(profile.badge.imageUrl);
  if (profile.streamingProperty.subscription?.badge.imageUrl) {
    badges.push(profile.streamingProperty.subscription.badge.imageUrl);
  }
  for (const badge of profile.activityBadges ?? []) {
    if (badge.imageUrl) badges.push(badge.imageUrl);
  }

  return {
    userIdHash: profile.userIdHash,
    nickname: profile.nickname,
    badges,
    subscribe: Boolean(profile.streamingProperty.subscription),
  };
}

function anonymousDonationViewer(donation: DonationEvent): Viewer {
  return {
    userIdHash: `anonymous-donation-${donation.time}`,
    nickname: donation.extras.nickname ?? "익명 후원자",
    badges: [],
    subscribe: false,
  };
}

function safeJsonParse(value: unknown): unknown {
  if (typeof value !== "string") return value;

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function rawProfileToViewer(
  profile: unknown,
  fallbackNickname = "익명 후원자",
  fallbackUserId = fallbackNickname
): Viewer {
  const parsed = safeJsonParse(profile) as Partial<Profile> | null;

  if (parsed?.userIdHash && parsed.nickname && parsed.streamingProperty) {
    return profileToViewer(parsed as Profile);
  }

  return {
    userIdHash: `anonymous-donation-${fallbackUserId}`,
    nickname: fallbackNickname,
    badges: [],
    subscribe: false,
  };
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/[^\d.-]/g, ""));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function rawDonationKey(
  viewer: Viewer,
  message: string,
  payAmount: number,
  time: unknown
): string {
  return `${time ?? ""}:${viewer.userIdHash}:${payAmount}:${message}`;
}

function extractRawDonation(raw: unknown) {
  const payload = raw as {
    cmd?: number;
    bdy?: unknown;
  };
  const body = payload.bdy as
    | {
        messageList?: unknown[];
      }
    | unknown[]
    | undefined;
  const messages = Array.isArray(body)
    ? body
    : Array.isArray(body?.messageList)
      ? body.messageList
      : body
        ? [body]
        : [];

  for (const messageBody of messages) {
    const chat = messageBody as Record<string, unknown>;
    const extras = safeJsonParse(chat.extras) as Record<string, unknown> | null;
    const messageType = chat.msgTypeCode ?? chat.messageTypeCode;
    const isDonation =
      payload.cmd === 93102 ||
      messageType === 10 ||
      messageType === "10" ||
      Boolean(extras?.donationType);

    if (!isDonation) continue;

    const payAmount = toNumber(
      extras?.payAmount ?? chat.payAmount ?? chat.pay_amount
    );
    const nickname =
      typeof extras?.nickname === "string" && extras.nickname.trim()
        ? extras.nickname
        : "익명 후원자";
    const time = chat.msgTime ?? chat.messageTime;
    const viewer = rawProfileToViewer(chat.profile, nickname, String(time ?? nickname));
    const donationMessage =
      String(chat.msg ?? chat.content ?? extras?.message ?? "").trim();

    return {
      viewer,
      message: donationMessage,
      payAmount,
      key: rawDonationKey(
        viewer,
        donationMessage,
        payAmount,
        time
      ),
    };
  }

  return null;
}

export interface ChatConnection {
  disconnect: () => void;
}

export async function connectChat(
  channelId: string,
  onChat: (viewer: Viewer, message: string) => void,
  onStatus: ConnectionStatus
): Promise<ChatConnection> {
  if (authenticatedChannelId !== null) {
    return officialConnection(channelId, "chat", onChat, onStatus);
  }
  const client = new ChzzkChat({
    channelId,
    pollInterval: 30_000,
    baseUrls: BASE_URLS,
  });
  const tracked = trackLegacyClient(client);

  client.on("connect", () => { if (tracked.isActive()) onStatus("connected"); });
  client.on("chat", (chat) =>
    { if (tracked.isActive()) onChat(profileToViewer(chat.profile), chat.message); }
  );

  try {
    await client.connect();
  } catch {
    if (tracked.isActive()) onStatus("error");
    tracked.disconnect();
    throw new Error("치지직 채팅 연결에 실패했습니다.");
  }
  if (!tracked.isActive()) {
    client.disconnect();
    throw new Error("로그인 상태가 변경되었습니다. 다시 연결해 주세요.");
  }

  return {
    disconnect: tracked.disconnect,
  };
}

export async function connectDonation(
  channelId: string,
  onDonation: (viewer: Viewer, message: string, payAmount: number) => void,
  onStatus: ConnectionStatus
): Promise<ChatConnection> {
  if (authenticatedChannelId !== null) {
    return officialConnection(channelId, "donation", onDonation, onStatus);
  }
  const client = new ChzzkChat({
    channelId,
    pollInterval: 30_000,
    baseUrls: BASE_URLS,
  });
  const tracked = trackLegacyClient(client);
  const handledDonationKeys = new Set<string>();

  function handleDonation(viewer: Viewer, message: string, payAmount: number, key: string) {
    if (!tracked.isActive()) return;
    if (handledDonationKeys.has(key)) return;
    handledDonationKeys.add(key);
    onDonation(viewer, message, payAmount);
  }

  client.on("connect", () => { if (tracked.isActive()) onStatus("connected"); });
  client.on("donation", (donation) => {
    const viewer = donation.profile
      ? profileToViewer(donation.profile)
      : anonymousDonationViewer(donation);

    handleDonation(
      viewer,
      donation.message,
      donation.extras.payAmount,
      rawDonationKey(
        viewer,
        donation.message,
        donation.extras.payAmount,
        donation.time
      )
    );
  });
  client.on("raw", (raw) => {
    const donation = extractRawDonation(raw);
    if (!donation) return;

    handleDonation(
      donation.viewer,
      donation.message,
      donation.payAmount,
      donation.key
    );
  });

  try {
    await client.connect();
  } catch {
    if (tracked.isActive()) onStatus("error");
    tracked.disconnect();
    throw new Error("치지직 후원 메시지 연결에 실패했습니다.");
  }
  if (!tracked.isActive()) {
    client.disconnect();
    throw new Error("로그인 상태가 변경되었습니다. 다시 연결해 주세요.");
  }

  return {
    disconnect: tracked.disconnect,
  };
}
