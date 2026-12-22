import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { test } from "node:test";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import contribute from "../index.server";
import { readCodexAuth } from "../server/auth";
import { httpGetText } from "../server/http";
import { parseWindowsProxyOutput, resolveProxyForUrl, shouldBypassProxy } from "../server/proxy";
import { readLatestSessionSnapshot } from "../server/sessions";
import { CodexUsageSource, DEFAULT_CACHE_TTL_MS } from "../server/usage";
import { parseWhamUsageResponse } from "../server/wham";
import type { CodexUsageInput } from "../shared/input";

function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.test-sig`;
}

function createTempCodexHome(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-usage-test-"));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function writeAuthFile(
  codexHome: string,
  options: {
    expSec: number;
    accountId?: string;
    email?: string;
    tokenNonce?: string;
    trailingSpaces?: string;
  },
) {
  const accountId = options.accountId ?? "acct_test_12345";
  const accessToken = createFakeJwt({
    exp: options.expSec,
    nonce: options.tokenNonce ?? "v1",
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    "https://api.openai.com/profile": { email: options.email ?? "tester@example.com" },
  });
  const json = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: accessToken,
      account_id: accountId,
    },
  });
  writeFileSync(
    path.join(codexHome, "auth.json"),
    `${json}${options.trailingSpaces ?? ""}`,
    "utf8",
  );
  return { accessToken, accountId };
}

function makeAuthInput(codexHome: string, accountKey = "acct_test_12345"): CodexUsageInput {
  return { codexHome, accountKey, mode: "auth" };
}

function writeSessionJsonl(
  codexHome: string,
  relPath: string,
  lines: string[],
  mtimeMs?: number,
) {
  const fullPath = path.join(codexHome, "sessions", relPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `${lines.join("\n")}\n`, "utf8");
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    utimesSync(fullPath, dt, dt);
  }
}

test("parseWhamUsageResponse parses 5h/7d windows, filters empty window objects, and preserves 0%", () => {
  const payload = JSON.stringify({
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 36,
        limit_window_seconds: 18000,
        reset_at: 1797068530,
      },
      secondary_window: {
        used_percent: 0,
        limit_window_seconds: 604800,
        reset_at: 1797655330,
      },
    },
    credits: {
      has_credits: true,
      unlimited: false,
      balance: "60446.8462290000",
    },
  });

  const parsed = parseWhamUsageResponse(`\uFEFF${payload}`, "2026-12-12T06:00:00.000Z");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  assert.equal(parsed.report.status, "available");
  assert.equal(parsed.report.planLabel, "plus");
  assert.equal(parsed.report.observedAt, "2026-12-12T06:00:00.000Z");
  assert.equal(parsed.report.windows.length, 2);

  assert.equal(parsed.report.windows[0]?.id, "five_hour");
  assert.equal(parsed.report.windows[0]?.usedPct, 36);
  assert.equal(parsed.report.windows[0]?.remainingPct, 64);
  assert.equal(parsed.report.windows[0]?.resetsAt, new Date(1797068530 * 1000).toISOString());
  assert.equal(parsed.report.windows[0]?.durationSeconds, 18000);
  assert.equal(parsed.report.windows[0]?.summary, true);

  assert.equal(parsed.report.windows[1]?.id, "weekly");
  assert.equal(parsed.report.windows[1]?.usedPct, 0);
  assert.equal(parsed.report.windows[1]?.remainingPct, 100);
  assert.equal(parsed.report.windows[1]?.durationSeconds, 604800);
  assert.equal(parsed.report.windows[1]?.summary, true);

  assert.equal(parsed.report.balances?.[0]?.id, "credits");
  assert.equal(parsed.report.balances?.[0]?.unit, "credits");
  assert.equal(parsed.report.balances?.[0]?.remaining, 60446.846229);

  // Empty window object {} must be dropped so it does not mask fallback
  const emptyWin = parseWhamUsageResponse(
    JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: {} } }),
  );
  assert.equal(emptyWin.ok, true);
  if (emptyWin.ok) {
    assert.equal(emptyWin.report.windows.length, 0);
  }
});

test("parseWhamUsageResponse flags HTML and invalid JSON cleanly", () => {
  const html = parseWhamUsageResponse("<!DOCTYPE html><html>Just a moment...</html>");
  assert.deepEqual(html, { ok: false, kind: "non_json" });

  const broken = parseWhamUsageResponse("{bad json");
  assert.deepEqual(broken, { ok: false, kind: "non_json" });

  const arr = parseWhamUsageResponse("[1, 2, 3]");
  assert.deepEqual(arr, { ok: false, kind: "invalid_schema" });
});

test("cache hit within 12 minutes, expiration refresh, and concurrent dedup", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400 });

    assert.ok(DEFAULT_CACHE_TTL_MS >= 10 * 60_000 && DEFAULT_CACHE_TTL_MS <= 15 * 60_000);

    let remoteCalls = 0;
    const source = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => {
        remoteCalls++;
        const used = remoteCalls === 1 ? 15 : 22;
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: used,
                limit_window_seconds: 18000,
                reset_at: Math.floor(nowMs / 1000) + 18000,
              },
            },
            credits: { balance: "100.5" },
          }),
        };
      },
    });

    assert.equal(source.registration().cacheTtlMs, DEFAULT_CACHE_TTL_MS);

    const input = makeAuthInput(tmp.dir);
    const [r1, r2, r3] = await Promise.all([
      source.fetch(input),
      source.fetch(input),
      source.fetch(input),
    ]);
    assert.equal(remoteCalls, 1);
    assert.equal(r1.status, "available");
    assert.equal(r2.status, "available");
    assert.equal(r3.status, "available");
    if (r1.status === "available") {
      assert.equal(r1.windows[0]?.usedPct, 15);
    }

    nowMs += DEFAULT_CACHE_TTL_MS - 1_000;
    const r4 = await source.fetch(input);
    assert.equal(remoteCalls, 1);
    assert.equal(r4.status, "available");

    nowMs += 2_000;
    const r5 = await source.fetch(input);
    assert.equal(remoteCalls, 2);
    assert.equal(r5.status, "available");
    if (r5.status === "available") {
      assert.equal(r5.windows[0]?.usedPct, 22);
    }

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("account switch and logout isolate cache while same-account token rotation keeps cooldown", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_A",
      tokenNonce: "a1",
    });

    let remoteCalls = 0;
    const source = new CodexUsageSource({
      now: () => nowMs,
      env: { CODEX_HOME: tmp.dir },
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => {
        remoteCalls++;
        const isCallOne = remoteCalls === 1;
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: isCallOne ? 10 : 80,
                limit_window_seconds: 18000,
                reset_at: Math.floor(nowMs / 1000) + 18000,
              },
            },
            credits: { balance: isCallOne ? "1000" : "50" },
          }),
        };
      },
    });

    const discA = await source.discover({ kind: "global" });
    assert.equal(discA.length, 1);
    const inputA = discA[0]!.input as CodexUsageInput;
    assert.equal(inputA.accountKey, "acct_A");

    const repA = await source.fetch(inputA);
    assert.equal(remoteCalls, 1);
    assert.equal(repA.status, "available");
    if (repA.status === "available") {
      assert.equal(repA.balances?.[0]?.remaining, 1000);
    }

    // Same account A rotates token -> keeps 12-min cooldown cache
    nowMs += 30_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_A",
      tokenNonce: "a2",
    });
    const repARotated = await source.fetch(inputA);
    assert.equal(remoteCalls, 1);
    assert.equal(repARotated.status, "available");
    if (repARotated.status === "available") {
      assert.equal(repARotated.balances?.[0]?.remaining, 1000);
    }

    // Switch to account B -> discover returns B, fetch(B) gets B, fetch(A) does not return B or stale A
    nowMs += 30_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_B",
      tokenNonce: "b1",
    });
    const discB = await source.discover({ kind: "global" });
    assert.equal(discB[0]?.key, "acct_B");
    const inputB = discB[0]!.input as CodexUsageInput;

    const repB = await source.fetch(inputB);
    assert.equal(remoteCalls, 2);
    assert.equal(repB.status, "available");
    if (repB.status === "available") {
      assert.equal(repB.balances?.[0]?.remaining, 50);
    }

    const staleA = await source.fetch(inputA);
    assert.equal(staleA.status, "unavailable");

    // Logout removes auth.json -> fetching B must invalidate cache instead of returning 50 credits
    unlinkSync(path.join(tmp.dir, "auth.json"));
    const loggedOutB = await source.fetch(inputB);
    assert.equal(loggedOutB.status, "unavailable");
    if (loggedOutB.status === "unavailable") {
      assert.equal(loggedOutB.problem.kind, "no_quota");
      assert.match(loggedOutB.problem.detail, /codex login/);
    }

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("proxy resolution handles env vars, NO_PROXY, Windows WinINET registry, and preserves SOCKS scheme", async () => {
  const target = new URL("https://chatgpt.com/backend-api/wham/usage");

  assert.equal(
    await resolveProxyForUrl(target, {
      env: { HTTPS_PROXY: "http://127.0.0.1:7897", HTTP_PROXY: "http://127.0.0.1:9999" },
      platform: "linux",
    }),
    "http://127.0.0.1:7897/",
  );

  assert.equal(
    await resolveProxyForUrl(target, {
      env: { HTTPS_PROXY: "127.0.0.1:7897", NO_PROXY: "localhost,.chatgpt.com" },
      platform: "linux",
    }),
    null,
  );

  assert.equal(shouldBypassProxy(target, "*.openai.com,chatgpt.com"), true);
  assert.equal(shouldBypassProxy(target, "<local>;127.*;*.local"), false);

  const winOutputSimple = [
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    127.0.0.1:7897",
    "    ProxyOverride    REG_SZ    localhost;127.*;<local>",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(winOutputSimple, target), "http://127.0.0.1:7897/");

  const winOutputProto = [
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:7897",
    "    ProxyOverride    REG_SZ    *.internal.local",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(winOutputProto, target), "http://127.0.0.1:7897/");

  // SOCKS-only WinINET entry must preserve socks5 scheme rather than masquerading as http://
  const winOutputSocks = [
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    socks=127.0.0.1:1080",
  ].join("\r\n");
  const parsedSocks = parseWindowsProxyOutput(winOutputSocks, target);
  assert.equal(parsedSocks, "socks5://127.0.0.1:1080");
  await assert.rejects(
    httpGetText("https://chatgpt.com/backend-api/wham/usage", { proxyUrl: parsedSocks }),
    /Unsupported proxy scheme: socks5:/,
  );

  // When CodexUsageSource sees socks5 proxy, it gracefully degrades to local sessions
  const tmp = createTempCodexHome();
  try {
    const nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400 });
    writeSessionJsonl(tmp.dir, "2026/12/12/rollout-socks.jsonl", [
      JSON.stringify({
        timestamp: "2026-12-12T05:55:00.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 33, window_minutes: 300, resets_at: 1797068530 },
          },
        },
      }),
    ]);
    const socksSource = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "win32",
      resolveProxy: async () => parsedSocks,
    });
    const report = await socksSource.fetch(makeAuthInput(tmp.dir));
    assert.equal(report.status, "available");
    if (report.status === "available") {
      assert.equal(report.windows[0]?.usedPct, 33);
      assert.match(report.details?.[0]?.value ?? "", /暂不支持当前代理协议/);
    }
    socksSource.dispose();
  } finally {
    tmp.cleanup();
  }

  const winOutputBypass = [
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    127.0.0.1:7897",
    "    ProxyOverride    REG_SZ    chatgpt.com;*.openai.com",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(winOutputBypass, target), null);
  assert.equal(
    parseWindowsProxyOutput(winOutputBypass, new URL("https://api.openai.com/v1/models")),
    null,
  );
  assert.equal(
    parseWindowsProxyOutput(
      [
        "    ProxyEnable    REG_DWORD    0x1",
        "    ProxyServer    REG_SZ    127.0.0.1:7897",
        "    ProxyOverride    REG_SZ    *.chatgpt.com",
      ].join("\r\n"),
      target,
    ),
    "http://127.0.0.1:7897/",
  );
});

test("httpGetText tunnels through CONNECT proxy, rejects invalid headers safely without escaping callbacks, and never leaks secrets", async () => {
  let seenRemotePort: number | undefined;
  let proxyOutgoingPort: number | undefined;
  const targetServer = http.createServer((req, res) => {
    seenRemotePort = req.socket.remotePort;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, authSeen: Boolean(req.headers.authorization) }));
  });

  const trackedSockets = new Set<Duplex>();
  const trackSocket = (socket: Duplex) => {
    trackedSockets.add(socket);
    socket.once("close", () => trackedSockets.delete(socket));
  };

  let seenProxyAuth = "";
  let failTunnel = false;
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on("connection", trackSocket);
  targetServer.on("connection", trackSocket);
  proxyServer.on("connect", (req, clientSocket, head) => {
    trackSocket(clientSocket);
    seenProxyAuth = String(req.headers["proxy-authorization"] ?? "");
    if (failTunnel) {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const [host, portStr] = (req.url ?? "").split(":");
    const serverSocket = net.connect(Number(portStr), host, () => {
      proxyOutgoingPort = serverSocket.localPort;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) {
        serverSocket.write(head);
      }
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    trackSocket(serverSocket);
    serverSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => serverSocket.destroy());
  });

  await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));

  try {
    const targetAddr = targetServer.address() as { port: number };
    const proxyAddr = proxyServer.address() as { port: number };

    const res = await httpGetText(`http://127.0.0.1:${targetAddr.port}/wham/usage`, {
      proxyUrl: `http://proxyUser:superSecretPass@127.0.0.1:${proxyAddr.port}`,
      headers: { Authorization: "Bearer superSecretBearerToken" },
      timeoutMs: 5000,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), { ok: true, authSeen: true });
    assert.ok(proxyOutgoingPort !== undefined);
    assert.equal(seenRemotePort, proxyOutgoingPort);
    assert.equal(
      seenProxyAuth,
      `Basic ${Buffer.from("proxyUser:superSecretPass").toString("base64")}`,
    );

    // Header containing embedded CRLF must reject safely without throwing uncaught exceptions or echoing secret
    await assert.rejects(
      httpGetText(`http://127.0.0.1:${targetAddr.port}/wham/usage`, {
        proxyUrl: `http://proxyUser:superSecretPass@127.0.0.1:${proxyAddr.port}`,
        headers: { Authorization: "Bearer secretBad\r\nTokenValue" },
        timeoutMs: 5000,
      }),
      (err: Error) => {
        assert.match(err.message, /Invalid request header value/);
        assert.ok(!err.message.includes("secretBad"));
        assert.ok(!err.message.includes("TokenValue"));
        assert.ok(!err.message.includes("superSecretPass"));
        return true;
      },
    );

    failTunnel = true;
    await assert.rejects(
      httpGetText(`http://127.0.0.1:${targetAddr.port}/wham/usage`, {
        proxyUrl: `http://proxyUser:superSecretPass@127.0.0.1:${proxyAddr.port}`,
        headers: { Authorization: "Bearer superSecretBearerToken" },
        timeoutMs: 5000,
      }),
      (err: Error) => {
        assert.match(err.message, /Proxy CONNECT returned HTTP 502/);
        assert.ok(!err.message.includes("superSecretPass"));
        assert.ok(!err.message.includes("superSecretBearerToken"));
        return true;
      },
    );
  } finally {
    for (const socket of trackedSockets) {
      socket.destroy();
    }
    trackedSockets.clear();
    proxyServer.closeAllConnections?.();
    targetServer.closeAllConnections?.();
    await Promise.all([
      new Promise<void>((resolve) => proxyServer.close(() => resolve())),
      new Promise<void>((resolve) => targetServer.close(() => resolve())),
    ]);
  }
});

