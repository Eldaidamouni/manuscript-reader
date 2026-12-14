import { spawn } from "node:child_process";
import { once } from "node:events";

export async function startReader(dataDir: string, overrides: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts", "--dev"], {
    // Imports may look up a DOI, so tests use the offline reference provider unless they choose another.
    env: { ...process.env, READER_DATA_DIR: dataDir, READER_PORT: "0", REFERENCES_PROVIDER: "fake", ...overrides },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stopped = once(child, "exit");
  let output = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  let url: string;
  try {
    url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Reader did not start. ${output}`)), 10_000);
      void stopped.then(() => reject(new Error(`Reader exited before starting. ${output}`)), reject)
        .finally(() => clearTimeout(timer));
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        const address = stdout.match(/Reader is available at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        if (!address) return;
        clearTimeout(timer);
        resolve(address);
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    url,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await stopped;
    },
  };
}
