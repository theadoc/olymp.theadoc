// Olymp v2.0.0 — shared browser / native JS binding.
import sodium from "./sodium/libsodium-wrappers.mjs";
import init, { PasswordExchange } from "./opaque/opaque.js";

const utf8 = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true });
const aad = (...parts) => utf8.encode(JSON.stringify(parts));
const CHUNK = 262144;
const empty = () => ({ heads: [], removed: [] });
const initial = () => ({ base: empty() });
const bytes = (s) => Uint8Array.fromBase64(s);
const base64 = (b) => b.toBase64();

async function digest(b) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", b)).toHex();
}
async function seal(key, data, additionalData) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    data,
  );
  const result = new Uint8Array(12 + body.byteLength);
  result.set(iv);
  result.set(new Uint8Array(body), 12);
  return result;
}
async function open(key, data, additionalData) {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: data.subarray(0, 12), additionalData },
      key,
      data.subarray(12),
    ),
  );
}
async function wrapKey(raw) {
  try {
    const input = await crypto.subtle.importKey("raw", raw, "HKDF", false, [
      "deriveKey",
    ]);
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(),
        info: utf8.encode("thia-personal-key-wrap-v1"),
      },
      input,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    raw.fill(0);
  }
}
async function importKey(raw) {
  try {
    return await crypto.subtle.importKey("raw", raw, "HKDF", false, [
      "deriveBits",
    ]);
  } finally {
    raw.fill(0);
  }
}

const contentKeys = new WeakMap();
async function contentKey(root) {
  await sodium.ready;
  if (!contentKeys.has(root)) {
    const bits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(),
        info: utf8.encode("olymp-content-v1"),
      },
      root,
      256,
    );
    contentKeys.set(root, new Uint8Array(bits));
  }
  return contentKeys.get(root);
}
async function encryptContent(root, data, context) {
  const key = await contentKey(root);
  const nonce = sodium.randombytes_buf(24);
  const wire = new Uint8Array(40 + data.length);
  wire.set(nonce);
  wire.set(
    sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      data,
      context,
      null,
      nonce,
      key,
    ),
    24,
  );
  return wire;
}
async function decryptContent(root, data, context) {
  const key = await contentKey(root);
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    data.subarray(24),
    context,
    data.subarray(0, 24),
    key,
  );
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
// origin is the service origin or an empty string for same-origin requests.
export async function request(
  origin,
  path,
  { session, method = "GET", json, binary, signal } = {},
) {
  const headers = {};
  if (session) {
    headers.Authorization = "Bearer " + session.token;
    headers["X-Olymp-Account"] = session.account.id;
  }
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(30000);
  const response = await fetch(origin + "/v1/" + path, {
    method,
    headers,
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: json === undefined ? binary : JSON.stringify(json),
  });
  if (!response.ok)
    throw new HttpError(
      response.status,
      (await response.json().catch(() => ({}))).error ||
        "Request failed (" + response.status + ")",
    );
  if (response.status === 204) return;
  return response.json();
}

// Account management. Each takes a signed-in session.
export const devices = (session) =>
  request(session.origin, "devices", { session });
export const revokeDevice = (session, id) =>
  request(session.origin, "devices/" + encodeURIComponent(id), {
    session,
    method: "DELETE",
  });
export const deleteAccount = (session) =>
  request(session.origin, "account", { session, method: "DELETE" });
// Revokes this session. A session the service already rejected counts as signed out.
export async function logout(session) {
  try {
    await request(session.origin, "logout", { session, method: "POST" });
  } catch (e) {
    if (e.status !== 401) throw e;
  }
}