test("zero-retry fallback handles 401/403 HTML challenge vs JSON auth error, empty windows, and mtime-only rewrites", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400, tokenNonce: "tok1" });

    writeSessionJsonl(tmp.dir, "2026/12/12/rollout-test.jsonl", [
      JSON.stringify({
        timestamp: "2026-12-12T05:55:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 42, window_minutes: 300, resets_at: 1797068530 },
            secondary: { used_percent: 9, window_minutes: 10080, resets_at: 1797655330 },
            credits: { balance: "512.25" },
          },
        },
      }),
    ]);

    // 401 and 403 HTML challenges must classify as Cloudflare/non-JSON (NOT codex login)
    for (const statusCode of [401, 403]) {
      let calls = 0;
      const htmlChallengeSource = new CodexUsageSource({
        now: () => nowMs,
        env: {},
        platform: "linux",
        resolveProxy: async () => null,
        httpGet: async () => {
          calls++;
          return {
            status: statusCode,
            contentType: "text/html",
            text: "<!DOCTYPE html><html><title>Just a moment...</title></html>",
          };
        },
      });
      const report = await htmlChallengeSource.fetch(makeAuthInput(tmp.dir));
      assert.equal(calls, 1);
      assert.equal(report.status, "available");
      if (report.status === "available") {
        assert.equal(report.windows[0]?.usedPct, 42);
        assert.match(report.details?.[0]?.value ?? "", /Cloudflare\/风控非 JSON 拦截/);
        assert.ok(!report.details?.[0]?.value.includes("codex login"));
      }
      htmlChallengeSource.dispose();
    }

    // 401 and 403 JSON auth failures: prompt codex login, and mtime/whitespace rewrite with identical token MUST NOT bypass 12-min cooldown
    for (const statusCode of [401, 403]) {
      writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400, tokenNonce: "tok1" });
      let authFailCalls = 0;
      const authSource = new CodexUsageSource({
        now: () => nowMs,
        env: {},
        platform: "linux",
        resolveProxy: async () => null,
        httpGet: async () => {
          authFailCalls++;
          if (authFailCalls === 1) {
            return {
              status: statusCode,
              contentType: "application/json",
              text: JSON.stringify({ detail: "token_expired" }),
            };
          }
          return {
            status: 200,
            contentType: "application/json",
            text: JSON.stringify({
              plan_type: "plus",
              rate_limit: {
                primary_window: { used_percent: 11, limit_window_seconds: 18000, reset_at: 1797068530 },
              },
            }),
          };
        },
      });

      const first = await authSource.fetch(makeAuthInput(tmp.dir));
      assert.equal(authFailCalls, 1);
      assert.equal(first.status, "available");
      if (first.status === "available") {
        assert.match(first.details?.[0]?.value ?? "", /codex login/);
      }

      // Touch mtime + trailing spaces with same token -> still 1 call
      nowMs += 10_000;
      writeAuthFile(tmp.dir, {
        expSec: Math.floor((nowMs - 10_000) / 1000) + 86400,
        tokenNonce: "tok1",
        trailingSpaces: "   \n",
      });
      await authSource.fetch(makeAuthInput(tmp.dir));
      assert.equal(authFailCalls, 1);

      // Genuine new token -> immediately retries once and recovers
      nowMs += 10_000;
      writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400, tokenNonce: "tok2" });
      const recovered = await authSource.fetch(makeAuthInput(tmp.dir));
      assert.equal(authFailCalls, 2);
      assert.equal(recovered.status, "available");
      if (recovered.status === "available") {
        assert.equal(recovered.windows[0]?.usedPct, 11);
      }
      authSource.dispose();
    }

    // 200 JSON with empty primary_window: {} falls back to session snapshot instead of caching empty report
    let emptyWinCalls = 0;
    const emptyWinSource = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => {
        emptyWinCalls++;
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: {} } }),
        };
      },
    });
    const emptyFallback = await emptyWinSource.fetch(makeAuthInput(tmp.dir));
    assert.equal(emptyWinCalls, 1);
    assert.equal(emptyFallback.status, "available");
    if (emptyFallback.status === "available") {
      assert.equal(emptyFallback.windows[0]?.usedPct, 42);
      assert.match(emptyFallback.details?.[0]?.value ?? "", /本地会话最近额度快照/);
    }
    emptyWinSource.dispose();

    // Network error without session snapshot returns error with retryAt
    const emptyHome = createTempCodexHome();
    try {
      writeAuthFile(emptyHome.dir, { expSec: Math.floor(nowMs / 1000) + 86400 });
      let netCalls = 0;
      const netErrSource = new CodexUsageSource({
        now: () => nowMs,
        env: {},
        platform: "linux",
        resolveProxy: async () => null,
        httpGet: async () => {
          netCalls++;
          throw new Error("Request timed out after 12000ms");
        },
      });
      const errReport = await netErrSource.fetch(makeAuthInput(emptyHome.dir));
      assert.equal(netCalls, 1);
      assert.equal(errReport.status, "error");
      if (errReport.status === "error") {
        assert.match(errReport.error, /请求超时/);
        assert.equal(errReport.retryAt, new Date(nowMs + DEFAULT_CACHE_TTL_MS).toISOString());
      }
      await netErrSource.fetch(makeAuthInput(emptyHome.dir));
      assert.equal(netCalls, 1);
      netErrSource.dispose();
    } finally {
      emptyHome.cleanup();
    }
  } finally {
    tmp.cleanup();
  }
});

