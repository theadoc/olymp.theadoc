import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { png } from "./image.js";
import { disk, service } from "./harness.js";
import {
  signIn,
  request,
  Replica,
  adoptLocal,
  entries,
  devices,
  revokeDevice,
  deleteAccount,
  logout,
} from "../web/client.js";

const waitFor = async (check, what, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw Error("Timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const view = async (replica) =>
  Object.fromEntries(
    entries(await replica.records()).map(({ key, versions }) => [
      key,
      versions.map((v) => (v.deleted ? "<deleted>" : v.value)),
    ]),
  );

test("Olymp v2 relay sync, isolation and account management", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "olymp-relay-")),
    data = join(dir, "service");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { origin, logs } = await service(t, data);

  const landing = await fetch(origin + "/");
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /keeps no notes/);
  for (const gone of ["/client.js", "/ui.js", "/v1/base", "/v1/chunks/x"])
    assert.equal((await fetch(origin + gone)).status, 404, gone);

  const wasm = await readFile(new URL("../web/opaque/opaque_bg.wasm", import.meta.url));
  const roots = [];
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "importKey", (...args) => {
    if (args[0] === "raw" && args[2] === "HKDF" && args[1].length === 32)
      roots.push(Buffer.from(args[1]));
    return importKey(...args);
  });
  const name = "Replica.Proof",
    password = "secret-password-marker-7751";
  const login = (device, options) =>
    signIn(origin, { name, password, wasm, device, ...options });
  const a = await login("desktop", { signup: true }),
    b = await login("phone"),
    c = await login("laptop");
  await assert.rejects(login("wrong", { password: "incorrect" }));
  await assert.rejects(login("duplicate", { signup: true }), { status: 409 });
  const other = await login("other", { name: "another", signup: true });

  const replicas = [];
  const open = (session, store, options) => {
    const r = new Replica(session, store, options);
    replicas.push(r);
    return r;
  };
  t.after(() => replicas.forEach((r) => r.close()));

  // Signed-out work joins the account replica before it ever connects.
  const desktopStore = await disk(join(dir, "desktop"), a);
  const guest = {
    origin: "local:",
    account: { id: crypto.randomUUID() },
    key: await crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      "HKDF",
      false,
      ["deriveBits"],
    ),
  };
  const guestStore = await disk(join(dir, "desktop"), guest);
  const guestReplica = open(guest, guestStore);
  assert.equal(guestReplica.status, "Local workspace");
  assert.throws(() => guestReplica.start(), /Sign in to sync/);
  await assert.rejects(
    guestReplica.writeBatch(() => [
      { key: "skill", value: { kind: "skill" } },
      { key: "event", value: {}, attachments: ["invalid attachment"] },
    ]),
    /Expected attachment bytes/,
  );
  await guestReplica.put("local-note", "signed-out work", [Buffer.from("guest image")]);
  await adoptLocal({ session: guest, store: guestStore }, a, desktopStore);
  await adoptLocal({ session: guest, store: guestStore }, a, desktopStore);
  const otherStore = await disk(join(dir, "other"), other);
  await assert.rejects(adoptLocal({ session: guest, store: guestStore }, other, otherStore));

  // Alone on the relay: connected, nothing to sync with.
  const desktop = open(a, desktopStore);
  assert.equal(desktop.status, "Not syncing");
  await desktop.put("same", "before");
  await desktop.put("delete-edit", "before");
  await desktop.put("fields", { title: "initial", score: 0 });
  await desktop.put("removed", "before");
  desktop.start();
  assert.equal(await desktop.sync(), 0);
  assert.equal(desktop.status, "No other device online");

  // A second device receives everything while both are online, including attachments.
  const phoneStore = await disk(join(dir, "phone"), b);
  let phone = open(b, phoneStore);
  phone.start();
  assert.equal(await phone.sync(), 1);
  assert.equal(await desktop.sync(), 1);
  assert.equal(desktop.status, "In sync with 1 device");
  assert.deepEqual(await view(phone), await view(desktop));
  const local = entries(await phone.records()).find((r) => r.key === "local-note");
  assert.deepEqual(
    Buffer.from(await phone.attachment(local.versions[0].files[0])),
    Buffer.from("guest image"),
  );
  assert.deepEqual(
    desktop.peers().map((p) => [p.device, p.synced]),
    [["phone", true]],
  );

  // Live edits propagate while both are connected.
  let changes = 0;
  phone.addEventListener("change", () => changes++);
  await desktop.put("live", { text: "typed on desktop" });
  await desktop.sync();
  assert.deepEqual((await view(phone)).live, [{ text: "typed on desktop" }]);
  assert.ok(changes >= 1);

  // The phone goes offline. Both sides keep writing; concurrent changes reconcile later.
  phone.close();
  await waitFor(() => desktop.status === "No other device online", "phone leave");
  phone = open(b, phoneStore);
  await desktop.put("same", "desktop");
  await desktop.remove("delete-edit");
  await desktop.remove("removed");
  await desktop.put("fields", { title: "edited", score: 0 });
  await phone.put("fields", { title: "initial", score: 1 });
  await phone.put("same", "phone");
  await phone.put("delete-edit", "phone edit");
  await phone.put("event:unique-11", {
    kind: "unknown.education",
    value: "private-practice-marker",
  });
  const image = png(1024, 683),
    phoneImage = png(320, 240);
  await phone.put("photo/phone", { kind: "future.phone" }, [phoneImage]);
  await desktop.put("ref:algebra", { name: "algebra" });
  await phone.put("ref:algebra", { name: "algebra" });
  await desktop.put("inbox/photo", { kind: "unknown.inbox", title: "private-photo-marker" }, [image]);
  phone.start();
  await phone.sync();
  await desktop.sync();
  const merged = await view(desktop);
  assert.deepEqual(merged, await view(phone));
  assert.deepEqual(merged.fields, [{ title: "edited", score: 1 }]);
  assert.deepEqual(new Set(merged.same), new Set(["desktop", "phone"]));
  assert.deepEqual(new Set(merged["delete-edit"]), new Set(["<deleted>", "phone edit"]));
  assert.deepEqual(merged.removed, ["<deleted>"]);
  assert.deepEqual(merged["ref:algebra"], [{ name: "algebra" }]);
  assert.equal(merged["event:unique-11"][0].value, "private-practice-marker");
  const photo = entries(await phone.records()).find((r) => r.key === "inbox/photo");
  const refs = photo.versions[0].files[0];
  assert.ok(refs.length >= 4, "the image spans several chunks");
  assert.deepEqual(Buffer.from(await phone.attachment(refs)), image);

  // A fresh device loses its connection mid-transfer. It keeps its old (empty)
  // manifest until every chunk has arrived, then completes after reconnecting.
  const laptopStore = await disk(join(dir, "laptop"), c);
  let cut = false,
    received = 0;
  class Flaky extends WebSocket {
    set onmessage(f) {
      super.onmessage = (e) => {
        if (typeof e.data !== "string" && new Uint8Array(e.data)[4] === 4) received++;
        f(e);
        if (!cut && received === 2) {
          cut = true;
          this.close();
        }
      };
    }
  }
  const laptop = open(c, laptopStore, { socket: (url) => new Flaky(url) });
  laptop.start();
  await waitFor(() => cut, "the interrupted transfer");
  assert.deepEqual(await laptop.records(), []);
  await laptop.sync();
  assert.deepEqual(await view(laptop), merged);
  const laptopPhoto = entries(await laptop.records()).find((r) => r.key === "inbox/photo");
  assert.deepEqual(Buffer.from(await laptop.attachment(laptopPhoto.versions[0].files[0])), image);
  assert.equal(desktop.status, "In sync with 2 devices");

  // Another account never sees these records, and a token cannot cross accounts.
  const stranger = open(other, otherStore);
  stranger.start();
  assert.equal(await stranger.sync(), 0);
  assert.deepEqual(await stranger.records(), []);
  const forged = { ...b, account: other.account };
  const forgedReplica = open(forged, await disk(join(dir, "forged"), forged));
  forgedReplica.start();
  await waitFor(() => forgedReplica.status === "Sign in again", "forged rejection");
  await assert.rejects(devices({ ...b, account: other.account }), { status: 403 });
  const raw = new WebSocket(origin.replace("http", "ws") + "/v1/relay");
  await once(raw, "open");
  raw.send("not a hello");
  const [closed] = await once(raw, "close");
  assert.equal(closed.code, 4001);

  // Devices: who is signed in and who is online right now.
  const list = await devices(a);
  assert.deepEqual(
    list.map((d) => [d.device, d.current, d.online]),
    [
      ["desktop", true, true],
      ["phone", false, true],
      ["laptop", false, true],
    ],
  );

  // Revoking a device disconnects it at once and invalidates its session.
  await revokeDevice(a, list.find((d) => d.device === "laptop").id);
  await waitFor(() => laptop.status === "Sign in again", "laptop revocation");
  await assert.rejects(devices(c), { status: 401 });
  await assert.rejects(revokeDevice(a, "unknown"), { status: 404 });
  await waitFor(() => desktop.status === "In sync with 1 device", "laptop leave");

  // The service stores accounts and sessions only, never content or keys.
  const db = new DatabaseSync(join(data, "olymp.db"), { readOnly: true });
  assert.deepEqual(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name),
    ["accounts", "sessions"],
  );
  db.close();
  const stored = await Promise.all((await readdir(data)).map((p) => readFile(join(data, p))));
  assert.ok(roots.length >= 4);
  for (const buf of [...stored, ...logs])
    for (const sample of [
      ...roots,
      ...roots.map((r) => r.toString("base64")),
      password,
      "private-photo-marker",
      "image-marker-8695",
      "private-practice-marker",
      a.token,
    ])
      assert.equal(buf.includes(sample), false);

  // Logging out closes the relay connection too.
  await logout(b);
  await waitFor(() => phone.status === "Sign in again", "phone logout");
  await logout(b);

  // Deleting an account removes its sign-in and disconnects it.
  await deleteAccount(other);
  await waitFor(() => stranger.status === "Sign in again", "account deletion");
  await assert.rejects(login("again", { name: "another" }));
  await assert.rejects(request(origin, "devices", { session: other }), { status: 401 });
});
