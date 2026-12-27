// How this project asks the T3 CLI about a thread, shared by delivery and serve.
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

// T3's wording for a deleted thread; it is the only way the CLI tells "gone" from "failed".
const GONE = /is no longer available/;

function cli(env = process.env) {
  return {
    t3: env.T3CODE_CLI_PATH || path.join(os.homedir(), ".t3/bin/t3"),
    base: path.resolve(env.T3CODE_HOME || path.join(os.homedir(), ".t3")),
  };
}

// A thread is over once it is archived or settled (T3's "wrapped up"): its feedback no longer wakes it.
const over = (thread) => Boolean(thread.archived || thread.settled);

const showArgs = (base, session, messages) => ["thread", "show", "--base-dir", base, "--json", "--messages", String(messages), session];

// Resolves true once the thread is over or deleted, false while it is open, and null when T3 could not say.
function ended(env, session) {
  const { t3, base } = cli(env);
  return new Promise((resolve) =>
    execFile(t3, showArgs(base, session, 1), { env, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return resolve(GONE.test(String(stderr || stdout || error.message)) ? true : null);
      try {
        resolve(over(JSON.parse(stdout).thread));
      } catch {
        resolve(null);
      }
    }),
  );
}

module.exports = { GONE, cli, over, ended };
