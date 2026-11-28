import { randomUUID } from "node:crypto";
import { writeFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer } from "vite";
import { expect, it } from "vitest";

it("blocks local Pages secret files through both Vite file routes", async () => {
  const root = resolve(import.meta.dirname, "..");
  const fileName = `.dev.vars.security-test-${randomUUID()}`;
  const filePath = resolve(root, fileName);
  const marker = `harmless-security-test-${randomUUID()}`;
  await writeFile(filePath, marker, "utf8");
  const server = await createServer({
    root,
    configFile: resolve(root, "vite.config.ts"),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, open: false },
  });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    for (const path of [`/${fileName}`, `/@fs/${filePath.replaceAll("\\", "/")}`]) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(marker);
    }
  } finally {
    await server.close();
    await unlink(filePath);
  }
}, 15_000);
