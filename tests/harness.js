import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile, readdir, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";

// A file-backed custom store, as a native app would supply.
export async function disk(root, session) {
  const dir = join(root, session.account.id);
  await mkdir(dir, { recursive: true });
  const read = async (id) =>
    readFile(join(dir, id)).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  const write = async (id, data) => {
    await writeFile(join(dir, id + ".tmp"), data);
    await rename(join(dir, id + ".tmp"), join(dir, id));
  };
  let tail = Promise.resolve();
  return {
    scope: JSON.stringify([session.origin, session.account.id]),
    lock: (f) => {
      const next = tail.then(f);
      tail = next.catch(() => {});
      return next;
    },
    state: async () => JSON.parse((await read("manifest")) ?? "null"),
    save: (s) => write("manifest", JSON.stringify(s)),
    chunk: read,
    saveChunk: write,
    files: () => readdir(dir),
  };
}

// Starts a service on a free loopback port.
export async function service(t, data) {
  const server = spawn("target/debug/olymp", [], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      OLYMP_LISTEN: "127.0.0.1:0",
      OLYMP_DATA: data,
      OLYMP_SIGNUP: "open",
    },
  });
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, "exit");
    }
  });
  const logs = [];
  server.stderr.on("data", (b) => logs.push(b));
  const [line] = await Promise.race([
    once(server.stdout, "data"),
    once(server, "exit").then(() => {
      throw Error("Service exited before startup");
    }),
  ]);
  logs.push(line);
  server.stdout.on("data", (b) => logs.push(b));
  const port = /listening on [\d.]+:(\d+)/.exec(line.toString())[1];
  return { origin: "http://127.0.0.1:" + port, logs };
}