export async function signIn(
  origin,
  { name, password, device, signup = false, wasm },
) {
  if (!password || !device?.trim())
    throw Error("Enter a password and device label");
  await init(wasm ? { module_or_path: wasm } : undefined);
  const exchange = new PasswordExchange();
  const secret = utf8.encode(password);
  const post = (path, json) => request(origin, path, { method: "POST", json });
  try {
    if (signup) {
      const start = await post("signup/start", {
        name,
        message: base64(exchange.start(secret, true)),
      });
      const [reply, raw] = exchange.finish(secret, bytes(start.message), true);
      const key = crypto.getRandomValues(new Uint8Array(32));
      try {
        const wrapped = await seal(
          await wrapKey(raw),
          key,
          aad("thia-server-unlock", 1, start.id, 0),
        );
        await post("signup/finish", {
          challenge: start.challenge,
          message: base64(reply),
          wrapped: base64(wrapped),
        });
      } finally {
        key.fill(0);
      }
    }
    const start = await post("login/start", {
      name,
      message: base64(exchange.start(secret, false)),
    });
    const [reply, raw] = exchange.finish(secret, bytes(start.message), false);
    const { account, token, wrapped } = await post("login/finish", {
      challenge: start.challenge,
      message: base64(reply),
      device,
    });
    const key = await importKey(
      await open(
        await wrapKey(raw),
        bytes(wrapped),
        aad("thia-server-unlock", 1, account.id, account.generation),
      ),
    );
    return { origin, account, token, key };
  } finally {
    secret.fill(0);
    exchange.free();
  }
}