test("expired JWT skips remote fetch, falls back to sessions, guides codex login, and recovers after re-login", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) - 60, tokenNonce: "expired" });
    writeSessionJsonl(tmp.dir, "2026/12/12/rollout-expired.jsonl", [
      JSON.stringify({
        timestamp: "2026-12-12T05:50:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 70, window_minutes: 300, resets_at: 1797068530 },
          },
        },
      }),
    ]);

    let remoteCalls = 0;
    const source = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => {
        remoteCalls++;
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 1797068530 },
            },
          }),
        };
      },
    });

    const expiredReport = await source.fetch(makeAuthInput(tmp.dir));
    assert.equal(remoteCalls, 0);
    assert.equal(expiredReport.status, "available");
    if (expiredReport.status === "available") {
      assert.equal(expiredReport.windows[0]?.usedPct, 70);
      assert.match(expiredReport.details?.[0]?.value ?? "", /codex login/);
    }

    nowMs += 5_000;
    writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400, tokenNonce: "fresh" });
    const recoveredReport = await source.fetch(makeAuthInput(tmp.dir));
    assert.equal(remoteCalls, 1);
    assert.equal(recoveredReport.status, "available");
    if (recoveredReport.status === "available") {
      assert.equal(recoveredReport.windows[0]?.usedPct, 12);
    }

    const bareHome = createTempCodexHome();
    try {
      const bareReport = await source.fetch(makeAuthInput(bareHome.dir));
      assert.equal(bareReport.status, "unavailable");
      if (bareReport.status === "unavailable") {
        assert.equal(bareReport.problem.kind, "no_quota");
        assert.match(bareReport.problem.detail, /codex login/);
      }
    } finally {
      bareHome.cleanup();
    }

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("discover works with OPENAI_BASE_URL, aligns global and session scopes, and hides raw email/token completely", async () => {
  const tmp = createTempCodexHome();
  try {
    const nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    const { accessToken } = writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_org_999",
      email: "private-user@example.com",
    });

    const source = new CodexUsageSource({
      now: () => nowMs,
      env: {
        CODEX_HOME: tmp.dir,
        OPENAI_BASE_URL: "https://gateway.example.invalid/v1",
      },
      platform: "linux",
    });

    const globalAccounts = await source.discover({ kind: "global" });
    const sessionCodexAccounts = await source.discover({
      kind: "session",
      provider: "codex",
      model: "gpt-6.3-astra",
      env: {},
      offline: true,
    });
    const sessionOtherAccounts = await source.discover({
      kind: "session",
      provider: "better-paseo-antigravity",
      env: {},
    });

    assert.equal(globalAccounts.length, 1);
    assert.equal(sessionCodexAccounts.length, 1);
    assert.equal(sessionOtherAccounts.length, 0);

    const expectedInput: CodexUsageInput = {
      codexHome: path.resolve(tmp.dir),
      accountKey: "acct_org_999",
      mode: "auth",
    };
    assert.equal(globalAccounts[0]?.key, "acct_org_999");
    assert.equal(sessionCodexAccounts[0]?.key, "acct_org_999");
    assert.deepEqual(globalAccounts[0]?.input, expectedInput);
    assert.deepEqual(sessionCodexAccounts[0]?.input, expectedInput);
    assert.equal(globalAccounts[0]?.provider, "codex");

    const serializedGlobal = JSON.stringify(globalAccounts);
    const serializedSession = JSON.stringify(sessionCodexAccounts);
    for (const serialized of [serializedGlobal, serializedSession]) {
      assert.ok(!serialized.includes("private-user@example.com"));
      assert.ok(!serialized.includes("private-user"));
      assert.ok(!serialized.includes("@"));
      assert.ok(!serialized.includes(accessToken));
    }

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("readLatestSessionSnapshot picks newest observedAt over mtime, filters empty rate_limits, and handles large files", async () => {
  const tmp = createTempCodexHome();
  try {
    const baseMs = Date.parse("2026-12-12T06:00:00.000Z");

    // File 1 has OLDER observedAt (04:00) but NEWER mtimeMs because an unrelated message was appended later
    writeSessionJsonl(
      tmp.dir,
      "2026/12/12/rollout-old-snap-new-mtime.jsonl",
      [
        JSON.stringify({
          timestamp: "2026-12-12T04:00:00.000Z",
          payload: {
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 5, window_minutes: 300 },
            },
          },
        }),
        JSON.stringify({ timestamp: "2026-12-12T06:30:00.000Z", type: "user_msg", text: "hi" }),
      ],
      baseMs + 30 * 60_000,
    );

    // File 2 has NEWER observedAt (05:59) but OLDER mtimeMs, plus large padding, empty rate_limits, and trailing non-default bucket
    const padLine = JSON.stringify({ type: "padding", text: "x".repeat(1024) });
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) lines.push(padLine);
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-12T05:59:00.000Z",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 55, window_minutes: 300, resets_at: 1797068530 },
            credits: { balance: "999.5" },
          },
        },
      }),
    );
    for (let i = 0; i < 550; i++) lines.push(padLine);
    lines.push("not-valid-json");
    // Empty rate_limits line after valid one must NOT mask the 55% snapshot
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-12T05:59:20.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: {},
          },
        },
      }),
    );
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-12T05:59:30.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex_bengalfox",
            limit_name: "GPT-5.3-Codex-Spark",
            primary: { used_percent: 0, window_minutes: 300 },
          },
        },
      }),
    );

    writeSessionJsonl(
      tmp.dir,
      "2026/12/12/rollout-large.jsonl",
      lines,
      baseMs + 5 * 60_000,
    );

    const snapshot = await readLatestSessionSnapshot(tmp.dir);
    assert.ok(snapshot);
    assert.equal(snapshot.report.windows[0]?.id, "five_hour");
    assert.equal(snapshot.report.windows[0]?.usedPct, 55);
    assert.equal(snapshot.report.balances?.[0]?.remaining, 999.5);
  } finally {
    tmp.cleanup();
  }
});

