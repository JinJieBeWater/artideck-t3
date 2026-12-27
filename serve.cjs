// Keeps Artideck's own watcher running for every custom-host subscription, from one launchd-owned process.
// The watcher `adeck start` spawns does not come back after a reboot, and it waits on an ended thread until
// feedback arrives; serve covers both. Artideck allows one watcher per session, so serve's exits at once
// while an agent-started one holds it and takes over after that one is gone.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const thread = require("./thread.cjs");

const SYNC_MS = 60000;
const RESPAWN_MS = 1000;
const MAX_RESPAWN_MS = 60000;
// A watcher exits at once when another live watcher already holds its session; back off instead of spinning.
const SETTLED_MS = 10000;
// How long a T3 thread's live-or-ended verdict holds before serve asks again; a reopened thread comes back after it.
const CHECK_MS = 10 * 60000;
// A worker file younger than this may belong to an `adeck start` that has not written its subscription yet.
const ORPHAN_MS = 60000;
// Quick exits in a row, with nothing holding the session, after which serve stops restarting a watcher.
const GIVE_UP_AFTER = 8;
const HELD_POLL_MS = 2000;

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const defaultLog = (...parts) => process.stderr.write(`${new Date().toISOString()} ${parts.join(" ")}\n`);

const newer = (a, b) => {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// Resolves the watcher binary the way Artideck's hook-bin.sh does: the newest managed plugin names the version.
function hook(env) {
  if (env.RYUGI_HOOK_BIN) return { bin: env.RYUGI_HOOK_BIN, env };
  const home = env.HOME || os.homedir();
  const plugins = path.join(env.RYUGI_INSTALL_ROOT || path.join(home, ".local/share/ryugi/install"), "plugins");
  // Artideck 2.x installs Claude Code's plugin under ~/.claude/skills instead of the managed plugins directory.
  const roots = [
    ...(fs.existsSync(plugins) ? fs.readdirSync(plugins) : []).map((name) => path.join(plugins, name, "plugin")),
    ...["adeck", "adeck-lite"].map((name) => path.join(home, ".claude/skills", name)),
  ];
  let best = null;
  for (const root of roots) {
    const version = readJson(path.join(root, "package.json"))?.version;
    if (version && fs.existsSync(path.join(root, "skills/artifacts/app/ryugi.cjs")) && (!best || newer(version, best.version)))
      best = { root, version };
  }
  if (!best) throw Error(`No Artideck plugin under ${plugins} or ~/.claude/skills`);
  // Releases up to 1.116.0 name the binary ryugi-hook.
  const dir = path.join(home, ".artideck/hook", best.version);
  const bin = ["adeck-hook", "ryugi-hook"].map((name) => path.join(dir, name)).find((file) => fs.existsSync(file)) || path.join(dir, "adeck-hook");
  fs.accessSync(bin, fs.constants.X_OK);
  // The watcher starts the hub with the `node` on PATH, and Artideck replaces a hub started by a different node
  // path; keep a PATH that finds node so watchers resolve it as agents do (mise shims), else fall back to ours.
  const hasNode = (env.PATH || "").split(":").filter(Boolean).some((dir) => {
    try {
      fs.accessSync(path.join(dir, "node"), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  const PATH = hasNode ? env.PATH : [path.dirname(process.execPath), env.PATH].filter(Boolean).join(":");
  return { bin, env: { ...env, PATH, RYUGI_PLUGIN_ROOT: best.root } };
}

function serve({ env = process.env, log = defaultLog, respawnMs = RESPAWN_MS, maxRespawnMs = MAX_RESPAWN_MS, checkMs = CHECK_MS, heldPollMs = HELD_POLL_MS } = {}) {
  const home = env.HOME || os.homedir();
  const serverHome = env.RYUGI_SERVER_HOME || path.join(home, ".artideck/server");
  const subscriptionsFile = path.join(serverHome, "agent-subscriptions.json");
  const workersDir = path.join(env.PLUGIN_DATA || path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "ryugi"), "cmd-comment-watch/workers");
  const hostsFile = env.RYUGI_HOSTS_CONFIG || path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "ryugi/config.json");
  const watchers = new Map();
  let closed = false;
  // Artideck unsubscribes a T3 thread only when a delivery finds it gone, so a finished thread with no new feedback
  // stays subscribed; serve asks T3 itself and keeps no watcher for a thread that is archived, settled or deleted.
  const verdicts = new Map();
  const asking = new Set();
  let queue = Promise.resolve();
  function ask(key) {
    if (asking.has(key)) return;
    asking.add(key);
    // One `t3` call at a time, so a cold start with dozens of subscriptions does not fork dozens at once.
    queue = queue
      .then(() => thread.ended(env, key.slice(key.indexOf(":") + 1)))
      .then((ended) => {
        asking.delete(key);
        // T3 could not say: keep the watcher and ask again on the next sync.
        if (closed || ended === null) return;
        const was = verdicts.get(key)?.ended;
        verdicts.set(key, { ended, at: Date.now() });
        if (ended) stopAgentWatcher(key);
        if (was === ended) return;
        if (ended) log("thread", key, "ended in T3; not watching it");
        else if (was) log("thread", key, "is back in T3; watching it again");
        sync();
      });
  }

  // `adeck start` spawns its watcher detached, outside serve's children; Artideck's cmd-stop ends whichever holds the session.
  function stopAgentWatcher(key) {
    const at = key.indexOf(":");
    let child;
    try {
      const { bin, env: childEnv } = hook(env);
      child = spawn(bin, ["cmd-stop"], { env: childEnv, stdio: ["pipe", "ignore", "inherit"] });
    } catch (error) {
      return log("cannot stop watcher for", key, error.message);
    }
    child.once("error", (error) => log("cmd-stop", key, error.message));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ host: key.slice(0, at), session: key.slice(at + 1) }));
  }

  function restart(key, watcher, settled) {
    watcher.delay = settled ? respawnMs : Math.min(watcher.delay * 2, maxRespawnMs);
    watcher.timer = setTimeout(() => start(key, watcher), watcher.delay);
  }

  // The live watcher `adeck start` spawned for this session, from Artideck's worker file. One running an older host
  // command does not count: Artideck lets a watcher with the current command replace it.
  function holder(key, config) {
    const at = key.indexOf(":");
    const worker = readJson(path.join(workersDir, key.slice(0, at), `${encodeURIComponent(key.slice(at + 1))}.json`));
    if (!Number.isInteger(worker?.pid)) return null;
    try {
      process.kill(worker.pid, 0);
    } catch (error) {
      if (error.code !== "EPERM") return null;
    }
    let ran = {};
    try {
      ran = JSON.parse(worker.commandKey) || {};
    } catch {}
    const host = JSON.parse(config);
    return Object.keys(ran).every((field) => JSON.stringify(ran[field]) === JSON.stringify(host[field])) ? worker.pid : null;
  }

  function start(key, watcher) {
    watcher.timer = null;
    if (watcher.gaveUp) return;
    // Checking the holder's pid every few seconds takes the session over soon after it exits. A second directory
    // watch would not: macOS feeds every directory watch through one FSEvents stream that drops events as one joins.
    const pid = holder(key, watcher.config);
    if (pid) {
      if (watcher.heldBy !== pid) log("watcher", key, `is held by agent-started watcher ${pid}; waiting for it to exit`);
      Object.assign(watcher, { heldBy: pid, delay: respawnMs, quick: 0 });
      watcher.timer = setTimeout(() => start(key, watcher), heldPollMs);
      return;
    }
    watcher.heldBy = null;
    const at = key.indexOf(":");
    let child;
    try {
      const { bin, env: childEnv } = hook(env);
      watcher.bin = bin;
      child = spawn(bin, ["watch", "cmd"], { cwd: watcher.project, env: childEnv, stdio: ["pipe", "ignore", "inherit"] });
    } catch (error) {
      log("cannot start watcher for", key, error.message);
      return restart(key, watcher, false);
    }
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ host: key.slice(0, at), session: key.slice(at + 1), project: watcher.project }));
    const startedAt = Date.now();
    watcher.child = child;
    child.once("error", (error) => log("watcher", key, error.message));
    child.once("close", (code, signal) => {
      watcher.child = null;
      if (closed || watchers.get(key) !== watcher) return;
      const settled = Date.now() - startedAt >= SETTLED_MS;
      watcher.quick = settled ? 0 : watcher.quick + 1;
      if (watcher.quick >= GIVE_UP_AFTER) {
        watcher.gaveUp = true;
        return log("watcher", key, "keeps exiting at once with nothing holding its session; giving up until its host config or Artideck changes, or serve restarts");
      }
      const capped = watcher.delay === maxRespawnMs;
      restart(key, watcher, settled);
      if (watcher.delay !== maxRespawnMs) return log("watcher", key, "exited", signal || code, "restarting in", `${watcher.delay}ms`);
      // At the cap this is usually a session another live watcher holds; one line is enough.
      if (!capped) log("watcher", key, "exited", signal || code, "restarting in", `${watcher.delay}ms (quiet until it stays up)`);
    });
  }

  function stop(key) {
    const watcher = watchers.get(key);
    watchers.delete(key);
    clearTimeout(watcher.timer);
    watcher.child?.kill();
  }

  // Artideck drops a subscription without ending the watcher `adeck start` spawned for it, which then runs until reboot.
  const swept = new Set();
  function sweep(hosts, subscriptions) {
    for (const host of Object.keys(hosts)) {
      const dir = path.join(workersDir, host);
      for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const file = path.join(dir, name);
        const worker = readJson(file);
        const key = `${host}:${worker?.session}`;
        if (typeof worker?.session !== "string" || key in subscriptions || swept.has(`${key} ${worker.pid}`)) continue;
        try {
          if (Date.now() - fs.statSync(file).mtimeMs < ORPHAN_MS) continue;
          process.kill(worker.pid, 0);
        } catch {
          continue;
        }
        swept.add(`${key} ${worker.pid}`);
        log("watcher", key, "has no subscription; stopping it");
        stopAgentWatcher(key);
      }
    }
  }

  function sync() {
    const hosts = readJson(hostsFile)?.hosts || {};
    const wanted = new Map();
    const subscriptions = readJson(subscriptionsFile) || {};
    for (const [key, value] of Object.entries(subscriptions)) {
      const host = hosts[key.slice(0, key.indexOf(":"))];
      const project = value?.items?.[0]?.project;
      if (!host || typeof project !== "string") continue;
      if (host.env === "T3CODE_THREAD_ID") {
        const verdict = verdicts.get(key);
        if (!verdict || Date.now() - verdict.at >= checkMs) ask(key);
        if (verdict?.ended) continue;
      }
      wanted.set(key, { project, config: JSON.stringify(host) });
    }
    for (const key of verdicts.keys()) if (!(key in subscriptions)) verdicts.delete(key);
    sweep(hosts, subscriptions);
    let bin = null;
    try {
      bin = hook(env).bin;
    } catch {}
    // A changed host config restarts the watcher so it runs the new command.
    for (const [key, watcher] of watchers) {
      if (wanted.get(key)?.config !== watcher.config) stop(key);
      // After an Artideck upgrade every running watcher, the agent-started ones too, stays on the old binary until ended.
      else if (bin && watcher.bin && watcher.bin !== bin) {
        log("watcher", key, "moving to", bin);
        stop(key);
        stopAgentWatcher(key);
      }
    }
    for (const [key, { project, config }] of wanted) {
      if (watchers.has(key)) continue;
      const watcher = { project, config, child: null, timer: null, delay: respawnMs, quick: 0, heldBy: null, gaveUp: false };
      watchers.set(key, watcher);
      start(key, watcher);
    }
  }

  // The hub rewrites the file by rename, so watch its directory; the interval also picks up host config edits.
  let debounce = null;
  fs.mkdirSync(serverHome, { recursive: true });
  const fileWatcher = fs.watch(serverHome, (_, name) => {
    if (name !== "agent-subscriptions.json") return;
    clearTimeout(debounce);
    debounce = setTimeout(sync, 200);
  });
  const timer = setInterval(sync, SYNC_MS);
  sync();

  return {
    close() {
      closed = true;
      clearTimeout(debounce);
      clearInterval(timer);
      fileWatcher.close();
      for (const key of [...watchers.keys()]) stop(key);
    },
  };
}

module.exports = { serve };

if (require.main === module) {
  const server = serve();
  defaultLog("serving");
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      server.close();
      process.exit(0);
    });
}
