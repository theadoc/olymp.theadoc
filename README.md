# olymp.theadoc

Olymp lets a learner's theadoc apps sync with each other. Each signed-in app keeps a complete local replica of the learner's records and attachments. The service is a relay: it forwards end-to-end encrypted changes between the account's devices that are online at the same time and stores nothing but login names, OPAQUE credentials and device sessions. A device that was offline catches up the next time it is online together with any device that has the changes. Losing every device loses the data, so apps should offer their own export.

## Run locally

From this repository, with Rust/Cargo 1.91.1 or compatible:

```sh
cargo run --locked --bin olymp
```

**http://127.0.0.1:8787/** shows a short description; sign-in happens in the apps. The default data directory is `./olymp-data`. To change the location or listening address:

```sh
OLYMP_DATA=./learner-data OLYMP_LISTEN=127.0.0.1:9797 cargo run --locked --bin olymp
```

Signup is closed by default and returns 403 "Signups are closed". Set `OLYMP_SIGNUP=open` to allow new accounts. Existing accounts can still sign in. The service enforces no sign-in rate limit yet.

For deployment, `cargo build --locked --release --bin olymp` produces a standalone executable. Run a single instance against a private persistent data directory and terminate HTTPS at a reverse proxy that passes WebSocket upgrades (Caddy's `reverse_proxy` does). The data directory holds `olymp.db` (accounts and sessions) and the matching `opaque-setup-v1`; keep both together. For a browser app on another origin, proxy its `/v1/` path, including WebSocket upgrades, to the service with the path preserved.

Olymp runs at `https://olymp.theadoc.de` on the VPS that theadoc-infra prepares, next to theadoc and schule.theadoc. To deploy a new build, run this from the checkout on a machine with Docker or Podman:

```sh
mise run deploy      # or: bash deploy/deploy.sh root@theadoc.de olymp.theadoc.de
```

The mise task refuses to deploy a checkout with uncommitted changes.

The script builds the binary in a `rust:1.91.1-bookworm` container, copies it over SSH and runs `deploy/install.sh`. That script installs the systemd unit `olymp` and the Caddy site `/etc/caddy/sites/olymp.caddy`. Service data lives in `/var/lib/olymp`, and theadoc-infra snapshots it nightly. `/etc/olymp.env` keeps settings across deploys; set `OLYMP_SIGNUP=open` there and restart `olymp` to allow new accounts. A restart disconnects every device; the apps reconnect on their own.

## Integrate a client

Pin the [2.0.0 protocol](protocol/2.0.0.md) or install the vendored npm archive into a consumer repo and commit its package lock. The archive contains the ES modules, OPAQUE WASM and sodium runtime. No registry publication is required.

```sh
# From an adjacent consumer repository, verify the pin, then install it.
(cd ../olymp.theadoc && sha256sum -c release/SHA256SUMS)
mkdir -p vendor
cp ../olymp.theadoc/release/thia-olymp-2.0.0.tgz vendor/
npm install --save-exact ./vendor/thia-olymp-2.0.0.tgz
```

Use a current browser with WebCrypto, WebAssembly, IndexedDB, Web Locks, WebSocket and the Uint8Array base64/hex methods. Serve the WASM beside its generated JS, or pass WASM bytes via the optional `wasm` sign-in field. A browser example:

```js
import { signIn, Replica, entries, logout, devices, revokeDevice, deleteAccount } from "@thia/olymp";
import { browserStore, remembered } from "@thia/olymp/browser";

// The app supplies these values from its form. signup=true enrolls then signs in.
const session = await signIn("", { name, password, device: "Study · desktop", signup });
await remembered.save(session);
const replica = new Replica(session, browserStore(session));
replica.start();
replica.addEventListener("change", () => render());

await replica.put("notes/123", { text: "First observation" }, [imageBytes]);
const records = entries(await replica.records());
const note = records.find(r => r.key === "notes/123").versions[0];
const image = await replica.attachment(note.files[0]);
await replica.put("notes/123", { text: "Revised" }, [], { observed: note.ids, files: note.files });
const status = await replica.syncStatus();
```

`put` replaces the entire record and its attachment list; `files` reuses existing references and new byte arrays append files. `remove(key, observedIds)` creates a replicated deletion. Groups with multiple versions require resolution by the caller. Preserve concurrent delete/edit alternatives.

`start()` connects to the relay at `/v1/relay` on the session's origin and reconnects with backoff, also on the browser's online event. Pass `{ socket: url => new WebSocket(…) }` as the third constructor argument to supply another WebSocket. `syncStatus()` (or the `status` property) is one of "Not syncing", "Offline", "No other device online", "Syncing with N devices", "In sync with N devices", "Sign in again", "Sync incomplete", "Storage limit reached", "Local workspace" or "Closed"; the replica emits `status` and, after merging another device's records, `change`. `peers()` lists the connected devices. `sync()` waits until this replica matches every connected device and resolves with their number.

`devices(session)` lists the account's sessions with `current` and `online` flags, `revokeDevice(session, id)` signs another device out, `deleteAccount(session)` deletes the account, and `logout(session)` revokes this session. On sign-out call `replica.close()`, `logout(session)`, clear `remembered.clear(session)` and release references to the unlocked session. "Sign in again" (close code 4001/4003) also permits local session removal. Use the session-change notification to close stale views in other tabs. Store the active session only when persistence is desired.

For signed-out local work, allocate a fresh profile with `createLocal()`, persist its random ID in the app's active profile selection, and use a Replica with that session and browserStore without starting sync. Reopen with `resumeLocal(id)`. When the learner chooses to include that profile on sign-in, close the editor and call `adoptLocal({session: local, store: browserStore(local)}, session, browserStore(session))`. It binds the source to one account, re-encrypts its attachments and preserves operation IDs. If interrupted, use `resumeLocal(id, session)` and retry the adoption. Forget the active guest ID after success. An account switch always opens the selected account's separate replica.

Use the exported `recordKey(record)` for theadoc-core records. Pass an ordered list of note image bytes matching the attachment references. Use `writeBatch(prepare)` to commit related records together. See the application mapping in the protocol.

Native clients may implement the wire protocol directly. A custom JS store supplies `scope = JSON.stringify([origin, accountId])`, `lock(asyncFunction)`, `state()/save(state)` and `chunk(id)/saveChunk(id,bytes)`. Use an exclusive lock across all writers and synchronizers of that scope. A missing value returns undefined. Manifest replacement must be atomic, and writes must be durable when resolved. Store encrypted bytes unchanged. Allocate protected app-local storage for the manifest, which contains decrypted records. The browser binding stores the non-extractable local HKDF key and session in IndexedDB.

## Verification and maintenance

Run `npm test` from this checkout with Node 26 and Cargo. It builds the service and runs devices against it over a real loopback relay. [Verification results](VERIFICATION.md) record the observed outcomes. theadoc-mobile's interoperability test exercises its independent Java implementation against this service and SDK.

The OPAQUE profile and WASM PasswordExchange were extracted from the gestalts account and WASM crates. The server retains its two-stage challenge, credential verification and hashed-session flow. The root-key wrapping follows the account worker. Manifest and chunk protection use the personal crypto worker's libsodium XChaCha20-Poly1305-IETF primitive. The vendored sodium ES modules are libsodium-sumo and libsodium-wrappers-sumo 0.8.4, with the wrapper's module import adjusted to a sibling file. Their licenses are in web/sodium.

To regenerate the shipped OPAQUE bindings, install the wasm32-unknown-unknown Rust target and wasm-bindgen CLI 0.2.130. From the checkout:

```sh
cargo build --locked --release -p olymp-account --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/opaque --out-name opaque target/wasm32-unknown-unknown/release/olymp_account.wasm
```