// A multi-value register per logical record. Only superseded operation IDs survive.
export function merge(left, right) {
  const removed = new Set([...left.removed, ...right.removed]);
  const heads = new Map();
  for (const h of [...left.heads, ...right.heads])
    if (!removed.has(h.id)) heads.set(h.id, h);
  return {
    heads: [...heads.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    removed: [...removed].sort(),
  };
}
const references = (base) =>
  [...new Set(base.heads.flatMap((h) => h.files.flat()))].sort();

// Logical records group simultaneous writes by key. Equal JSON writes share
// a value in the projection while retaining all operation IDs for resolution.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
const objectPayload = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

function editInfo(parents, value, files) {
  if (
    parents.length !== 1 ||
    parents[0].deleted ||
    !objectPayload(parents[0].value) ||
    !objectPayload(value)
  )
    return {};
  const parent = parents[0];
  const keys = [
    ...new Set([...Object.keys(value), ...Object.keys(parent.value)]),
  ];
  return {
    edit: {
      from: parent.id,
      fields: keys.filter(
        (k) =>
          !same(
            Object.hasOwn(value, k) ? value[k] : undefined,
            Object.hasOwn(parent.value, k) ? parent.value[k] : undefined,
          ),
      ),
      files: !same(files, parent.files),
    },
  };
}

// Concurrent replacements of separate top-level fields from the same observed
// version compose. Any incompatible overlap keeps each entire original edit.
function compose(heads) {
  if (
    heads.length < 2 ||
    !heads[0].edit ||
    heads.some((h) => h.deleted || h.edit?.from !== heads[0].edit.from)
  )
    return;
  const changes = new Map();
  let changedFiles;
  for (const h of heads) {
    for (const field of h.edit.fields) {
      const next = Object.hasOwn(h.value, field) ? h.value[field] : undefined;
      if (changes.has(field) && !same(changes.get(field), next)) return;
      changes.set(field, next);
    }
    if (h.edit.files) {
      if (changedFiles && !same(changedFiles, h.files)) return;
      changedFiles = h.files;
    }
  }
  const value = new Map(Object.entries(heads[0].value));
  for (const [field, next] of changes) {
    if (next === undefined) value.delete(field);
    else value.set(field, next);
  }
  return {
    ids: heads.map((h) => h.id),
    value: Object.fromEntries(value),
    files: changedFiles ?? heads[0].files,
    deleted: false,
  };
}
export function entries(heads) {
  const groups = Map.groupBy(heads, (h) => h.key);
  return [...groups].map(([key, group]) => {
    const composed = compose(group);
    if (composed) return { key, versions: [composed] };
    const versions = new Map();
    for (const { id, value, files, deleted } of group) {
      const signature = JSON.stringify([deleted, canonical(value), files]);
      if (!versions.has(signature))
        versions.set(signature, { ids: [], value, files, deleted });
      versions.get(signature).ids.push(id);
    }
    return { key, versions: [...versions.values()] };
  });
}

export function recordKey({ kind, id }) {
  if (typeof kind !== "string" || !kind || typeof id !== "string" || !id)
    throw Error("Expected a typed record identity");
  return "gestalt/" + JSON.stringify([kind, id]);
}

// Peer message types inside relay frames: u32 target/source ‖ type ‖ body.
const HAVE = 1,
  MANIFEST = 2,
  WANT = 3,
  BLOB = 4;
// Chunks requested from one peer at a time. Keeps the relay's per-device queue short.
const WINDOW = 8;
const HEX = /^[0-9a-f]{64}$/;
const plural = (n) => n + (n === 1 ? " device" : " devices");

// Identifies a manifest by its operation IDs, which are immutable.
async function manifestDigest(base) {
  const heads = base.heads.map((h) => h.id).sort();
  const removed = [...base.removed].sort();
  return digest(utf8.encode(JSON.stringify([heads, removed])));
}
function validManifest(m) {
  return (
    m &&
    Array.isArray(m.heads) &&
    Array.isArray(m.removed) &&
    m.removed.every((id) => typeof id === "string") &&
    m.heads.every(
      (h) =>
        h &&
        typeof h.id === "string" &&
        typeof h.key === "string" &&
        typeof h.deleted === "boolean" &&
        Array.isArray(h.files) &&
        h.files.every((f) => Array.isArray(f) && f.every((id) => HEX.test(id))),
    )
  );
}
function relayUrl(origin) {
  const url = new URL("/v1/relay", origin || globalThis.location.href);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.href;
}

// A complete local replica that syncs with the account's other devices while
// they are connected to the relay at the same time. The service stores nothing.
// Emits "change" after merging another device's records and "status" on
// connection and sync changes.
export class Replica extends EventTarget {
  #session;
  #store;
  #socket;
  #ws = null;
  #self = 0;
  #peers = new Map();
  #digest;
  #started = false;
  #rejected = false;
  #problem = null;
  #retry = 1000;
  #retryTimer;
  #inbox = Promise.resolve();
  // Chunks already authenticated in this session. Content addressing keeps them valid.
  #verified = new Set();
  #abort = new AbortController();
  constructor(session, store, { socket = (url) => new WebSocket(url) } = {}) {
    super();
    if (store.scope !== JSON.stringify([session.origin, session.account.id]))
      throw Error("Replica account mismatch");
    this.#session = session;
    this.#store = store;
    this.#socket = socket;
  }
  async #state() {
    return (await this.#store.state()) ?? initial();
  }
  #context(type, ...rest) {
    return aad("olymp", 1, this.#session.account.id, type, ...rest);
  }
  async #readChunk(id) {
    const data = await this.#store.chunk(id);
    if (!data || (await digest(data)) !== id)
      throw Error("Missing or damaged local chunk");
    return decryptContent(this.#session.key, data, this.#context("chunk"));
  }
  async #hasChunk(id) {
    if (this.#verified.has(id)) return true;
    const data = await this.#store.chunk(id);
    if (!data || (await digest(data)) !== id) return false;
    this.#verified.add(id);
    return true;
  }
  async attachment(ids) {
    this.#abort.signal.throwIfAborted();
    const parts = [];
    for (const id of ids) parts.push(await this.#readChunk(id));
    return new Uint8Array(await new Blob(parts).arrayBuffer());
  }
  get status() {
    if (this.#session.origin === "local:") return "Local workspace";
    if (this.#abort.signal.aborted) return "Closed";
    if (this.#rejected) return "Sign in again";
    if (!this.#started) return "Not syncing";
    if (!this.#self) return "Offline";
    if (this.#problem) return this.#problem;
    if (!this.#peers.size) return "No other device online";
    return (this.#synced() ? "In sync with " : "Syncing with ") +
      plural(this.#peers.size);
  }
  async syncStatus() {
    return this.status;
  }
  // The other devices connected right now.
  peers() {
    return [...this.#peers].map(([peer, p]) => ({
      peer,
      device: p.device,
      synced: p.digest === this.#digest && !p.incoming,
    }));
  }
  #synced() {
    return [...this.#peers.values()].every(
      (p) => p.digest === this.#digest && !p.incoming,
    );
  }
  async records() {
    this.#abort.signal.throwIfAborted();
    return (await this.#state()).base.heads;
  }
  // key is stable across apps. deleted heads have null payload and no files.
  async put(
    key,
    value,
    attachments = [],
    { observed, deleted = false, files: existing = [] } = {},
  ) {
    const [id] = await this.writeBatch(() => [
      { key, value, attachments, observed, deleted, files: existing },
    ]);
    return id;
  }

  // Prepare against the locked local snapshot. All operations become visible
  // in one durable manifest save. Interrupted staging leaves only orphan bytes.
  async writeBatch(prepare) {
    const ids = await this.#store.lock(async () => {
      this.#abort.signal.throwIfAborted();
      const state = await this.#state();
      if (state.owner) throw Error("Local work has already been adopted");
      const changes = await prepare(entries(state.base.heads));
      const ids = [];
      for (const change of changes) {
        const { key, value, attachments = [], observed, deleted = false, files: existing = [] } = change;
        if (typeof key !== "string" || !key) throw Error("Missing record key");
        const payload = JSON.parse(JSON.stringify(value));
        const id = crypto.randomUUID();
        const files = existing.map((ids) => [...ids]);
        for (const ref of new Set(files.flat())) await this.#readChunk(ref);
        for (const file of attachments) {
          if (!(file instanceof Uint8Array))
            throw Error("Expected attachment bytes");
          const ids = [];
          for (let i = 0; i < file.length; i += CHUNK) {
            const chunk = await encryptContent(
              this.#session.key,
              file.subarray(i, i + CHUNK),
              this.#context("chunk"),
            );
            const ref = await digest(chunk);
            await this.#store.saveChunk(ref, chunk);
            this.#verified.add(ref);
            ids.push(ref);
          }
          files.push(ids);
        }
        const parents = state.base.heads.filter(
          (h) => h.key === key && (!observed || observed.includes(h.id)),
        );
        const superseded = parents.map((h) => h.id);
        const head = {
          key,
          id,
          value: payload,
          files,
          deleted,
          ...editInfo(parents, payload, files),
        };
        state.base = merge(state.base, { heads: [head], removed: superseded });
        ids.push(id);
      }
      if (!ids.length) return ids;
      await this.#store.save(state);
      this.#digest = await manifestDigest(state.base);
      return ids;
    });
    if (ids.length) this.#announce();
    return ids;
  }
  remove(key, observed) {
    return this.put(key, null, [], { observed, deleted: true });
  }

  // Connect to the relay and keep reconnecting until closed or rejected.
  start() {
    if (this.#started) return;
    this.#abort.signal.throwIfAborted();
    if (this.#session.origin === "local:") throw Error("Sign in to sync");
    this.#started = true;
    globalThis.addEventListener?.(
      "online",
      () => {
        this.#retry = 1000;
        if (!this.#ws) this.#connect();
      },
      { signal: this.#abort.signal },
    );
    this.#connect();
  }
  close() {
    if (this.#abort.signal.aborted) return;
    this.#abort.abort();
    clearTimeout(this.#retryTimer);
    this.#ws?.close(1000);
    this.#ws = null;
    this.#changed("status");
  }
  // Resolves with the number of connected devices once this replica holds the
  // same records as every one of them. Rejects when closed, rejected or after timeout.
  sync({ timeout = 30000 } = {}) {
    if (!this.#started) return Promise.reject(Error("Replica not started"));
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.#abort.signal.aborted || this.#rejected) {
          done();
          reject(Error(this.status));
        } else if (this.#self && this.#digest && this.#synced() && !this.#problem) {
          done();
          resolve(this.#peers.size);
        }
      };
      const timer = setTimeout(() => {
        done();
        reject(Error("Sync timed out: " + this.status));
      }, timeout);
      const done = () => {
        clearTimeout(timer);
        this.removeEventListener("status", check);
      };
      this.addEventListener("status", check);
      check();
    });
  }

  #changed(type) {
    this.dispatchEvent(new Event(type));
    if (type !== "status") this.dispatchEvent(new Event("status"));
  }
  #connect() {
    if (this.#abort.signal.aborted || this.#rejected || this.#ws) return;
    clearTimeout(this.#retryTimer);
    const ws = this.#socket(relayUrl(this.#session.origin));
    this.#ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          token: this.#session.token,
          account: this.#session.account.id,
        }),
      );
    ws.onmessage = ({ data }) => {
      this.#inbox = this.#inbox
        .then(() => (this.#ws === ws ? this.#receive(data) : undefined))
        .catch((e) => {
          if (this.#ws !== ws || this.#abort.signal.aborted) return;
          this.#problem =
            e?.name === "QuotaExceededError"
              ? "Storage limit reached"
              : "Sync incomplete";
          this.#changed("status");
        });
    };
    ws.onclose = ({ code }) => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#self = 0;
      this.#peers.clear();
      if (code === 4001 || code === 4003) this.#rejected = true;
      else if (!this.#abort.signal.aborted) {
        this.#retryTimer = setTimeout(() => this.#connect(), this.#retry);
        this.#retry = Math.min(this.#retry * 2, 30000);
      }
      this.#changed("status");
    };
  }
  #send(to, type, body) {
    const ws = this.#ws;
    if (!ws || !this.#self) return;
    const frame = new Uint8Array(5 + body.length);
    new DataView(frame.buffer).setUint32(0, to);
    frame[4] = type;
    frame.set(body, 5);
    ws.send(frame);
  }
  async #sendSealed(to, type, value) {
    const body = await encryptContent(
      this.#session.key,
      utf8.encode(JSON.stringify(value)),
      aad("olymp", 2, this.#session.account.id, "peer", type),
    );
    this.#send(to, type, body);
  }
  async #openSealed(type, body) {
    return JSON.parse(
      decode.decode(
        await decryptContent(
          this.#session.key,
          body,
          aad("olymp", 2, this.#session.account.id, "peer", type),
        ),
      ),
    );
  }
  // Tell peers our digest and push the manifest to peers known to differ.
  // Each (peer, digest) pair gets the manifest at most once, so exchanges end.
  #announce(to = 0) {
    if (!this.#self || !this.#digest) return;
    const digest = this.#digest;
    (async () => {
      await this.#sendSealed(to, HAVE, { digest });
      let base;
      for (const [id, p] of this.#peers) {
        if ((to && id !== to) || !p.digest || p.digest === digest || p.sent === digest)
          continue;
        p.sent = digest;
        base ??= (await this.#state()).base;
        await this.#sendSealed(id, MANIFEST, base);
      }
    })().catch(() => {});
    this.#changed("status");
  }
  async #receive(data) {
    if (typeof data === "string") {
      const message = JSON.parse(data);
      if (message.type === "welcome") {
        this.#self = message.peer;
        this.#retry = 1000;
        this.#problem = null;
        for (const { peer, device } of message.peers)
          this.#peers.set(peer, { device });
        this.#digest ??= await manifestDigest((await this.#state()).base);
        this.#announce();
      } else if (message.type === "join") {
        this.#peers.set(message.peer, { device: message.device });
        this.#announce(message.peer);
      } else if (message.type === "leave") {
        this.#peers.delete(message.peer);
        this.#changed("status");
      }
      return;
    }
    const frame = new Uint8Array(data);
    if (frame.length < 5) return;
    const from = new DataView(frame.buffer).getUint32(0);
    const peer = this.#peers.get(from);
    if (!peer) return;
    const type = frame[4],
      body = frame.subarray(5);
    if (type === HAVE) {
      peer.digest = (await this.#openSealed(HAVE, body)).digest;
      if (peer.digest !== this.#digest && peer.sent !== this.#digest) {
        peer.sent = this.#digest;
        await this.#sendSealed(from, MANIFEST, (await this.#state()).base);
      }
      this.#changed("status");
    } else if (type === MANIFEST) {
      const remote = await this.#openSealed(MANIFEST, body);
      if (!validManifest(remote)) throw Error("Invalid manifest");
      const base = peer.incoming
        ? merge(peer.incoming.base, remote)
        : remote;
      const combined = merge((await this.#state()).base, base);
      const missing = [];
      for (const id of references(combined))
        if (!(await this.#hasChunk(id))) missing.push(id);
      peer.incoming = { base, queue: missing, waiting: new Set() };
      await this.#continue(from, peer);
    } else if (type === WANT) {
      const wanted = await this.#openSealed(WANT, body);
      const known = new Set(references((await this.#state()).base));
      for (const id of wanted) {
        if (!known.has(id)) continue;
        const data = await this.#store.chunk(id);
        if (data && (await digest(data)) === id) this.#send(from, BLOB, data);
      }
    } else if (type === BLOB) {
      const incoming = peer.incoming;
      const id = await digest(body);
      if (!incoming?.waiting.has(id)) return;
      await decryptContent(this.#session.key, body, this.#context("chunk"));
      await this.#store.saveChunk(id, body.slice());
      this.#verified.add(id);
      incoming.waiting.delete(id);
      if (!incoming.waiting.size) await this.#continue(from, peer);
    }
  }
  // Request the next window of chunks, or merge once every referenced chunk is local.
  async #continue(from, peer) {
    const incoming = peer.incoming;
    while (incoming.queue.length && (await this.#hasChunk(incoming.queue[0])))
      incoming.queue.shift();
    if (incoming.queue.length) {
      const next = incoming.queue.splice(0, WINDOW);
      next.forEach((id) => incoming.waiting.add(id));
      await this.#sendSealed(from, WANT, next);
      this.#changed("status");
      return;
    }
    peer.incoming = null;
    const changed = await this.#store.lock(async () => {
      this.#abort.signal.throwIfAborted();
      const current = await this.#state();
      const base = merge(current.base, incoming.base);
      for (const id of references(base))
        if (!(await this.#hasChunk(id))) throw Error("Missing chunk " + id);
      const digest = await manifestDigest(base);
      if (digest === (await manifestDigest(current.base))) return false;
      await this.#store.save({ ...current, base });
      this.#digest = digest;
      return true;
    });
    if (changed) {
      this.#changed("change");
      this.#announce();
    } else this.#changed("status");
  }
}

// Adopt a signed-out app store. The source keeps an immutable owner binding so a
// retry after a crash can only target the same account. Caller closes the local
// editor before adoption and starts the account replica after it returns.
export async function adoptLocal(local, destination, target) {
  const source = local.store;
  const owner = JSON.stringify([destination.origin, destination.account.id]);
  if (
    target.scope !== owner ||
    source.scope !==
      JSON.stringify([local.session.origin, local.session.account.id]) ||
    local.session.origin !== "local:"
  )
    throw Error("Invalid adoption scope");
  await source.lock(async () => {
    const state = await source.state();
    if (!state) return;
    if (state.owner && state.owner !== owner)
      throw Error("Local work already belongs to another account");
    await source.save({ ...state, owner });
    await target.lock(async () => {
      const dst = (await target.state()) ?? initial();
      const known = new Set([
        ...dst.base.removed,
        ...dst.base.heads.map((h) => h.id),
      ]);
      const heads = [];
      const refs = new Map();
      for (const h of state.base.heads) {
        if (known.has(h.id)) continue;
        const files = [];
        for (const file of h.files) {
          const ids = [];
          for (const old of file) {
            if (!refs.has(old)) {
              const data = await source.chunk(old);
              if ((await digest(data)) !== old)
                throw Error("Damaged local attachment");
              const plain = await decryptContent(
                local.session.key,
                data,
                aad("olymp", 1, local.session.account.id, "chunk"),
              );
              const encrypted = await encryptContent(
                destination.key,
                plain,
                aad("olymp", 1, destination.account.id, "chunk"),
              );
              const id = await digest(encrypted);
              await target.saveChunk(id, encrypted);
              refs.set(old, id);
            }
            ids.push(refs.get(old));
          }
          files.push(ids);
        }
        heads.push({ ...h, files });
      }
      await target.save({
        ...dst,
        base: merge(dst.base, { heads, removed: state.base.removed }),
      });
    });
  });
}
