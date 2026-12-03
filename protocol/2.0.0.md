# Olymp protocol 2.0.0

Pin this document or the 2.0.0 SDK archive. The HTTP major prefix stays `/v1`. Protocol 2 replaces the stored base of 1.x with a relay: the service forwards end-to-end encrypted frames between the devices of one account that are connected at the same time, and stores nothing but accounts and sessions. All integers are JSON safe integers. Text is UTF-8. Standard base64 includes padding. Tuple contexts below mean compact JSON arrays encoded in UTF-8, without whitespace or a trailing newline. Treat account IDs as opaque, case-sensitive strings.

Consequences: two devices sync only while both are connected. A device that is offline catches up the next time it overlaps with any device that has the changes. Losing every device loses the data; the service cannot restore it.

## Enrollment and unlock

The OPAQUE profile uses opaque-ke 4.0.1, Ristretto255 OPRF, TripleDH with Ristretto255 and SHA-512, and client Argon2id v19 with 19,456 KiB, two iterations and one lane. Use the library's default client/server identities and empty context. The credential identifier is the UTF-8 normalized login name (trim, ASCII lowercase, 1–64 characters from a–z, 0–9, dot, underscore and hyphen). Password bytes are exact UTF-8. All OPAQUE messages use the library serialization in standard base64. Challenges are single use and expire after 120 seconds.

| POST to /v1 | JSON request | Successful response |
|---|---|---|
| signup/start | name, message (RegistrationRequest) | id, challenge, message (RegistrationResponse) |
| signup/finish | challenge, message (RegistrationUpload), wrapped | 204 |
| login/start | name, message (CredentialRequest) | challenge, message (CredentialResponse) |
| login/finish | challenge, message (CredentialFinalization), device (1–120 UTF-8 bytes, nonblank app/device label) | account {id,name,generation}, token, wrapped |
| logout | authenticated, empty body | 204, revokes the presented token |

At registration generate a random 32-byte base root on the client. Use HKDF-SHA256 on the registration export key (empty salt, UTF-8 info `thia-personal-key-wrap-v1`) to derive a 32-byte AES key. Encrypt the root with AES-256-GCM, random 12-byte IV, 16-byte tag and AAD `["thia-server-unlock",1,id,0]`. Send `wrapped = base64(IV || ciphertext || tag)`. Complete login after signup. Use the login export key and returned generation in the same derivation and AAD to unwrap. Each device gets the same root and its own 30-day bearer session. The OPAQUE server setup, credential record and wrapped root must survive service restarts.

Send `Authorization: Bearer <token>` and `X-Olymp-Account: <account.id>` on account requests. Logout needs just the bearer. Use HTTPS outside loopback. Browser apps use a same-origin reverse proxy for /v1, native hosts can call directly. The service does not log bodies. The service sees login names, app/device labels, session expiry, which devices are online, and the sizes and timing of relayed frames. It stores no records, manifests or attachments.

## Account management

| Request | Contract |
|---|---|
| GET /v1/devices | JSON array of {id,device,current,online}, one row per unexpired session. `id` identifies the session (not a credential). `current` marks the requesting session, `online` whether it has a relay connection now. |
| DELETE /v1/devices/{id} | Revokes that session of the account and closes its relay connections. 204, or 404 if unknown. |
| DELETE /v1/account | Deletes the account and all its sessions and closes their relay connections. 204. |

401 requires sign-in. 403 indicates an account header mismatch or a cross-site browser request. 429 indicates an auth rate limit.

## Encrypted data

Derive the 32-byte content key by HKDF-SHA256 over the base root, empty salt, UTF-8 info `olymp-content-v1`. Use libsodium XChaCha20-Poly1305-IETF with a fresh random 24-byte nonce per encryption. Wire bytes are nonce || ciphertext || 16-byte tag.

Split each attachment in order into at most 262,144 plaintext bytes per chunk. A zero-length attachment is an empty list. Chunk AAD is `["olymp",1,id,"chunk"]` (unchanged from protocol 1, so existing replicas stay readable). The reference is lowercase hexadecimal SHA-256 of the **complete encrypted chunk**. Persist the encrypted bytes before committing the record that references them. File order and chunk order matter.

## Relay

Open a WebSocket to `/v1/relay` (`wss://` outside loopback). The first message must be a text frame `{"token":…,"account":…}` within 10 seconds. The service then answers with text frames:

- `{"type":"welcome","peer":n,"peers":[{"peer":m,"device":label}]}`: this connection's peer number and the account's other connections.
- `{"type":"join","peer":m,"device":label}` and `{"type":"leave","peer":m}` as other connections come and go.

Binary frames carry `u32 big-endian peer ‖ payload`. Sent with peer 0, the service delivers the payload to every other connection of the account; sent with a peer number, only to that connection. The receiver sees the sender's peer number in place of the target. Messages are at most 16 MiB. The service closes with code 4001 when the session is missing, expired, revoked or logged out (sign in again), 4003 on an account mismatch, 4029 beyond 16 connections per account and 4008 when a receiver cannot keep up. On any other close, reconnect with backoff.