test("dispose during readAuth, resolveProxy, or in-flight httpGet prevents or aborts network requests", async () => {
  const tmp = createTempCodexHome();
  try {
    const nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, { expSec: Math.floor(nowMs / 1000) + 86400 });

    // Case A: dispose during readAuth -> 0 httpGet calls
    let httpCallsA = 0;
    let releaseReadAuth!: () => void;
    const readAuthGate = new Promise<void>((r) => {
      releaseReadAuth = r;
    });
    const sourceA = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "linux",
      readAuth: async (home) => {
        await readAuthGate;
        return readCodexAuth(home);
      },
      resolveProxy: async () => null,
      httpGet: async () => {
        httpCallsA++;
        return { status: 200, contentType: "application/json", text: "{}" };
      },
    });
    const pendingA = sourceA.fetch(makeAuthInput(tmp.dir));
    await new Promise((r) => setTimeout(r, 10));
    sourceA.dispose();
    releaseReadAuth();
    const resA = await pendingA;
    assert.equal(httpCallsA, 0);
    assert.equal(resA.status, "error");

    // Case B: dispose during resolveProxy -> 0 httpGet calls
    let httpCallsB = 0;
    let releaseProxy!: () => void;
    const proxyGate = new Promise<void>((r) => {
      releaseProxy = r;
    });
    const sourceB = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "linux",
      resolveProxy: async () => {
        await proxyGate;
        return null;
      },
      httpGet: async () => {
        httpCallsB++;
        return { status: 200, contentType: "application/json", text: "{}" };
      },
    });
    const pendingB = sourceB.fetch(makeAuthInput(tmp.dir));
    await new Promise((r) => setTimeout(r, 10));
    sourceB.dispose();
    releaseProxy();
    const resB = await pendingB;
    assert.equal(httpCallsB, 0);
    assert.equal(resB.status, "error");

    // Case C: dispose during in-flight httpGet -> aborts AbortSignal cleanly
    let signalAborted = false;
    const sourceC = new CodexUsageSource({
      now: () => nowMs,
      env: {},
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: (_url, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new Error("Request aborted"));
          });
        }),
    });

    const pendingC = sourceC.fetch(makeAuthInput(tmp.dir));
    await new Promise((r) => setTimeout(r, 15));
    sourceC.dispose();

    const resC = await pendingC;
    assert.equal(signalAborted, true);
    assert.equal(resC.status, "error");

    const registrations: unknown[] = [];
    const cleanup = contribute({
      registerUsageSource(reg: unknown) {
        registrations.push(reg);
      },
    } as never);
    assert.equal(registrations.length, 1);
    cleanup();
  } finally {
    tmp.cleanup();
  }
});

