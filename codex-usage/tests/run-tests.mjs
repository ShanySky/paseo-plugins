import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDist = path.join(rootDir, ".test-dist");
const tscPath = path.join(rootDir, "node_modules", "typescript", "bin", "tsc");
const loaderUrl = pathToFileURL(path.join(rootDir, "tests", "esm-loader.mjs")).href;

function cleanup() {
  try {
    rmSync(testDist, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

cleanup();
try {
  const compile = spawnSync(process.execPath, [tscPath, "-p", "tsconfig.test.json"], {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (compile.status !== 0) {
    process.exitCode = compile.status ?? 1;
  } else {
    writeFileSync(path.join(testDist, "package.json"), JSON.stringify({ type: "module" }), "utf8");

    const run = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,import { register } from "node:module"; register(${JSON.stringify(loaderUrl)});`,
        "--test",
        "--test-timeout=15000",
        path.join(testDist, "tests", "unit.test.js"),
      ],
      {
        cwd: rootDir,
        stdio: "inherit",
        timeout: 30_000,
      },
    );
    if (run.error) {
      console.error("Test runner error:", run.error.message);
      process.exitCode = 1;
    } else {
      process.exitCode = run.status ?? 1;
    }
  }
} finally {
  cleanup();
}
