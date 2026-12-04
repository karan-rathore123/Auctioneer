import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(apiDir, "../..");

let server;
let serverLog;
let startedDocker = false;

function firstAddr(env, port) {
  const raw = env.REDIS_ADDR || env.REDIS_ADDRS || `127.0.0.1:${port}`;
  return raw.split(",")[0].trim();
}

function checkFirstAddr() {
  assert.equal(firstAddr({ REDIS_ADDR: "a:1", REDIS_ADDRS: "b:2" }, "6379"), "a:1");
  assert.equal(firstAddr({ REDIS_ADDRS: " b:2 , c:3" }, "6379"), "b:2");
  assert.equal(firstAddr({}, "6379"), "127.0.0.1:6379");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(port) });
    let settled = false;
    const done = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(400);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function go(args, extraEnv = {}) {
  const result = spawnSync("go", args, {
    cwd: apiDir,
    stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "0", ...extraEnv },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`go ${args[0]} exited ${result.status}`);
}

function stop(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill();
  } catch {}
}

function closeFd(fd) {
  if (fd == null) return;
  try {
    fs.closeSync(fd);
  } catch {}
}

function cleanup() {
  if (cleanup.done) return;
  cleanup.done = true;
  stop(server);
  closeFd(serverLog);
  if (startedDocker) spawnSync("docker", ["compose", "stop"], { cwd: repoRoot, stdio: "ignore" });
}

async function waitPort(port) {
  for (let i = 0; i < 50; i++) {
    if (await portOpen(port)) return;
    await sleep(100);
  }
  throw new Error(`Redis did not listen on 127.0.0.1:${port}`);
}

async function startRedis(port) {
  if (await portOpen(port)) {
    console.log(`==> Redis already listening on 127.0.0.1:${port}`);
    return;
  }
  console.log("==> Start Redis (docker compose)");
  const result = spawnSync("docker", ["compose", "up", "-d"], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, REDIS_PORT: String(port) },
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Redis is not on 127.0.0.1:${port}. Start it with docker compose up -d from the repo root.`);
  }
  startedDocker = true;
  await waitPort(port);
}

async function waitHttp(url, logPath) {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(250);
  }
  if (logPath) {
    try {
      console.error(fs.readFileSync(logPath, "utf8"));
    } catch {}
  }
  throw new Error(`timed out waiting for ${url}`);
}

function startServer() {
  const bin = path.join(apiDir, "bin", `server${process.platform === "win32" ? ".exe" : ""}`);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  go(["build", "-o", bin, "./cmd/server"]);
  const logPath = path.join(os.tmpdir(), "auction_api.log");
  serverLog = fs.openSync(logPath, "w");
  server = spawn(bin, [], {
    cwd: apiDir,
    env: { ...process.env, CGO_ENABLED: "0", AUCTION_GRPC_ADDR: ":8081", AUCTION_HTTP_ADDR: ":8080" },
    stdio: ["ignore", serverLog, serverLog],
  });
  return logPath;
}

async function all() {
  const redisPort = process.env.REDIS_PORT || "6379";
  const redisAddr = firstAddr(process.env, redisPort);
  const grpcAddr = process.env.GRPC_ADDR || "127.0.0.1:8081";
  const httpAddr = process.env.HTTP_ADDR || "127.0.0.1:8080";
  const requests = process.env.REQUESTS || "1000000";
  const concurrency = process.env.CONCURRENCY || "512";
  const rpcTimeout = process.env.RPC_TIMEOUT_MS || "500";
  const soakRuns = Number(process.env.SOAK_RUNS || "3");

  console.log(`==> API dir: ${apiDir}`);
  console.log("==> 1) Static checks");
  go(["vet", "./..."]);
  go(["test", "./..."]);

  console.log("==> 2) Start Redis");
  await startRedis(redisPort);

  console.log("==> 3) Start API server");
  const logPath = startServer();

  console.log("==> 4) Wait for readiness");
  await waitHttp(`http://${httpAddr}/readyz`, logPath);
  console.log("Server ready.");

  console.log("==> 5) Integration test (Redis-backed)");
  go(["test", "./internal/engine", "-run", "RedisStorePlaceBidIntegration", "-v"], { REDIS_ADDR: redisAddr });

  console.log("==> 6) Micro benchmark (go test -bench)");
  go(["test", "-run", "^$", "-bench", "BenchmarkRedisPlaceBid", "-benchmem", "./bench"], { REDIS_ADDR: redisAddr });

  const load = (auctionId) => {
    const args = [
      "run",
      "./bench/loadtest",
      `--grpc_addr=${grpcAddr}`,
      `--requests=${requests}`,
      `--concurrency=${concurrency}`,
      `--rpc_timeout_ms=${rpcTimeout}`,
    ];
    if (auctionId) args.push(`--auction_id=${auctionId}`);
    go(args);
  };

  console.log("==> 7) 1M load test (single run)");
  load();

  console.log(`==> 8) Soak runs (${soakRuns}x)`);
  for (let i = 1; i <= soakRuns; i++) {
    console.log(`--- Soak run ${i}/${soakRuns} ---`);
    load(`load-auction-soak-${i}`);
  }

  console.log("==> 9) Metrics snapshot");
  const body = await (await fetch(`http://${httpAddr}/metrics`)).text();
  const keep = /auction_bid_requests_total|auction_bid_latency_seconds_bucket|auction_redis_breaker_open|auction_inflight_bids/;
  for (const line of body.split("\n")) {
    if (keep.test(line)) console.log(line);
  }
  console.log("All benchmark/test stages completed.");
}

checkFirstAddr();

process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

const cmd = process.argv[2] || "all";
try {
  if (cmd === "test") {
    go(["test", "./..."]);
  } else if (cmd === "bench") {
    const extra = {};
    if (!process.env.REDIS_ADDR && !process.env.REDIS_ADDRS) extra.REDIS_ADDR = "127.0.0.1:6379";
    go(["test", "-bench=.", "-benchmem", "./bench/..."], extra);
  } else if (cmd === "all") {
    await all();
  } else {
    throw new Error(`unknown command ${cmd}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  cleanup();
}
