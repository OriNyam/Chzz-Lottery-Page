import { expect, it } from "vitest";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, type V4MiniflareOptions } from "miniflare";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

// This driver exists only inside the local workerd test runtime; production exports no HTTP API.
const driver = `export default { async fetch(request, env) {
  const input = await request.json();
  const store = env.AUTH_STORE.getByName(input.name);
  let result;
  switch (input.action) {
    case 'start': result = await store.startFlow(input.state, input.expiresAt, input.origin); break;
    case 'consume': result = await store.consumeFlow(input.state, input.origin); break;
    case 'commit': result = await store.commitSession(input.claimId, input.session, input.key); break;
    case 'session': result = await store.getSession(); break;
    case 'access': result = await store.getAccessToken(input.credentials); break;
    case 'revoke': result = await store.revoke(input.key); break;
    default: return new Response('unsupported test action', { status: 400 });
  }
  return Response.json(result === undefined ? null : result);
} };`;

async function files(directory: string): Promise<string[]> {
  const results: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) results.push(...await files(path));
    else results.push(path);
  }
  return results;
}

it("persists encrypted sessions in actual SQLite across runtime restarts and invokes the private DO through RPC", async () => {
  const artifactRoot = resolve(".wrangler");
  await mkdir(artifactRoot, { recursive: true });
  const persistence = await mkdtemp(join(artifactRoot, "auth-store-integration-"));
  const compiled = await build({ entryPoints: ["auth-worker/index.ts"], bundle: true, format: "esm", platform: "neutral",
    target: "es2022", external: ["cloudflare:workers"], write: false });
  const script = compiled.outputFiles[0].text;
  const options: V4MiniflareOptions = {
    durableObjectsPersist: persistence,
    workers: [
      { name: "driver", modules: true, compatibilityDate: "2026-11-28", script: driver,
        durableObjects: { AUTH_STORE: { className: "LotteryAuthStore", scriptName: "auth-store", useSQLite: true } } },
      { name: "auth-store", modules: true, compatibilityDate: "2026-11-28", script,
        durableObjects: { AUTH_STORE: { className: "LotteryAuthStore", useSQLite: true } } },
    ],
  };
  const runtimeOptions = { ...convertV4MiniflareOptions(options), resourcePersistencePath: persistence };
  let runtime: Miniflare | null = new Miniflare(runtimeOptions);
  const call = async (body: Record<string, unknown>): Promise<unknown> => {
    const response = await runtime!.dispatchFetch("https://test.invalid/", { method: "POST", body: JSON.stringify({ name: "hashed-browser-a", ...body }) });
    if (response.status !== 200) throw new Error(`Local workerd RPC failed: ${(await response.text()).slice(0, 2000)}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  const key = "integration-only-encryption-key-with-32-characters";
  const origin = "https://vote.example";
  const state = "a".repeat(43);
  try {
    const worker = await runtime.getWorker("auth-store");
    expect((await worker.fetch("https://auth-store.invalid/")).status).toBe(404);
    await call({ action: "start", state, expiresAt: Date.now() + 600_000, origin });
    const claim = await call({ action: "consume", state, origin }) as { claimId: string };
    expect(await call({ action: "consume", state, origin })).toBeNull();
    expect(await call({ action: "commit", claimId: claim.claimId, key, session: {
      channel: { channelId: "a".repeat(32), channelName: "통합 테스트", channelImageUrl: "", followerCount: 1, verifiedMark: false },
      origin, expiresAt: Date.now() + 86_400_000,
      tokens: { accessToken: "integration-access-secret", refreshToken: "integration-refresh-secret", accessExpiresAt: Date.now() + 86_400_000 },
    } })).toBe(true);
    const session = await call({ action: "session" });
    expect(session).toMatchObject({ origin, channel: { channelName: "통합 테스트" } });
    expect(JSON.stringify(session)).not.toContain("secret");
    expect(await call({ action: "session", name: "hashed-browser-b" })).toBeNull();
    await runtime.dispose();
    runtime = null;
    const persisted = await files(persistence);
    expect(persisted.some(path => path.endsWith(".sqlite"))).toBe(true);
    for (const path of persisted) {
      const data = await readFile(path);
      expect(data.includes(Buffer.from("integration-access-secret"))).toBe(false);
      expect(data.includes(Buffer.from("integration-refresh-secret"))).toBe(false);
    }
    runtime = new Miniflare(runtimeOptions);
    expect(await call({ action: "session" })).toEqual(session);
    expect(await call({ action: "access", credentials: { clientId: "test", clientSecret: "test", encryptionKey: key } }))
      .toMatchObject({ accessToken: "integration-access-secret", origin });
    await call({ action: "revoke", key });
    expect(await call({ action: "session" })).toBeNull();
    expect(await call({ action: "access", credentials: { clientId: "test", clientSecret: "test", encryptionKey: key } })).toBeNull();
  } finally {
    await runtime?.dispose();
    const target = resolve(persistence);
    if (!target.startsWith(`${artifactRoot}${sep}`)) throw new Error("Unexpected integration artifact path");
    await rm(target, { recursive: true, force: true });
  }
}, 30_000);
