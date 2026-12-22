import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  MOBILE_FILE_DROP_MARKER,
  createShareFileTool,
  evaluateAgentOpenBefore,
} from "../server/agent-integration";
import {
  BridgeControlServer,
  DropServerManager,
  buildContentDisposition,
  isIfRangeSatisfied,
  parseByteRange,
  resolveTargetPath,
} from "../server/http-server";
import { findTailscaleIpv4FromInterfaces, isTailscaleCgnatIpv4 } from "../server/tailscale";
import {
  MOBILE_FILE_DROP_DEFAULTS,
  type MobileFileDropPreferences,
  parseMobileFileDropSettings,
} from "../shared/settings";

test("parseMobileFileDropSettings falls back cleanly for invalid inputs", () => {
  assert.deepEqual(parseMobileFileDropSettings(null), MOBILE_FILE_DROP_DEFAULTS);
  const parsed = parseMobileFileDropSettings({
    port: 80,
    linkTtlMinutes: 120,
    idleShutdownMinutes: -5,
    hostOverride: "100.64.0.10",
    injectAgentGuidance: false,
  });
  assert.equal(parsed.port, 18765);
  assert.equal(parsed.linkTtlMinutes, 120);
  assert.equal(parsed.idleShutdownMinutes, 30);
  assert.equal(parsed.hostOverride, "100.64.0.10");
  assert.equal(parsed.injectAgentGuidance, false);
});

test("Tailscale CGNAT and interface fallback helpers", () => {
  assert.equal(isTailscaleCgnatIpv4("100.64.0.1"), true);
  assert.equal(isTailscaleCgnatIpv4("100.127.255.254"), true);
  assert.equal(isTailscaleCgnatIpv4("100.63.255.254"), false);
  assert.equal(isTailscaleCgnatIpv4("192.168.1.10"), false);

  const detected = findTailscaleIpv4FromInterfaces({
    Ethernet: [
      {
        address: "192.168.1.20",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "192.168.1.20/24",
      },
    ],
    Tailscale: [
      {
        address: "100.83.191.106",
        netmask: "255.192.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "100.83.191.106/10",
      },
    ],
  });
  assert.equal(detected, "100.83.191.106");
});

test("parseByteRange, isIfRangeSatisfied, and buildContentDisposition handle edge cases", () => {
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=50-", 100), { start: 50, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-20", 100), { start: 80, end: 99 });
  assert.deepEqual(parseByteRange("bytes=0-999", 100), { start: 0, end: 99 });
  assert.equal(parseByteRange("bytes=100-120", 100), null);
  assert.equal(parseByteRange("bytes=50-10", 100), null);
  assert.equal(parseByteRange("bytes=0-0", 0), null);

  assert.equal(isIfRangeSatisfied('"36-1000"', '"36-1000"'), true);
  assert.equal(isIfRangeSatisfied('"36-999"', '"36-1000"'), false);
  assert.equal(isIfRangeSatisfied('W/"36-1000"', '"36-1000"'), false);
  assert.equal(isIfRangeSatisfied("Thu, 01 Jan 1970 00:00:01 GMT", '"36-1000"'), false);
  assert.equal(isIfRangeSatisfied("Fri, 01 Jan 2100 00:00:00 GMT", '"36-1000"'), false);

  const header = buildContentDisposition("中文 报告(v1).pdf");
  assert.match(header, /^attachment; filename="/);
  assert.match(header, /filename\*=UTF-8''/);
});

test("resolveTargetPath resolves relative, home, and absolute paths", () => {
  const rel = resolveTargetPath("out/report.txt", path.join(os.tmpdir(), "ws"));
  assert.equal(rel, path.join(os.tmpdir(), "ws", "out", "report.txt"));

  const home = resolveTargetPath("~/demo.txt");
  assert.equal(home, path.join(os.homedir(), "demo.txt"));
});