test("missing account_id isolates distinct sub claims, keeps same-sub rotation cooldown, and isolates anonymous tokens", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    const writeJwtWithoutAccountId = (payload: Record<string, unknown>) => {
      const token = createFakeJwt(payload);
      writeFileSync(
        path.join(tmp.dir, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: token } }),
        "utf8",
      );
      return token;
    };

    let remoteCalls = 0;
    const source = new CodexUsageSource({
      now: () => nowMs,
      env: { CODEX_HOME: tmp.dir },
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => {
        remoteCalls++;
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: remoteCalls * 10,
                limit_window_seconds: 18000,
                reset_at: Math.floor(nowMs / 1000) + 18000,
              },
            },
            credits: { balance: String(remoteCalls * 100) },
          }),
        };
      },
    });

    // Sub A
    writeJwtWithoutAccountId({
      exp: Math.floor(nowMs / 1000) + 86400,
      iss: "https://auth.openai.com",
      sub: "user-sub-A",
      nonce: "1",
    });
    const discSubA = await source.discover({ kind: "global" });
    assert.equal(discSubA.length, 1);
    const inputSubA = discSubA[0]!.input as CodexUsageInput;
    const repSubA = await source.fetch(inputSubA);
    assert.equal(remoteCalls, 1);
    if (repSubA.status === "available") assert.equal(repSubA.balances?.[0]?.remaining, 100);

    // Same sub A rotates token -> same accountKey and reuses 12-min cooldown
    nowMs += 10_000;
    writeJwtWithoutAccountId({
      exp: Math.floor(nowMs / 1000) + 86400,
      iss: "https://auth.openai.com",
      sub: "user-sub-A",
      nonce: "2",
    });
    const discSubARot = await source.discover({ kind: "global" });
    assert.equal(discSubARot[0]?.key, discSubA[0]?.key);
    await source.fetch(inputSubA);
    assert.equal(remoteCalls, 1);

    // Sub B -> distinct accountKey, fetches B's own balance (200), inputSubA cannot return B's cache
    nowMs += 10_000;
    writeJwtWithoutAccountId({
      exp: Math.floor(nowMs / 1000) + 86400,
      iss: "https://auth.openai.com",
      sub: "user-sub-B",
      nonce: "3",
    });
    const discSubB = await source.discover({ kind: "global" });
    assert.notEqual(discSubB[0]?.key, discSubA[0]?.key);
    const repSubB = await source.fetch(discSubB[0]!.input);
    assert.equal(remoteCalls, 2);
    if (repSubB.status === "available") assert.equal(repSubB.balances?.[0]?.remaining, 200);
    assert.equal((await source.fetch(inputSubA)).status, "unavailable");

    // Completely anonymous tokens (no account_id, no sub) -> distinct opaque keys, never expose token/sha256(token)
    const tokAnon1 = writeJwtWithoutAccountId({ exp: Math.floor(nowMs / 1000) + 86400, k: "anon1" });
    const discAnon1 = await source.discover({ kind: "global" });
    const keyAnon1 = discAnon1[0]?.key ?? "";
    assert.ok(keyAnon1.startsWith("anon-"));
    assert.ok(!keyAnon1.includes(tokAnon1));
    assert.ok(!keyAnon1.includes(hashAccountKey(`${tokAnon1}\0`)));
    const repAnon1 = await source.fetch(discAnon1[0]!.input);
    assert.equal(remoteCalls, 3);
    if (repAnon1.status === "available") assert.equal(repAnon1.balances?.[0]?.remaining, 300);

    writeJwtWithoutAccountId({ exp: Math.floor(nowMs / 1000) + 86400, k: "anon2" });
    const discAnon2 = await source.discover({ kind: "global" });
    assert.notEqual(discAnon2[0]?.key, keyAnon1);
    const repAnon2 = await source.fetch(discAnon2[0]!.input);
    assert.equal(remoteCalls, 4);
    if (repAnon2.status === "available") assert.equal(repAnon2.balances?.[0]?.remaining, 400);

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("account switch prevents pre-switch session snapshot bleed across 503/timeout, expired JWT, and empty windows", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");

    // Account A leaves a 40% local snapshot before switching
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_switch_A",
      tokenNonce: "A1",
    });
    writeSessionJsonl(
      tmp.dir,
      "2026/12/12/rollout-acctA.jsonl",
      [
        JSON.stringify({
          timestamp: "2026-12-12T05:55:00.000Z",
          payload: {
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 40, window_minutes: 300, resets_at: 1797068530 },
            },
          },
        }),
      ],
      nowMs - 5 * 60_000,
    );

    let mode: "503" | "timeout" | "empty" | "ok" = "ok";
    const source = new CodexUsageSource({
      now: () => nowMs,
      env: { CODEX_HOME: tmp.dir },
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => {
        if (mode === "503") {
          return { status: 503, contentType: "application/json", text: "{}" };
        }
        if (mode === "timeout") {
          throw new Error("Request timed out after 12000ms");
        }
        if (mode === "empty") {
          return {
            status: 200,
            contentType: "application/json",
            text: JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: {} } }),
          };
        }
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: { used_percent: 14, limit_window_seconds: 18000, reset_at: 1797068530 },
            },
          }),
        };
      },
    });

    // Discover Account A
    const discA = await source.discover({ kind: "global" });
    assert.equal(discA[0]?.key, "acct_switch_A");

    // Switch to Account B -> B must NEVER inherit A's 40% snapshot!
    nowMs += 60_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_switch_B",
      tokenNonce: "B1",
    });
    const discB = await source.discover({ kind: "global" });
    const inputB = discB[0]!.input as CodexUsageInput;
    assert.equal(inputB.accountKey, "acct_switch_B");

    // 1) 503 on B -> error with retryAt (NOT available 40%)
    mode = "503";
    const rep503 = await source.fetch(inputB);
    assert.equal(rep503.status, "error");

    // 2) Timeout on B after cache expires -> error (NOT available 40%)
    nowMs += DEFAULT_CACHE_TTL_MS + 1_000;
    mode = "timeout";
    const repTimeout = await source.fetch(inputB);
    assert.equal(repTimeout.status, "error");

    // 3) Empty primary_window: {} on B -> unavailable (NOT available 40%)
    nowMs += DEFAULT_CACHE_TTL_MS + 1_000;
    mode = "empty";
    const repEmpty = await source.fetch(inputB);
    assert.equal(repEmpty.status, "unavailable");

    // 4) Expired JWT on B -> unavailable with codex login (NOT available 40%)
    nowMs += DEFAULT_CACHE_TTL_MS + 1_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) - 60,
      accountId: "acct_switch_B",
      tokenNonce: "B_expired",
    });
    const repExpired = await source.fetch(inputB);
    assert.equal(repExpired.status, "unavailable");
    if (repExpired.status === "unavailable" && repExpired.problem.kind === "no_quota") {
      assert.match(repExpired.problem.detail, /codex login/);
    } else {
      assert.fail("Expected no_quota problem");
    }

    // 5) Once B generates a snapshot strictly AFTER the switch (and cooldown expires), B CAN fall back to its own snapshot
    nowMs += DEFAULT_CACHE_TTL_MS + 1_000;
    writeSessionJsonl(
      tmp.dir,
      "2026/12/12/rollout-acctB.jsonl",
      [
        JSON.stringify({
          timestamp: new Date(nowMs).toISOString(),
          payload: {
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 27, window_minutes: 300, resets_at: 1797068530 },
            },
          },
        }),
      ],
      nowMs,
    );
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) - 10,
      accountId: "acct_switch_B",
      tokenNonce: "B_expired_2",
    });
    const repOwnSnap = await source.fetch(inputB);
    assert.equal(repOwnSnap.status, "available");
    if (repOwnSnap.status === "available") {
      assert.equal(repOwnSnap.windows[0]?.usedPct, 27);
    }

    // 6) And when B recovers online later, B fetches its real live data (14%)
    nowMs += 1_000;
    mode = "ok";
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_switch_B",
      tokenNonce: "B_fresh",
    });
    const repLiveB = await source.fetch(inputB);
    assert.equal(repLiveB.status, "available");
    if (repLiveB.status === "available") {
      assert.equal(repLiveB.windows[0]?.usedPct, 14);
    }

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("transient auth.json corruption does not clear 401/403/429 cooldown when original token is restored", async () => {
  for (const statusCode of [401, 403, 429]) {
    const tmp = createTempCodexHome();
    try {
      let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
      writeAuthFile(tmp.dir, {
        expSec: Math.floor(nowMs / 1000) + 86400,
        accountId: `acct_${statusCode}`,
        tokenNonce: "sameTok",
      });
      const authPath = path.join(tmp.dir, "auth.json");
      const originalBytes = JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: createFakeJwt({
            exp: Math.floor(nowMs / 1000) + 86400,
            nonce: "sameTok",
            "https://api.openai.com/auth": { chatgpt_account_id: `acct_${statusCode}` },
          }),
          account_id: `acct_${statusCode}`,
        },
      });
      writeFileSync(authPath, originalBytes, "utf8");

      let calls = 0;
      const source = new CodexUsageSource({
        now: () => nowMs,
        env: {},
        platform: "linux",
        resolveProxy: async () => null,
        httpGet: async () => {
          calls++;
          if (calls === 1) {
            return {
              status: statusCode,
              contentType: "application/json",
              text: JSON.stringify({ detail: "cooldown" }),
            };
          }
          return {
            status: 200,
            contentType: "application/json",
            text: JSON.stringify({
              plan_type: "plus",
              rate_limit: {
                primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_at: 1797068530 },
              },
            }),
          };
        },
      });

      const input = makeAuthInput(tmp.dir, `acct_${statusCode}`);
      await source.fetch(input);
      assert.equal(calls, 1);

      // Transient truncation/corruption while polling with old input
      nowMs += 5_000;
      writeFileSync(authPath, "{corrupt", "utf8");
      const brokenRes = await source.fetch(input);
      assert.equal(brokenRes.status, "unavailable");
      assert.equal(calls, 1);

      // Restore exact original auth.json bytes -> cooldown preserved, still 1 upstream call
      nowMs += 5_000;
      writeFileSync(authPath, originalBytes, "utf8");
      const restoredRes = await source.fetch(input);
      assert.equal(calls, 1);
      assert.equal(restoredRes.status, statusCode === 429 ? "error" : "unavailable");

      // For 401/403, genuine new login token still recovers immediately
      if (statusCode === 401 || statusCode === 403) {
        nowMs += 5_000;
        writeAuthFile(tmp.dir, {
          expSec: Math.floor(nowMs / 1000) + 86400,
          accountId: `acct_${statusCode}`,
          tokenNonce: "reloggedTok",
        });
        const reloggedRes = await source.fetch(input);
        assert.equal(calls, 2);
        assert.equal(reloggedRes.status, "available");
      }

      source.dispose();
    } finally {
      tmp.cleanup();
    }
  }
});

