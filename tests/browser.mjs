// Optional browser acceptance test of the browser binding: IndexedDB store,
// Web Locks, remembered sessions and the relay WebSocket in Firefox.
// OLYMP_PLAYWRIGHT may identify an installed Playwright module, for example
// ../theadoc-desktop/node_modules/playwright/index.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import { service } from "./harness.js";

const { firefox } = await import(process.env.OLYMP_PLAYWRIGHT || "playwright");
const data = await mkdtemp(join(tmpdir(), "olymp-browser-"));
const cleanup = [];
const t = { after: (f) => cleanup.push(f) };
const { origin } = await service(t, data);
const browser = await firefox.launch({ headless: true, timeout: 15000 });
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };

// Each context has its own IndexedDB, like a separate device.
async function device() {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error(e));
  await page.route(origin + "/sdk/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice("/sdk/".length);
    await route.fulfill({
      contentType: types[extname(path)],
      body: await readFile(new URL("../web/" + path, import.meta.url)),
    });
  });
  await page.goto(origin + "/");
  return page;
}
const open = `
  const sdk = await import("/sdk/client.js");
  const { remembered, browserStore } = await import("/sdk/browser.js");
  const session = await remembered.read();
  const replica = session && new sdk.Replica(session, browserStore(session));
`;

try {
  const desktop = await device(),
    phone = await device();
  const signIn = (page, device, signup) =>
    page.evaluate(
      async ([device, signup]) => {
        const { signIn } = await import("/sdk/client.js");
        const { remembered } = await import("/sdk/browser.js");
        const session = await signIn("", {
          name: "browser-user",
          password: "browser passphrase",
          device,
          signup,
        });
        await remembered.save(session);
      },
      [device, signup],
    );
  await signIn(desktop, "Firefox desktop", true);
  await signIn(phone, "Firefox phone", false);
  await desktop.evaluate(`(async () => {${open}
    await replica.put("unrendered", { kind: "app.future" }, [new Uint8Array([4, 9, 17])]);
    replica.start();
    window.replica = replica;
  })()`);
  const peers = await phone.evaluate(`(async () => {${open}
    replica.start();
    return replica.sync();
  })()`);
  assert.equal(peers, 1);
  assert.equal(await desktop.evaluate("window.replica.sync()"), 1);

  // The phone's copy survives a reload and reads offline from IndexedDB.
  await phone.reload();
  const local = await phone.evaluate(`(async () => {${open}
    const [record] = await replica.records();
    return [record.value, Array.from(await replica.attachment(record.files[0])), replica.status];
  })()`);
  assert.deepEqual(local, [{ kind: "app.future" }, [4, 9, 17], "Not syncing"]);

  const listed = await desktop.evaluate(`(async () => {${open}
    return (await sdk.devices(session)).map((d) => [d.device, d.current, d.online]);
  })()`);
  assert.deepEqual(listed, [
    ["Firefox desktop", true, true],
    ["Firefox phone", false, false],
  ]);

  // Sign out clears the remembered session; the old token no longer works.
  await desktop.evaluate(`(async () => {${open}
    window.replica.close();
    await sdk.logout(session);
    await remembered.clear(session);
  })()`);
  assert.equal(await desktop.evaluate(`(async () => {${open} return session ?? null; })()`), null);
  console.log(
    "Firefox " +
      browser.version() +
      ": sign-up, relay sync between two browser profiles, durable IndexedDB records and bytes, device list and sign-out passed.",
  );
} finally {
  await browser.close();
  for (const f of cleanup) await f();
  await rm(data, { recursive: true, force: true });
}
