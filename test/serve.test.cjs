const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { once, EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const test = require("node:test");
const { serve } = require("../serve.cjs");
const { spawn } = require("node:child_process");

const T3 = "t3:thread-1";

// A stand-in for the Artideck hub: answers hello, records every message, and replaces older connections as the real one does.
function fakeHub(socketPath) {
  const hub = new EventEmitter();
  hub.live = new Map();
  hub.hellos = [];
  hub.server = net.createServer((socket) => {
    let buffer = "";
    let key = null;
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        if (message.t === "hello") {
          key = `${message.host}:${message.session}`;
          hub.live.get(key)?.end(JSON.stringify({ t: "bye", reason: "replaced" }) + "\n");
          hub.live.set(key, socket);
          hub.hellos.push(key);
        }
        hub.emit(message.t, key, message, socket);
      }
    });
    socket.on("close", () => {
      if (hub.live.get(key) === socket) hub.live.delete(key);
      hub.emit("gone", key);
    });
  });
  hub.server.listen(socketPath);
  return hub;
}

// A stand-in for `adeck-hook watch cmd`: says hello with what it read on stdin and exits once replaced, as the real one does.
// As `adeck-hook cmd-stop` it reports the session it was asked to stop.
const FAKE_WATCHER = `
const net = require("node:net");
const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const socket = net.connect(process.env.RYUGI_HUB_SOCKET);
if (process.argv[2] === "cmd-stop") socket.end(JSON.stringify({ t: "cmd-stop", ...input }) + "\\n", () => process.exit(0));
else {
  socket.write(JSON.stringify({ t: "hello", ...input, args: process.argv.slice(2), path: process.env.PATH, bin: __filename }) + "\\n");
  socket.on("data", (chunk) => String(chunk).includes("replaced") && process.exit(0));
}
`;

// Exits right after hello, as a Artideck watcher does when another live watcher holds its session.
const QUITTING_WATCHER = `
const net = require("node:net");
const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const socket = net.connect(process.env.RYUGI_HUB_SOCKET);
socket.end(JSON.stringify({ t: "hello", ...input }) + "\\n", () => process.exit(0));
`;

// A stand-in for the T3 CLI's `thread show`: threads come from t3.json, every asked id lands in t3-calls.log.
const FAKE_T3 = `
const fs = require("node:fs"), path = require("node:path");
const id = process.argv.at(-1);
fs.appendFileSync(path.join(__dirname, "t3-calls.log"), id + "\\n");
const state = JSON.parse(fs.readFileSync(path.join(__dirname, "t3.json"), "utf8"));
if (state.fail) {
  process.stderr.write("server unavailable\\n");
  process.exit(1);
}
const thread = state.threads[id];
if (!thread) {
  process.stderr.write("Thread " + id + " is no longer available.\\n");
  process.exit(1);
}
console.log(JSON.stringify({ thread: { threadId: id, archived: !!thread.archived, settled: !!thread.settled }, messages: [] }));
`;

function setup(t, script = FAKE_WATCHER) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt3-"));
  const home = path.join(dir, "server");
  fs.mkdirSync(home);
  const watcher = path.join(dir, "ryugi-hook");
  fs.writeFileSync(watcher, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const config = path.join(dir, "config.json");
  const host = (command) => fs.writeFileSync(config, JSON.stringify({ hosts: { t3: { env: "T3CODE_THREAD_ID", command: [command] } } }));
  const t3 = path.join(dir, "t3");
  fs.writeFileSync(t3, `#!${process.execPath}\n${FAKE_T3}`, { mode: 0o755 });
  const threads = (state) => fs.writeFileSync(path.join(dir, "t3.json"), JSON.stringify(state));
  threads({ threads: { "thread-1": {} } });
  const asked = () => (fs.existsSync(path.join(dir, "t3-calls.log")) ? fs.readFileSync(path.join(dir, "t3-calls.log"), "utf8").trim().split("\n") : []);
  host("/bin/true");
  const subscribe = (keys, at = home) =>
    fs.writeFileSync(
      path.join(at, "agent-subscriptions.json"),
      JSON.stringify(Object.fromEntries(keys.map((key) => [key, { items: [{ project: dir, artifact: "document/plan" }], lastSeen: 0 }]))),
    );
  const socketPath = path.join(dir, "hub.sock");
  const hub = fakeHub(socketPath);
  const env = { ...process.env, PLUGIN_DATA: "", XDG_CACHE_HOME: path.join(dir, "cache"), RYUGI_HUB_SOCKET: socketPath, RYUGI_SERVER_HOME: home, RYUGI_HOSTS_CONFIG: config, RYUGI_HOOK_BIN: watcher, T3CODE_CLI_PATH: t3, T3CODE_HOME: dir };
  t.after(() => {
    hub.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, env, hub, host, subscribe, threads, asked };
}

const until = async (done) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 10));
};

