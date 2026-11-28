import { DurableObject } from "cloudflare:workers";
import { AuthStoreCore, type AuthPersistence, type PersistentAuthState } from "./store";
import type { AuthStoreCredentials, AuthStoreSessionInput } from "../shared/auth-store";

export class LotteryAuthStore extends DurableObject<AuthWorkerEnv> {
  private core: AuthStoreCore;

  constructor(ctx: DurableObjectState, env: AuthWorkerEnv) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS browser_auth (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)");
    const persistence: AuthPersistence = {
      read: () => {
        const row = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM browser_auth WHERE id = 1").toArray()[0];
        return row ? JSON.parse(row.value) as PersistentAuthState : null;
      },
      write: value => {
        if (value) ctx.storage.sql.exec("INSERT OR REPLACE INTO browser_auth (id, value) VALUES (1, ?)", JSON.stringify(value));
        else ctx.storage.sql.exec("DELETE FROM browser_auth WHERE id = 1");
      },
      setAlarm: async at => { await ctx.storage.setAlarm(at); },
      deleteAlarm: () => ctx.storage.deleteAlarm(),
    };
    this.core = new AuthStoreCore(persistence);
  }

  startFlow(state: string, expiresAt: number, origin: string) { return this.core.startFlow(state, expiresAt, origin); }
  consumeFlow(state: string, origin: string) { return this.core.consumeFlow(state, origin); }
  commitSession(claimId: string, session: AuthStoreSessionInput, encryptionKey: string) { return this.core.commitSession(claimId, session, encryptionKey); }
  getSession() { return this.core.getSession(); }
  getAccessToken(credentials: AuthStoreCredentials, forceRefresh = false, rejectedAccessToken?: string) { return this.core.getAccessToken(credentials, forceRefresh, rejectedAccessToken); }
  revoke(encryptionKey: string) { return this.core.revoke(encryptionKey); }
  alarm() { return this.core.alarm(); }
}

// The store is available solely through the authenticated Pages binding; it has no public HTTP API.
export default { fetch: () => new Response("Not found", { status: 404 }) } satisfies ExportedHandler<AuthWorkerEnv>;