test("readLatestSessionSnapshot handles out-of-order timestamps within a single JSONL file", async () => {
  const tmp = createTempCodexHome();
  try {
    writeSessionJsonl(tmp.dir, "2026/12/12/rollout-out-of-order.jsonl", [
      JSON.stringify({
        timestamp: "2026-12-12T06:00:00.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 40, window_minutes: 300, resets_at: 1797068530 },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-12T05:00:00.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 20, window_minutes: 300, resets_at: 1797068530 },
          },
        },
      }),
    ]);

    const snapshot = await readLatestSessionSnapshot(tmp.dir);
    assert.ok(snapshot);
    assert.equal(snapshot.report.windows[0]?.usedPct, 40);
    assert.equal(snapshot.report.observedAt, "2026-12-12T06:00:00.000Z");
  } finally {
    tmp.cleanup();
  }
});

test("in-flight A request across A->B and A->B->A never caches or returns B snapshot and preserves cooldown", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_race_A",
      tokenNonce: "A1",
    });

    let remoteCalls = 0;
    let releaseCall1!: (res: { status: number; contentType: string; text: string }) => void;
    const source = new CodexUsageSource({
      now: () => nowMs,
      env: { CODEX_HOME: tmp.dir },
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: () => {
        remoteCalls++;
        if (remoteCalls === 1) {
          return new Promise((resolve) => {
            releaseCall1 = resolve;
          });
        }
        return Promise.resolve({
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 9, limit_window_seconds: 18000 } } }),
        });
      },
    });

    const discA = await source.discover({ kind: "global" });
    const inputA = discA[0]!.input as CodexUsageInput;

    // Start A's in-flight request
    const pendingA = source.fetch(inputA);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(remoteCalls, 1);

    // 10s later: switch to Account B and discover B
    nowMs += 10_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_race_B",
      tokenNonce: "B1",
    });
    const discB = await source.discover({ kind: "global" });
    assert.equal(discB[0]?.key, "acct_race_B");

    // 0.5s later: B writes an unattributed 27% snapshot (no account_id)
    nowMs += 500;
    writeSessionJsonl(
      tmp.dir,
      "2026/12/12/rollout-b-unattributed.jsonl",
      [
        JSON.stringify({
          timestamp: new Date(nowMs).toISOString(),
          payload: {
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 27, window_minutes: 300, resets_at: 1797068530 },
            },
          },
        }),
      ],
      nowMs,
    );

    // 0.5s later: A's stale HTTP request resolves with 503
    nowMs += 500;
    releaseCall1({ status: 503, contentType: "application/json", text: "{}" });
    const resA = await pendingA;

    // Must NOT return available 27%
    assert.equal(resA.status, "unavailable");

    // Switch back to A (A -> B -> A) within 12 minutes -> preserves A's non-snapshot 503 cooldown with 0 extra HTTP calls and NEVER returns 27%
    nowMs += 5_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_race_A",
      tokenNonce: "A1",
    });
    await source.discover({ kind: "global" });
    const resABack = await source.fetch(inputA);
    assert.equal(remoteCalls, 1);
    assert.equal(resABack.status, "error");

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});

