import type { Channel } from "../src/types";

/** This contract is only used by Pages-to-Durable-Object RPC, never by the browser. */
export interface AuthStoreCredentials {
  clientId: string;
  clientSecret: string;
  encryptionKey: string;
}

export interface StoredTokenPair {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
}

export interface AuthStoreSession {
  channel: Channel;
  origin: string;
  expiresAt: number;
  /** Public change marker; this value cannot locate or authorize a session. */
  sessionVersion: string;
}

export interface AuthStoreSessionInput extends Omit<AuthStoreSession, "sessionVersion"> {
  tokens: StoredTokenPair;
}

export interface AuthStoreAccess {
  accessToken: string;
  channel: Channel;
  origin: string;
  sessionVersion: string;
}

export interface AuthStoreStub {
  startFlow(state: string, expiresAt: number, origin: string): Promise<void>;
  consumeFlow(state: string, origin: string): Promise<{ claimId: string } | null>;
  commitSession(claimId: string, session: AuthStoreSessionInput, encryptionKey: string): Promise<boolean>;
  getSession(): Promise<AuthStoreSession | null>;
  getAccessToken(credentials: AuthStoreCredentials, forceRefresh?: boolean, rejectedAccessToken?: string): Promise<AuthStoreAccess | null>;
  revoke(encryptionKey: string): Promise<{ refreshToken: string } | null>;
}

export interface AuthStoreNamespace {
  getByName(name: string): AuthStoreStub;
}