const helloFrom = (hub, key) => new Promise((resolve) => hub.on("hello", (k, message) => k === key && resolve(message)));

test("runs Artideck's cmd watcher for each custom-host subscription", async (t) => {
  const { dir, env, hub, subscribe } = setup(t);
  subscribe([T3, "claude:other-session"]);
  const hello = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  const message = await hello;
  assert.deepEqual(message.args, ["watch", "cmd"]);
  assert.equal(message.project, dir);
  assert.deepEqual(hub.hellos, [T3]);
});

test("stops the watcher when the subscription goes away", async (t) => {
  const { env, hub, subscribe } = setup(t);
  subscribe([T3]);
  const hello = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  await hello;
  const gone = once(hub, "gone");
  subscribe([]);
  assert.deepEqual(await gone, [T3]);
});

test("stops the watcher of a thread T3 has archived and starts it again once the thread is back", async (t) => {
  const { env, hub, subscribe, threads } = setup(t);
  threads({ threads: { "thread-1": { archived: true } } });
  subscribe([T3]);
  // The watcher `adeck start` spawned from the agent's shell is not serve's child; only cmd-stop reaches it.
  const agentWatcherStopped = new Promise((resolve) => hub.on("cmd-stop", (_, message) => resolve(message)));
  const lines = [];
  const server = serve({ env, log: (...parts) => lines.push(parts.join(" ")), checkMs: 0 });
  t.after(() => server.close());
  await until(() => lines.some((line) => line.includes(T3) && line.includes("ended")));
  await until(() => !hub.live.has(T3));
  const stopped = await agentWatcherStopped;
  assert.deepEqual([stopped.host, stopped.session], ["t3", "thread-1"]);
  threads({ threads: { "thread-1": {} } });
  const back = helloFrom(hub, T3);
  subscribe([T3]);
  await back;
});

test("stops the watcher of a thread that has been settled", async (t) => {
  const { env, hub, subscribe, threads } = setup(t);
  threads({ threads: { "thread-1": { settled: true } } });
  subscribe([T3]);
  const lines = [];
  const server = serve({ env, log: (...parts) => lines.push(parts.join(" ")) });
  t.after(() => server.close());
  await until(() => lines.some((line) => line.includes(T3) && line.includes("ended")));
  await until(() => !hub.live.has(T3));
});

test("stops the watcher of a thread T3 no longer has", async (t) => {
  const { env, hub, subscribe, threads } = setup(t);
  threads({ threads: {} });
  subscribe([T3]);
  const lines = [];
  const server = serve({ env, log: (...parts) => lines.push(parts.join(" ")) });
  t.after(() => server.close());
  await until(() => lines.some((line) => line.includes(T3) && line.includes("ended")));
  await until(() => !hub.live.has(T3));
});

