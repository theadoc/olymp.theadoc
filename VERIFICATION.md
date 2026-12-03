# Olymp 2.0.0 verification

Run from the repository root on Linux. Observed with rustc/cargo 1.91.1, Node 26.12.0, OpenJDK (theadoc-mobile host build) and Firefox 159.0 on 2026-12-03.

## Build and protocol proof

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
npm test
```

Formatting and Clippy exited 0. `npm test` builds the debug service, starts it on a free loopback port and runs `tests/integration.test.js` with Node's WebSocket and a file-backed custom store.

| Exercise | Observed result |
|---|---|
| Service surface | `/` serves the static description. `/client.js`, `/ui.js`, `/v1/base` and `/v1/chunks/…` return 404. |
| Enroll, unlock | Three sessions unlocked one account. A wrong password failed; duplicate enrollment returned 409. |
| Local work before signup | Adoption imported a signed-out record and attachment, survived a repeat adoption and rejected adoption by another account. A local workspace reports "Local workspace" and refuses to start sync. |
| Alone, then together | A lone device reported "No other device online". A second device received every record and attachment while both were connected; both then reported "In sync with 1 device". A live edit arrived and emitted `change`. |
| Offline and concurrent | With the phone offline, both devices edited. On reconnect, separate field edits composed, same-record edits and delete/edit kept both versions, an uncontested deletion stayed deleted and identical name-keyed references coalesced. A 1024×683 PNG spanning several chunks arrived byte-for-byte. |
| Interrupted transfer | A fresh device lost its connection after two chunks. Its manifest stayed empty; after the automatic reconnect it completed and matched the others, image included. |
| Isolation | A second account saw nothing. A token presented for another account was closed with 4003 ("Sign in again"), and `GET /devices` with a mismatched account header returned 403. A malformed hello was closed with 4001. |
| Devices and revocation | `GET /devices` listed desktop (current), phone and laptop as online. Revoking the laptop closed its relay connection at once and its token returned 401. Revoking an unknown session returned 404. |
| Stored data | The database held only the `accounts` and `sessions` tables. Service files and logs contained none of the sampled password, raw or base64 root keys, bearer token, image marker or record markers. |
| Logout, deletion | Logout closed the phone's connection ("Sign in again"); a second logout counted as signed out. Deleting an account disconnected it, its login stopped working and its token returned 401. |

## Browser acceptance

```sh
OLYMP_PLAYWRIGHT=$PWD/../theadoc-desktop/node_modules/playwright/index.mjs node tests/browser.mjs
```

Two isolated Firefox contexts signed up and in through the shipped modules (WASM, WebCrypto, IndexedDB, Web Locks, WebSocket), synced a record with bytes over the relay, reread it offline after a reload, listed devices and signed out:

```text
Firefox 159.0: sign-up, relay sync between two browser profiles, durable IndexedDB records and bytes, device list and sign-out passed.
```

## Cross-product acceptance

These live in the consumer repositories and use this checkout's debug service.

| Command | Observed result |
|---|---|
| theadoc-mobile `mise run check` | The independent Java implementation (`core/Replica.java`, `core/RelaySocket.java`) synced with the JS SDK and the real desktop projection: offline capture survived SIGKILL, an interrupted chunk transfer stayed invisible, desktop showed the phone's image and Queue edits, revocation paused sync until sign-in, account deletion, the phone alone restored a fresh device including records it never renders, and a moved origin refilled from a device online there. |
| theadoc-desktop `GESTALTER_TEST_SANDBOX=0 OLYMP_TEST_SERVER=… xvfb-run -a node tests/workflows.cjs` | A second desktop profile received inbox, links and Zettelkasten placement while the author was online, listed it as online, and its deletion reached the author live. |
| theadoc-desktop `GESTALTER_TEST_SANDBOX=0 OLYMP_TEST_SERVER=… xvfb-run -a node tests/sources.cjs` | Desktop records reached theadoc in Chromium through `scripts/serve.mjs` (WebSocket proxy); after desktop quit, a fresh desktop profile restored everything from the browser and exported identical BibTeX. |

`GESTALTER_TEST_SANDBOX=0` was needed on this host because AppArmor restricts unprivileged user namespaces and the development `chrome-sandbox` is not setuid root.

## Consumer pin

```sh
npm_config_cache=$(mktemp -d) npm pack --pack-destination release
sha256sum release/thia-olymp-2.0.0.tgz protocol/2.0.0.md > release/SHA256SUMS
sha256sum -c release/SHA256SUMS
```

The archive contains 13 files; its SHA-256 is `fe1553a614044ddf486f8aece12ea9c2466a2900af041441ec852cbae47519ac`. theadoc, theadoc-desktop and theadoc-mobile vendor it and verify that digest.