## Peer exchange

The first payload byte is the message type. Sealed bodies are XChaCha20-Poly1305 encryptions of UTF-8 JSON under the content key with AAD `["olymp",2,id,"peer",type]`.

| Type | Body |
|---|---|
| 1 have | sealed `{"digest":d}`. d is the lowercase hex SHA-256 of `[sortedHeadIds,sortedRemovedIds]` as compact JSON. Operation IDs are immutable, so equal digests mean equal manifests. |
| 2 manifest | sealed decrypted manifest `{"heads":[…],"removed":[…]}` |
| 3 want | sealed JSON array of chunk references |
| 4 chunk | the stored encrypted chunk, unchanged. Its SHA-256 is its reference. |

1. After the welcome, after a join and after every change of the local manifest, send `have` with the current digest.
2. Remember each peer's last digest. When it differs from yours, send your manifest to that peer, at most once per (peer, digest) pair. This bounds every exchange.
3. On a manifest, merge it with the local manifest in memory. Request the referenced chunks you lack with `want`, at most 8 outstanding per peer. Answer `want` only with chunks your manifest references.
4. Verify each received chunk's digest and AEAD before storing it. Commit the merged manifest only when every chunk it references is stored locally, then announce the new digest. If the peer leaves first, keep the previous manifest; the stored chunks are reused next time.
5. Replayed or duplicated frames are harmless because merging is idempotent. The service can delay or withhold frames, but cannot read, forge or alter them.

A device is **in sync** with a connected peer when their last announced digests match and nothing is being received from it. This is a point-in-time statement about connected devices only.

## Record identity and reconciliation

The decrypted manifest is `{"heads":[],"removed":[]}` initially. A head has the form

```json
{"key":"example/note/123","id":"e25c8aeb-ab3a-4614-a5ac-66dd1aedc7a4","value":{"kind":"any","text":"hello"},"files":[],"deleted":false}
```

The logical record key belongs to the application. For events use a stable event ID in the key. For name-keyed references use an agreed namespace and canonical spelling across apps. Olymp compares key strings exactly. A new **operation** has a fresh random UUID, independent of its record key. An operation's contents are immutable. Values use interoperable JSON (use strings for large integers or exact decimals). `files` is the ordered list of attachments, each an ordered list of chunk IDs. Every referenced attachment must appear here, including those associated with unfamiliar payloads. Apps must preserve and relay every head, including all metadata, conflict branches and unrendered kinds.

1. For a replacement, add the IDs of observed heads of this key to `removed`, then create the new head. A deletion creates a head with deleted=true, null value and empty files. Keep only superseded IDs for causal knowledge, without their previous contents. Never prune these IDs, since an offline writer may still refer to them.
2. Merge the two sets of removed IDs, union heads by operation ID, discard heads whose IDs are removed. Serialize heads by ascending ASCII operation ID and removed IDs unique and ASCII-sorted. Live heads for different logical keys merge independently. No timestamps participate.
3. Present one logical record per key. Equal concurrent JSON values, files and deletion flags coalesce in the view. Equality ignores JSON object member order. Preserve all contributing IDs. Concurrent edit/delete presents both alternatives. A delete without a competing live edit hides the record. Resolving a conflict supersedes the observed alternatives. With an editor that may remain open over incoming sync, pass the IDs from the editor's read.
4. For a single observed live JSON-object parent replaced by a JSON object, writers can include `edit:{from,fields,files}`. `from` is the parent operation ID, `fields` lists changed top-level fields including additions/removals, and the boolean `files` marks an attachment-list change. When all heads are live siblings with this metadata, compose their touched fields and attachment-list changes if all overlapping changes agree (absence is distinct from null). Different values for the same field, incompatible attachment edits, or ambiguous ancestry preserve whole versions. Writers can omit edit metadata and use whole-record conflict semantics. Every replica's manifest retains every concurrent head until explicitly superseded.

## Thia application records

For a thia-gestalts v1 record use `"gestalt/" + JSON.stringify([kind,id])` with compact JSON, literal UTF-8 and ECMAScript string escaping. The value is the complete original record. For example the key for note ID abc is `gestalt/["note","abc"]`. For a note, file list i contains the exact bytes of `value.attachments[i]`, in that order. Each reference carries its own ID and media type. Display filenames are local metadata. Other application key namespaces remain opaque. Commit an observation and all newly referenced targets atomically.

The SDK's `replica.writeBatch(async groups => changes)` runs preparation under the account lock. Each change has key and value, with optional observed IDs, deleted, existing files and new attachments (same semantics as put). The promise resolves with operation IDs after the single manifest commit. Throwing during preparation or chunk staging leaves the previous manifest intact. Custom stores must return detached state snapshots.

## Local replicas

Hold an account-scoped local write lock across writers and the sync loop. Store the decrypted manifest in protected app-local storage and the encrypted chunks unchanged. Every committed record must be readable offline. A replica created before sign-in can join an account by re-encrypting its chunks under the account key and merging its heads and removed IDs; preserve operation IDs.