test("DropServerManager serves GET, HEAD+Range, If-Range, 404, 410 expiry, and idle shutdown", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mfd-dl-"));
  const sampleFile = path.join(tempDir, "测试报告.txt");
  const content = "0123456789abcdefghijklmnopqrstuvwxyz";
  await writeFile(sampleFile, content, "utf8");

  let fakeNow = 1_000_000;
  let idleMinutes = 0;
  const manager = new DropServerManager(
    async () => ({
      port: 0,
      linkTtlMinutes: 60,
      idleShutdownMinutes: idleMinutes,
      hostOverride: "127.0.0.1",
      injectAgentGuidance: true,
    }),
    { now: () => fakeNow, idleUnitMs: 25 },
  );

  try {
    const reg = await manager.registerFile(sampleFile);
    assert.ok(reg.downloadUrl.startsWith("http://127.0.0.1:"));
    assert.equal(reg.fileName, "测试报告.txt");
    assert.equal(reg.sizeBytes, Buffer.byteLength(content));

    // Full GET
    const fullRes = await fetch(reg.downloadUrl, { signal: AbortSignal.timeout(3000) });
    assert.equal(fullRes.status, 200);
    const etag = fullRes.headers.get("etag");
    assert.ok(etag);
    assert.equal(await fullRes.text(), content);
    assert.match(fullRes.headers.get("content-disposition") ?? "", /^attachment;/);

    // HEAD with Range must ignore Range and return full 200 metadata (RFC 9110)
    const headRes = await fetch(reg.downloadUrl, {
      method: "HEAD",
      headers: { Range: "bytes=0-3" },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), String(Buffer.byteLength(content)));

    // Range 206 with matching If-Range
    const rangeRes = await fetch(reg.downloadUrl, {
      headers: { Range: "bytes=2-5", "If-Range": etag },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(await rangeRes.text(), "2345");

    // Range with mismatched If-Range falls back to 200 full body
    const staleRangeRes = await fetch(reg.downloadUrl, {
      headers: { Range: "bytes=2-5", "If-Range": '"stale-etag"' },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(staleRangeRes.status, 200);
    assert.equal(await staleRangeRes.text(), content);

    // Range with future HTTP-date If-Range must fall back to 200 full body (RFC 9110 §13.1.5)
    const futureDateRangeRes = await fetch(reg.downloadUrl, {
      headers: { Range: "bytes=2-5", "If-Range": "Fri, 01 Jan 2100 00:00:00 GMT" },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(futureDateRangeRes.status, 200);
    assert.equal(await futureDateRangeRes.text(), content);

    // Range 416
    const badRangeRes = await fetch(reg.downloadUrl, {
      headers: { Range: "bytes=999-1000" },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(badRangeRes.status, 416);

    // Non-existent token returns 404
    const notFoundRes = await fetch(`http://127.0.0.1:${reg.port}/d/nonexistent/a.txt`, {
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(notFoundRes.status, 404);

    // Expire link
    fakeNow += 61 * 60_000;
    const expiredRes = await fetch(reg.downloadUrl, { signal: AbortSignal.timeout(3000) });
    assert.equal(expiredRes.status, 410);

    // Idle auto-shutdown
    idleMinutes = 1;
    await manager.registerFile(sampleFile);
    assert.equal((await manager.getStatus()).running, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await manager.getStatus()).running, false);
  } finally {
    await manager.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("BridgeControlServer wakes sleeping server, switches ports cleanly, and resists aborted unauth requests", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mfd-bridge-"));
  const bridgeDir = path.join(tempDir, "bridge");
  const sampleFile = path.join(tempDir, "bundle.bin");
  await writeFile(sampleFile, "payload-data", "utf8");

  // Find two free ephemeral ports for port-switch test
  const getFreePort = async () =>
    new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        const p = typeof addr === "object" && addr ? addr.port : 0;
        s.close(() => resolve(p));
      });
    });

  const portA = await getFreePort();
  const portB = await getFreePort();
  const prefs: MobileFileDropPreferences = {
    port: portA,
    linkTtlMinutes: 60,
    idleShutdownMinutes: 0,
    hostOverride: "127.0.0.1",
    injectAgentGuidance: true,
  };

  const manager = new DropServerManager(async () => prefs);
  const bridge = new BridgeControlServer(manager, { bridgeDir });

  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    await bridge.start();
    const bridgeMeta = JSON.parse(await readFile(bridge.getBridgeFilePath(), "utf8")) as {
      port: number;
      secret: string;
    };

    // Aborted unauthenticated request with oversized Content-Length must not trigger unhandledRejection
    await new Promise<void>((resolve) => {
      const sock = net.createConnection(bridgeMeta.port, "127.0.0.1", () => {
        sock.write(
          `POST /_internal/register HTTP/1.1\r\nHost: 127.0.0.1:${bridgeMeta.port}\r\nContent-Type: application/json\r\nContent-Length: 50000\r\nx-bridge-secret: wrong\r\n\r\n{"filePath":`,
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 20);
      });
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandledCount, 0);

    // Wake sleeping download server on portA via bridge
    assert.equal((await manager.getStatus()).running, false);
    const resA = await fetch(`http://127.0.0.1:${bridgeMeta.port}/_internal/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-secret": bridgeMeta.secret },
      body: JSON.stringify({ filePath: sampleFile }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(resA.status, 200);
    const bodyA = (await resA.json()) as { port: number; downloadUrl: string };
    assert.equal(bodyA.port, portA);

    // Switch port to portB and register again via bridge without self-deadlock
    prefs.port = portB;
    const resB = await fetch(`http://127.0.0.1:${bridgeMeta.port}/_internal/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-secret": bridgeMeta.secret },
      body: JSON.stringify({ filePath: sampleFile }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as { port: number; downloadUrl: string };
    assert.equal(bodyB.port, portB);
    const dlB = await fetch(bodyB.downloadUrl, { signal: AbortSignal.timeout(3000) });
    assert.equal(dlB.status, 200);
    assert.equal(await dlB.text(), "payload-data");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await bridge.stop();
    await manager.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("evaluateAgentOpenBefore injects tool and guidance once for interactive non-background agents", () => {
  const manager = new DropServerManager(async () => MOBILE_FILE_DROP_DEFAULTS);
  const tool = createShareFileTool(manager);

  const baseRequest = {
    provider: "codex",
    purpose: "interactive",
    background: false,
    appendSystemPrompt: ["existing"],
    tools: [],
  } as unknown as PluginSessionOpenRequest;

  const updated = evaluateAgentOpenBefore(
    baseRequest,
    MOBILE_FILE_DROP_DEFAULTS,
    tool,
    "C:\\tmp\\cli-register.mjs",
  );
  assert.ok(updated);
  assert.equal(updated.appendSystemPrompt?.length, 2);
  assert.ok(updated.appendSystemPrompt?.[1]?.includes(MOBILE_FILE_DROP_MARKER));
  assert.ok(updated.appendSystemPrompt?.[1]?.includes("生成临时下载链接"));
  assert.ok(updated.appendSystemPrompt?.[1]?.includes("通过 Tailscale 下载"));
  assert.equal(updated.tools?.length, 1);
  assert.equal(updated.tools?.[0]?.name, "share_file_to_mobile");

  // Second pass should deduplicate and return undefined
  const second = evaluateAgentOpenBefore(updated, MOBILE_FILE_DROP_DEFAULTS, tool);
  assert.equal(second, undefined);

  // Background agent should be ignored
  const bg = evaluateAgentOpenBefore(
    { ...baseRequest, background: true },
    MOBILE_FILE_DROP_DEFAULTS,
    tool,
  );
  assert.equal(bg, undefined);
});