test("post-switch unattributed record without timestamp cannot inherit ownership from bumped file mtime", async () => {
  const tmp = createTempCodexHome();
  try {
    let nowMs = Date.parse("2026-12-12T06:00:00.000Z");

    // Account A leaves a 40% record with NO account_id and NO record-level timestamp
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_mtime_A",
      tokenNonce: "A1",
    });
    const relPath = "2026/12/12/rollout-notime.jsonl";
    const fullPath = path.join(tmp.dir, "sessions", relPath);
    const oldLine = JSON.stringify({
      payload: {
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 40, window_minutes: 300, resets_at: 1797068530 },
        },
      },
    });
    writeSessionJsonl(tmp.dir, relPath, [oldLine], nowMs - 60_000);

    // Baseline: before switching, single-account mtime fallback still works
    const preSwitch = await readLatestSessionSnapshot(tmp.dir);
    assert.ok(preSwitch);
    assert.equal(preSwitch.report.windows[0]?.usedPct, 40);

    const source = new CodexUsageSource({
      now: () => nowMs,
      env: { CODEX_HOME: tmp.dir },
      platform: "linux",
      resolveProxy: async () => null,
      httpGet: async () => ({ status: 503, contentType: "application/json", text: "{}" }),
    });

    // Discover A, then switch to B
    await source.discover({ kind: "global" });
    nowMs += 60_000;
    writeAuthFile(tmp.dir, {
      expSec: Math.floor(nowMs / 1000) + 86400,
      accountId: "acct_mtime_B",
      tokenNonce: "B1",
    });
    const discB = await source.discover({ kind: "global" });
    const inputB = discB[0]!.input as CodexUsageInput;

    // Append a plain non-quota message to the same file, bumping its mtimeMs past the switch time
    nowMs += 10_000;
    const plainMsg = JSON.stringify({
      timestamp: new Date(nowMs).toISOString(),
      type: "user_msg",
      text: "hello",
    });
    writeFileSync(fullPath, `${oldLine}\n${plainMsg}\n`, "utf8");
    utimesSync(fullPath, new Date(nowMs), new Date(nowMs));

    // B hits 503 -> must NOT mistake the timestamp-less 40% record as belonging to B
    const resB = await source.fetch(inputB);
    assert.equal(resB.status, "error");

    // Control check: an explicit account_id matching B still works after switch
    nowMs += DEFAULT_CACHE_TTL_MS + 1_000;
    const explicitBLine = JSON.stringify({
      payload: {
        rate_limits: {
          limit_id: "codex",
          account_id: "acct_mtime_B",
          primary: { used_percent: 19, window_minutes: 300, resets_at: 1797068530 },
        },
      },
    });
    writeFileSync(fullPath, `${oldLine}\n${plainMsg}\n${explicitBLine}\n`, "utf8");
    const resBExplicit = await source.fetch(inputB);
    assert.equal(resBExplicit.status, "available");
    if (resBExplicit.status === "available") {
      assert.equal(resBExplicit.windows[0]?.usedPct, 19);
    }

    source.dispose();
  } finally {
    tmp.cleanup();
  }
});