test("keeps the watcher while T3 cannot say whether the thread is still there", async (t) => {
  const { env, hub, subscribe, threads, asked } = setup(t);
  threads({ fail: true });
  subscribe([T3]);
  const hello = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  const stops = [];
  hub.on("cmd-stop", (_, message) => stops.push(message));
  await hello;
  await until(() => asked().includes("thread-1"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(hub.live.has(T3));
  assert.deepEqual(stops, []);
});

test("takes the session back after a Artideck watcher replaces it", async (t) => {
  const { env, hub, subscribe } = setup(t);
  subscribe([T3]);
  const first = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  await first;
  const ryugiWatcher = net.connect(env.RYUGI_HUB_SOCKET);
  t.after(() => ryugiWatcher.destroy());
  const replaced = new Promise((resolve) => ryugiWatcher.on("data", (chunk) => String(chunk).includes("replaced") && resolve()));
  ryugiWatcher.write(JSON.stringify({ t: "hello", host: "t3", session: "thread-1" }) + "\n");
  await replaced;
  assert.deepEqual(hub.hellos, [T3, T3, T3]);
});

test("stops logging a watcher that keeps exiting at once after backoff reaches its cap", async (t) => {
  const { env, hub, subscribe } = setup(t, QUITTING_WATCHER);
  subscribe([T3]);
  const lines = [];
  const sixth = new Promise((resolve) => hub.on("hello", () => hub.hellos.length === 6 && resolve()));
  const server = serve({ env, log: (...parts) => lines.push(parts.join(" ")), respawnMs: 1, maxRespawnMs: 4 });
  t.after(() => server.close());
  await sixth;
  assert.deepEqual(
    lines.filter((line) => line.includes("exited")).map((line) => line.split("restarting in ")[1]),
    ["2ms", "4ms (quiet until it stays up)"],
  );
});

test("restarts the watcher when the host config changes", async (t) => {
  const { env, hub, host, subscribe } = setup(t);
  subscribe([T3]);
  const first = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  await first;
  const gone = once(hub, "gone");
  const second = helloFrom(hub, T3);
  host("/bin/echo");
  subscribe([T3]);
  await Promise.all([gone, second]);
});

for (const name of ["adeck-hook", "ryugi-hook"])
  test(`finds subscriptions and the ${name} watcher in Artideck's ~/.artideck store`, async (t) => {
    const { dir, env, hub, subscribe } = setup(t);
    const home = path.join(dir, "home");
    const store = path.join(home, ".artideck");
    fs.mkdirSync(path.join(store, "hook/1.2.3"), { recursive: true });
    fs.renameSync(env.RYUGI_SERVER_HOME, path.join(store, "server"));
    fs.renameSync(env.RYUGI_HOOK_BIN, path.join(store, `hook/1.2.3/${name}`));
    const plugin = path.join(dir, "install/plugins/codex/plugin");
    fs.mkdirSync(path.join(plugin, "skills/artifacts/app"), { recursive: true });
    fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ version: "1.2.3" }));
    fs.writeFileSync(path.join(plugin, "skills/artifacts/app/ryugi.cjs"), "");
    const { RYUGI_SERVER_HOME, RYUGI_HOOK_BIN, ...rest } = env;
    const hello = helloFrom(hub, T3);
    const server = serve({ env: { ...rest, HOME: home, RYUGI_INSTALL_ROOT: path.join(dir, "install") } });
    t.after(() => server.close());
    subscribe([T3], path.join(store, "server"));
    await hello;
  });

// Moves the watcher into a ~/.artideck store so serve resolves it the way it does on a real machine.
function installed(t, name = "adeck-hook") {
  const setupResult = setup(t);
  const { dir, env } = setupResult;
  const home = path.join(dir, "home");
  const store = path.join(home, ".artideck");
  fs.mkdirSync(path.join(store, "hook/1.2.3"), { recursive: true });
  fs.renameSync(env.RYUGI_SERVER_HOME, path.join(store, "server"));
  fs.renameSync(env.RYUGI_HOOK_BIN, path.join(store, `hook/1.2.3/${name}`));
  const plugin = path.join(dir, "install/plugins/codex/plugin");
  fs.mkdirSync(path.join(plugin, "skills/artifacts/app"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ version: "1.2.3" }));
  fs.writeFileSync(path.join(plugin, "skills/artifacts/app/ryugi.cjs"), "");
  const { RYUGI_SERVER_HOME, RYUGI_HOOK_BIN, ...rest } = env;
  return { ...setupResult, store, env: { ...rest, HOME: home, RYUGI_INSTALL_ROOT: path.join(dir, "install") } };
}

test("leaves a PATH that already finds node as it is, so the watcher resolves node the way agents do", async (t) => {
  const { dir, env, hub, store, subscribe } = installed(t);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "node"), "", { mode: 0o755 });
  const hello = helloFrom(hub, T3);
  const server = serve({ env: { ...env, PATH: `${bin}:/usr/bin:/bin` } });
  t.after(() => server.close());
  subscribe([T3], path.join(store, "server"));
  assert.equal((await hello).path, `${bin}:/usr/bin:/bin`);
});

test("finds the watcher through a Claude Code-only install under ~/.claude/skills", async (t) => {
  const { dir, env, hub, store, subscribe } = installed(t);
  const skills = path.join(env.HOME, ".claude/skills");
  fs.mkdirSync(skills, { recursive: true });
  fs.renameSync(path.join(dir, "install/plugins/codex/plugin"), path.join(skills, "adeck-lite"));
  const hello = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  subscribe([T3], path.join(store, "server"));
  await hello;
});

test("puts its own node on a PATH that has none, as under launchd's default PATH", async (t) => {
  const { env, hub, store, subscribe } = installed(t);
  const hello = helloFrom(hub, T3);
  // Not /usr/bin: Linux distributions install node there.
  const server = serve({ env: { ...env, PATH: "/nonexistent/bin" } });
  t.after(() => server.close());
  subscribe([T3], path.join(store, "server"));
  assert.equal((await hello).path, `${path.dirname(process.execPath)}:/nonexistent/bin`);
});

