import { afterEach, describe, expect, it, vi } from "vitest";
import { createProxyHandler } from "../functions/_shared/proxy";

afterEach(() => vi.unstubAllGlobals());

describe("public API proxy", () => {
  it("preserves public lookups without forwarding login credentials", async () => {
    const upstream = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ code: 200 }));
    vi.stubGlobal("fetch", upstream);
    const response = await createProxyHandler("https://api.chzzk.naver.com")({
      request: new Request("https://vote.example/api/proxy/chzzkBase/service/v1/channels/test?detail=true", {
        headers: { cookie: "draw_session=private", authorization: "Bearer private", accept: "application/json" },
      }),
      params: { path: ["service", "v1", "channels", "test"] },
    });
    expect(response.status).toBe(200);
    const [url, init] = upstream.mock.calls[0];
    expect(String(url)).toBe("https://api.chzzk.naver.com/service/v1/channels/test?detail=true");
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("accept")).toBe("application/json");
  });
});