test("moves each session onto the new watcher binary once Artideck is upgraded", async (t) => {
  const { dir, env, hub, store, subscribe } = installed(t);
  const first = helloFrom(hub, T3);
  const server = serve({ env });
  t.after(() => server.close());
  subscribe([T3], path.join(store, "server"));
  await first;
  const stopped = new Promise((resolve) => hub.on("cmd-stop", (_, message) => resolve(message)));
  const upgraded = new Promise((resolve) => hub.on("hello", (key, message) => key === T3 && message.bin.includes("1.2.4") && resolve()));
  fs.mkdirSync(path.join(store, "hook/1.2.4"));
  fs.copyFileSync(path.join(store, "hook/1.2.3/adeck-hook"), path.join(store, "hook/1.2.4/adeck-hook"));
  fs.chmodSync(path.join(store, "hook/1.2.4/adeck-hook"), 0o755);
  fs.writeFileSync(path.join(dir, "install/plugins/codex/plugin/package.json"), JSON.stringify({ version: "1.2.4" }));
  subscribe([T3], path.join(store, "server"));
  const message = await stopped;
  assert.deepEqual([message.host, message.session], ["t3", "thread-1"]);
  await upgraded;
});

test("stops an agent-started watcher whose subscription Artideck has dropped", async (t) => {
  const { dir, env, hub, subscribe } = setup(t);
  const workers = path.join(dir, "cache/ryugi/cmd-comment-watch/workers/t3");
  fs.mkdirSync(workers, { recursive: true });
  const write = (session, pid) => {
    const file = path.join(workers, `${encodeURIComponent(session)}.json`);
    fs.writeFileSync(file, JSON.stringify({ pid, host: "t3", session }));
    const old = new Date(Date.now() - 5 * 60000);
    fs.utimesSync(file, old, old);
  };
  write("dropped", process.pid);
  write("thread-1", process.pid);
  write("dead", 2 ** 22 + 1);
  subscribe([T3]);
  const stops = [];
  hub.on("cmd-stop", (_, message) => stops.push(message.session));
  const server = serve({ env });
  t.after(() => server.close());
  await until(() => stops.includes("dropped"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(stops, ["dropped"]);
});

// The worker file Artideck keeps for the watcher `adeck start` spawned, held by a live stand-in process.
function agentWatcher(t, dir, command) {
  const workers = path.join(dir, "cache/ryugi/cmd-comment-watch/workers/t3");
  fs.mkdirSync(workers, { recursive: true });
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const file = path.join(workers, "thread-1.json");
  fs.writeFileSync(file, JSON.stringify({ pid: holder.pid, host: "t3", session: "thread-1", commandKey: JSON.stringify({ command: [command] }) }));
  const exit = () => {
    holder.kill();
    fs.rmSync(file, { force: true });
  };
  t.after(exit);
  return exit;
}

// A log sink for serve that resolves `seen` on the first line containing `text`.
function logUntil(text) {
  let resolve;
  const seen = new Promise((r) => (resolve = r));
  return { seen, log: (...parts) => parts.join(" ").includes(text) && resolve() };
}

test("waits while an agent-started watcher holds the session and takes over as soon as it exits", async (t) => {
  const { dir, env, hub, subscribe } = setup(t);
  const exit = agentWatcher(t, dir, "/bin/true");
  subscribe([T3]);
  const { seen, log } = logUntil("is held by agent-started watcher");
  const server = serve({ env, log, heldPollMs: 10 });
  t.after(() => server.close());
  await seen;
  assert.deepEqual(hub.hellos, []);
  const hello = helloFrom(hub, T3);
  exit();
  await hello;
});

test("starts its own watcher when the agent-started one runs an older host command", async (t) => {
  const { dir, env, hub, subscribe } = setup(t);
  agentWatcher(t, dir, "/bin/echo");
  subscribe([T3]);
  const hello = helloFrom(hub, T3);
  const server = serve({ env, log: () => {} });
  t.after(() => server.close());
  await hello;
});

test("gives up on a watcher that keeps exiting at once while nothing holds its session", async (t) => {
  const { env, hub, subscribe } = setup(t, QUITTING_WATCHER);
  subscribe([T3]);
  const { seen, log } = logUntil("giving up");
  const eighth = new Promise((resolve) => hub.on("hello", () => hub.hellos.length === 8 && resolve()));
  const server = serve({ env, log, respawnMs: 1, maxRespawnMs: 4 });
  t.after(() => server.close());
  await Promise.all([seen, eighth]);
  assert.equal(hub.hellos.length, 8);
});
