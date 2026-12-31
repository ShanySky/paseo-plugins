import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginHookRequests, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  clearLocalAgentAttention,
  pickLocalListenTarget,
  resolveLocalDaemonConnection,
} from "../server/daemon-attention-client";
import {
  MARK_AGENT_READ_TOOL_NAME,
  type MarkAgentReadSnapshot,
  createMarkAgentReadTool,
  executeMarkAgentRead,
} from "../server/mark-agent-read";
import {
  WORKTREE_BLOCKED_ERROR_MESSAGE,
  evaluateAgentOpenBefore,
  evaluateWorkspaceCreateBefore,
  evaluateWorktreeCreateBefore,
  handleAgentCreateAfter,
} from "../server/policy";
import {
  SESSION_POLICY_MARKER,
  SESSION_POLICY_PROMPT,
  SESSION_POLICY_REFERENCE_PATH,
  resolveReferenceDocPath,
} from "../server/session-routing-prompt";
import {
  SESSION_POLICY_DEFAULTS,
  parseSessionPolicySettings,
  sessionPolicySettingsSchema,
} from "../shared/settings";

function makeOpenRequest(overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    agentId: "ag-1",
    workspaceId: "wks-1",
    provider: "better-paseo-antigravity",
    cwd: "E:\\Programs\\ai\\paseo-go",
    reason: "create",
    purpose: "interactive",
    title: "Test Session",
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MarkAgentReadSnapshot> = {}): MarkAgentReadSnapshot {
  return {
    id: "ag-target",
    status: "idle",
    requiresAttention: true,
    attentionReason: "finished",
    pendingPermissions: [],
    ...overrides,
  };
}

test("shared/settings: defaults all 4 switches to true and falls back safely on invalid values", () => {
  assert.deepEqual(SESSION_POLICY_DEFAULTS, {
    autoDetachSubagents: true,
    blockWorktreeWorkspace: true,
    injectRoutingGuidance: true,
    enableMarkAgentRead: true,
  });

  assert.deepEqual(parseSessionPolicySettings(null), SESSION_POLICY_DEFAULTS);
  assert.deepEqual(parseSessionPolicySettings([]), SESSION_POLICY_DEFAULTS);
  assert.deepEqual(
    sessionPolicySettingsSchema.parse({
      autoDetachSubagents: "invalid",
      blockWorktreeWorkspace: false,
      enableMarkAgentRead: false,
    }),
    {
      autoDetachSubagents: true,
      blockWorktreeWorkspace: false,
      injectRoutingGuidance: true,
      enableMarkAgentRead: false,
    },
  );
});

test("server/policy: blocks Paseo worktree workspaces via both hooks while keeping directory workspaces and toggleable bypass", () => {
  const worktreeReq: PluginHookRequests["workspace.create.before"] = {
    title: "wt",
    source: { kind: "worktree", cwd: "E:\\Programs\\ai\\paseo-go", action: "branch-off" },
  };
  const directoryReq: PluginHookRequests["workspace.create.before"] = {
    title: "local",
    source: { kind: "directory", path: "E:\\Programs\\ai\\paseo-go" },
  };

  assert.throws(
    () => evaluateWorkspaceCreateBefore(worktreeReq, SESSION_POLICY_DEFAULTS),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.equal(err.message, WORKTREE_BLOCKED_ERROR_MESSAGE);
      assert(err.message.includes('isolation: "local"'));
      assert(err.message.includes("git worktree add"));
      assert(err.message.includes("blockWorktreeWorkspace"));
      return true;
    },
  );

  assert.doesNotThrow(() => evaluateWorkspaceCreateBefore(directoryReq, SESSION_POLICY_DEFAULTS));
  assert.doesNotThrow(() =>
    evaluateWorkspaceCreateBefore(worktreeReq, {
      ...SESSION_POLICY_DEFAULTS,
      blockWorktreeWorkspace: false,
    }),
  );

  const coreWorktreeReq: PluginHookRequests["worktree.create.before"] = {
    repoRoot: "E:\\Programs\\ai\\paseo-go",
    sourceCheckout: "E:\\Programs\\ai\\paseo-go",
    branch: "feat/test",
    slug: "feat-test",
    path: "C:\\Users\\example\\.paseo\\worktrees\\test",
    kind: "branch-off",
    baseRef: "master",
  };
  assert.throws(
    () => evaluateWorktreeCreateBefore(coreWorktreeReq, SESSION_POLICY_DEFAULTS),
    (err: unknown) => err instanceof Error && err.message === WORKTREE_BLOCKED_ERROR_MESSAGE,
  );
  assert.doesNotThrow(() =>
    evaluateWorktreeCreateBefore(coreWorktreeReq, {
      ...SESSION_POLICY_DEFAULTS,
      blockWorktreeWorkspace: false,
    }),
  );
});

test("server/policy: detaches only cross-workspace non-background child agents and handles null/error parent refresh safely", async () => {
  const detached: string[] = [];
  const parentWorkspaces: Record<string, { workspaceId: string | null } | null | "throw"> = {
    "ag-parent-same": { workspaceId: "wks-same" },
    "ag-parent-other": { workspaceId: "wks-parent" },
    "ag-parent-null-ws": { workspaceId: null },
    "ag-parent-missing": null,
    "ag-parent-error": "throw",
  };

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const entry = parentWorkspaces[agentId];
            if (entry === "throw") {
              throw new Error("Simulated refresh failure");
            }
            return entry ? { agent: { workspaceId: entry.workspaceId } } : null;
          },
          async detach() {
            detached.push(agentId);
          },
        };
      },
    },
  };

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-cross", background: false, parentAgentId: "ag-parent-other", workspaceId: "wks-child" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    true,
  );
  assert.deepEqual(detached, ["ag-cross"]);

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-same", background: false, parentAgentId: "ag-parent-same", workspaceId: "wks-same" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-child-null", background: false, parentAgentId: "ag-parent-other", workspaceId: null },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-parent-ws-null", background: false, parentAgentId: "ag-parent-null-ws", workspaceId: "wks-child" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-parent-missing-res", background: false, parentAgentId: "ag-parent-missing", workspaceId: "wks-child" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-parent-err-res", background: false, parentAgentId: "ag-parent-error", workspaceId: "wks-child" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-bg", background: true, parentAgentId: "ag-parent-other", workspaceId: "wks-child" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-root", background: false, parentAgentId: null, workspaceId: "wks-child" },
      SESSION_POLICY_DEFAULTS,
      fakePaseo,
    ),
    false,
  );

  assert.equal(
    await handleAgentCreateAfter(
      { id: "ag-disabled", background: false, parentAgentId: "ag-parent-other", workspaceId: "wks-child" },
      { ...SESSION_POLICY_DEFAULTS, autoDetachSubagents: false },
      fakePaseo,
    ),
    false,
  );

  assert.deepEqual(detached, ["ag-cross"]);
});

test("server/daemon-attention-client: selects local loopback/socket target and resolves connection metadata", async () => {
  assert.equal(pickLocalListenTarget(null), null);
  assert.equal(pickLocalListenTarget("  ,  "), null);
  assert.equal(pickLocalListenTarget("100.83.191.106:6767, 127.0.0.1:6767"), "127.0.0.1:6767");
  assert.equal(pickLocalListenTarget("0.0.0.0:6767, 100.83.191.106:6767"), "127.0.0.1:6767");
  assert.equal(pickLocalListenTarget("[::]:6767"), "127.0.0.1:6767");
  assert.equal(pickLocalListenTarget("ws://0.0.0.0:6767/ws"), "ws://127.0.0.1:6767/ws");
  assert.equal(pickLocalListenTarget("10.0.0.5:6767, pipe://paseo-daemon"), "pipe://paseo-daemon");
  assert.equal(pickLocalListenTarget("10.0.0.5:6767, unix:///tmp/paseo.sock"), "unix:///tmp/paseo.sock");
  assert.equal(pickLocalListenTarget("10.0.0.5:6767, /tmp/paseo.sock"), "/tmp/paseo.sock");
  assert.equal(pickLocalListenTarget("100.83.191.106:6767"), "100.83.191.106:6767");

  const tempHome = mkdtempSync(path.join(os.tmpdir(), "paseo-policy-conn-"));
  try {
    // Missing all files -> defaults safely
    assert.deepEqual(await resolveLocalDaemonConnection(tempHome), {
      target: "127.0.0.1:6767",
    });

    // Fallback to config.json + ignores blank credential (unprotected / no-password case)
    writeFileSync(
      path.join(tempHome, "config.json"),
      JSON.stringify({ daemon: { listen: "100.83.191.106:6767,0.0.0.0:7788" } }),
      "utf8",
    );
    writeFileSync(path.join(tempHome, "local-credential"), "   \n", "utf8");
    assert.deepEqual(await resolveLocalDaemonConnection(tempHome), {
      target: "127.0.0.1:7788",
    });

    // Legacy paseo.pid without ownerEndpoint overrides config.json + reads trimmed credential
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({ listen: "100.1.2.3:6767,127.0.0.1:6768" }),
      "utf8",
    );
    writeFileSync(path.join(tempHome, "local-credential"), "secret-token-123\r\n", "utf8");
    assert.deepEqual(await resolveLocalDaemonConnection(tempHome), {
      target: "127.0.0.1:6768",
      localCredential: "secret-token-123",
    });

    // Paseo >= 0.21.4: live paseo.pid with Windows ownerEndpoint takes priority and omits legacy localCredential
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: 4242,
        listen: "127.0.0.1:6767",
        serverId: "srv_test1",
        ownerEndpoint: "  \\\\.\\pipe\\paseo-owner-abc123  ",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, { isPidRunning: (pid) => pid === 4242 }),
      { target: "\\\\.\\pipe\\paseo-owner-abc123" },
    );

    // POSIX ownerEndpoint path is also preserved verbatim without localCredential
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: 4242,
        listen: "127.0.0.1:6767",
        serverId: "srv_test1",
        ownerEndpoint: "/tmp/paseo/owner.sock",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, { isPidRunning: (pid) => pid === 4242 }),
      { target: "/tmp/paseo/owner.sock" },
    );

    // Legacy supervisor fallback: paseo.pid omits ownerEndpoint -> uses matching live worker-owner-endpoint.json
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: 4242,
        listen: "127.0.0.1:6769",
        serverId: "srv_test1",
      }),
      "utf8",
    );
    const workerClockOptions = {
      nowMs: () => Date.parse("2026-12-29T01:00:00.000Z"),
      uptimeSeconds: () => 7200,
      currentBootId: () => null,
    };
    writeFileSync(
      path.join(tempHome, "worker-owner-endpoint.json"),
      JSON.stringify({
        pid: 5353,
        supervisorPid: 4242,
        serverId: "srv_test1",
        ownerEndpoint: "\\\\.\\pipe\\paseo-owner-worker5353",
        startedAt: "2026-12-29T00:00:00.000Z",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, {
        ...workerClockOptions,
        isPidRunning: (pid) => pid === 4242 || pid === 5353,
      }),
      { target: "\\\\.\\pipe\\paseo-owner-worker5353" },
    );

    // Dead worker PID in worker-owner-endpoint.json is ignored -> falls back to paseo.pid listen
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, {
        ...workerClockOptions,
        isPidRunning: (pid) => pid === 4242,
      }),
      { target: "127.0.0.1:6769", localCredential: "secret-token-123" },
    );

    // Mismatched serverId in worker-owner-endpoint.json is ignored -> falls back to paseo.pid listen
    writeFileSync(
      path.join(tempHome, "worker-owner-endpoint.json"),
      JSON.stringify({
        pid: 5353,
        supervisorPid: 4242,
        serverId: "srv_other",
        ownerEndpoint: "\\\\.\\pipe\\paseo-owner-wrong",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, { isPidRunning: (pid) => pid === 4242 || pid === 5353 }),
      { target: "127.0.0.1:6769", localCredential: "secret-token-123" },
    );

    // Stale paseo.pid (dead daemon PID) is ignored -> falls back to config.json listen
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: 99999,
        listen: "127.0.0.1:6769",
        serverId: "srv_dead",
        ownerEndpoint: "\\\\.\\pipe\\paseo-owner-dead",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, { isPidRunning: () => false }),
      { target: "127.0.0.1:7788", localCredential: "secret-token-123" },
    );

    // paseo.pid without pid does NOT trust direct ownerEndpoint (falls back to listen + credential)
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        listen: "127.0.0.1:6770",
        ownerEndpoint: "\\\\.\\pipe\\paseo-owner-unverified",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, { isPidRunning: () => true }),
      { target: "127.0.0.1:6770", localCredential: "secret-token-123" },
    );

    // Pre-boot paseo.pid (PID reused after reboot) is ignored -> falls back to config.json listen
    const fakeNowMs = Date.parse("2026-12-29T12:00:00.000Z");
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: 4242,
        startedAt: "2026-12-29T10:00:00.000Z",
        listen: "127.0.0.1:6771",
        serverId: "srv_preboot",
        ownerEndpoint: "\\\\.\\pipe\\paseo-owner-preboot",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, {
        isPidRunning: (pid) => pid === 4242,
        nowMs: () => fakeNowMs,
        uptimeSeconds: () => 3600,
        currentBootId: () => null,
      }),
      { target: "127.0.0.1:7788", localCredential: "secret-token-123" },
    );

    // Mismatched bootId in worker-owner-endpoint.json is ignored even when worker PID is alive
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: 4242,
        startedAt: "2026-12-29T11:30:00.000Z",
        bootId: "boot-current",
        listen: "127.0.0.1:6772",
        serverId: "srv_boot",
      }),
      "utf8",
    );
    writeFileSync(
      path.join(tempHome, "worker-owner-endpoint.json"),
      JSON.stringify({
        pid: 5353,
        supervisorPid: 4242,
        serverId: "srv_boot",
        startedAt: "2026-12-29T11:30:05.000Z",
        bootId: "boot-previous",
        ownerEndpoint: "\\\\.\\pipe\\paseo-owner-old-boot",
      }),
      "utf8",
    );
    assert.deepEqual(
      await resolveLocalDaemonConnection(tempHome, {
        isPidRunning: (pid) => pid === 4242 || pid === 5353,
        nowMs: () => fakeNowMs,
        uptimeSeconds: () => 3600,
        currentBootId: () => "boot-current",
      }),
      { target: "127.0.0.1:6772", localCredential: "secret-token-123" },
    );
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientFrames(buffer: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let payloadLen = buffer[offset + 1] & 0x7f;
    let headerLen = 2;
    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    const maskLen = masked ? 4 : 0;
    const frameLen = headerLen + maskLen + payloadLen;
    if (offset + frameLen > buffer.length) break;

    const payloadStart = offset + headerLen + maskLen;
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen));
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, payloadStart);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i & 3];
      }
    }
    if (opcode === 0x1) {
      messages.push(payload.toString("utf8"));
    }
    offset += frameLen;
  }
  return { messages, rest: buffer.subarray(offset) };
}

interface FakeDaemonStub {
  readonly server: http.Server;
  readonly receivedHellos: Array<Record<string, unknown>>;
  readonly clearedAgentIds: string[];
  close(): Promise<void>;
}

function createFakePaseoWsServer(): FakeDaemonStub {
  const receivedHellos: Array<Record<string, unknown>> = [];
  const clearedAgentIds: string[] = [];
  const sockets = new Set<net.Socket>();

  const server = http.createServer();
  server.on("upgrade", (req, socket: net.Socket, head) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));

    const wsKey = req.headers["sec-websocket-key"];
    assert.equal(typeof wsKey, "string");
    const accept = createHash("sha1")
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    let pending: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    const processChunk = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const decoded = decodeMaskedClientFrames(pending);
      pending = decoded.rest;
      for (const rawText of decoded.messages) {
        const msg = JSON.parse(rawText) as Record<string, unknown>;
        if (msg.type === "hello") {
          receivedHellos.push(msg);
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_stub",
                    hostname: "stub-host",
                    version: "0.22.4",
                  },
                },
              }),
            ),
          );
        } else if (msg.type === "session" && msg.message && typeof msg.message === "object") {
          const inner = msg.message as { type?: unknown; agentId?: unknown; requestId?: unknown };
          if (inner.type === "clear_agent_attention" && typeof inner.agentId === "string") {
            clearedAgentIds.push(inner.agentId);
            socket.write(
              encodeWsTextFrame(
                JSON.stringify({
                  type: "session",
                  message: {
                    type: "clear_agent_attention_response",
                    payload: {
                      requestId: inner.requestId,
                      agents: [],
                    },
                  },
                }),
              ),
            );
          }
        }
      }
    };

    socket.on("data", processChunk);
    if (pending.length > 0) {
      processChunk(Buffer.alloc(0));
    }
  });

  return {
    server,
    receivedHellos,
    clearedAgentIds,
    async close() {
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("server/daemon-attention-client: real transport dials local IPC socket (named pipe / unix socket) and passwordless TCP cleanly", async () => {
  const tempHome = mkdtempSync(path.join(os.tmpdir(), "paseo-policy-transport-"));
  const ipcEndpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\paseo-policy-unit-${process.pid}-${Date.now()}`
      : path.join(tempHome, "owner.sock");

  const ipcStub = createFakePaseoWsServer();
  const tcpStub = createFakePaseoWsServer();
  try {
    // 1. Real IPC ownerEndpoint (Windows named pipe / POSIX socket) through real createLeanHostClient
    await new Promise<void>((resolve, reject) => {
      ipcStub.server.once("error", reject);
      ipcStub.server.listen(ipcEndpoint, () => resolve());
    });

    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        listen: "127.0.0.1:1",
        serverId: "srv_stub",
        ownerEndpoint: ipcEndpoint,
      }),
      "utf8",
    );
    writeFileSync(path.join(tempHome, "local-credential"), "unused-legacy-token", "utf8");

    await clearLocalAgentAttention("ag-ipc-real", {
      paseoHome: tempHome,
      connectTimeoutMs: 3000,
    });

    assert.equal(ipcStub.receivedHellos.length, 1);
    assert.equal(ipcStub.receivedHellos[0].auth, undefined);
    assert.deepEqual(ipcStub.clearedAgentIds, ["ag-ipc-real"]);

    // 2. Missing Windows named pipe dials that pipe path directly instead of localhost:80 and rejects cleanly
    const missingPipe = `\\\\.\\pipe\\paseo-policy-missing-${process.pid}-${Date.now()}`;
    const dialedTargets: unknown[] = [];
    const origConnect = net.connect;
    (net as { connect: typeof net.connect }).connect = ((...args: Parameters<typeof net.connect>) => {
      dialedTargets.push(args[0]);
      return origConnect.apply(net, args);
    }) as typeof net.connect;
    try {
      await assert.rejects(
        clearLocalAgentAttention("ag-missing-pipe", {
          resolveConnection: async () => ({ target: missingPipe }),
          connectTimeoutMs: 2000,
        }),
      );
    } finally {
      (net as { connect: typeof net.connect }).connect = origConnect;
    }
    assert.deepEqual(dialedTargets, [missingPipe]);

    // 3. Passwordless TCP loopback fallback (no ownerEndpoint, no local-credential) works end-to-end
    await new Promise<void>((resolve, reject) => {
      tcpStub.server.once("error", reject);
      tcpStub.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = tcpStub.server.address();
    assert(addr && typeof addr === "object");

    rmSync(path.join(tempHome, "local-credential"), { force: true });
    writeFileSync(
      path.join(tempHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        listen: `127.0.0.1:${addr.port}`,
        serverId: "srv_stub",
      }),
      "utf8",
    );

    await clearLocalAgentAttention("ag-tcp-nopass", {
      paseoHome: tempHome,
      connectTimeoutMs: 3000,
    });

    assert.equal(tcpStub.receivedHellos.length, 1);
    assert.equal(tcpStub.receivedHellos[0].auth, undefined);
    assert.deepEqual(tcpStub.clearedAgentIds, ["ag-tcp-nopass"]);
  } finally {
    await ipcStub.close();
    await tcpStub.close();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("server/daemon-attention-client: enforces lazy abort checks across connect/clear boundaries and releases listeners/client once", async () => {
  type AbortListenerArg = Parameters<AbortSignal["addEventListener"]>[1];
  type AbortAddOptions = Parameters<AbortSignal["addEventListener"]>[2];
  type AbortRemoveOptions = Parameters<AbortSignal["removeEventListener"]>[2];

  function trackAbortSignal() {
    const controller = new AbortController();
    const listeners = new Set<AbortListenerArg>();
    const signal = new Proxy(controller.signal, {
      get(target, prop) {
        if (prop === "addEventListener") {
          return (type: string, listener: AbortListenerArg, options?: AbortAddOptions) => {
            if (type === "abort") {
              listeners.add(listener);
            }
            return target.addEventListener(type, listener, options);
          };
        }
        if (prop === "removeEventListener") {
          return (type: string, listener: AbortListenerArg, options?: AbortRemoveOptions) => {
            if (type === "abort") {
              listeners.delete(listener);
            }
            return target.removeEventListener(type, listener, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as AbortSignal;
    return {
      controller,
      signal,
      activeListenerCount: () => listeners.size,
    };
  }

  // 1. Pre-aborted signal -> zero side effects
  {
    const { controller, signal, activeListenerCount } = trackAbortSignal();
    controller.abort();
    let resolveCalls = 0;
    let createCalls = 0;
    let connectCalls = 0;
    let clearCalls = 0;
    let closeCalls = 0;

    await assert.rejects(
      clearLocalAgentAttention("ag-pre-abort", {
        signal,
        resolveConnection: async () => {
          resolveCalls++;
          return { target: "127.0.0.1:6767" };
        },
        createClient: () => {
          createCalls++;
          return {
            async connect() {
              connectCalls++;
            },
            async clearAgentAttention() {
              clearCalls++;
            },
            async close() {
              closeCalls++;
            },
          };
        },
      }),
      /已取消/,
    );
    assert.deepEqual(
      { resolveCalls, createCalls, connectCalls, clearCalls, closeCalls, listeners: activeListenerCount() },
      { resolveCalls: 0, createCalls: 0, connectCalls: 0, clearCalls: 0, closeCalls: 0, listeners: 0 },
    );
  }

  // 2. Abort in microtask right after resolveConnection settles -> client is never created
  {
    const { controller, signal, activeListenerCount } = trackAbortSignal();
    let createCalls = 0;
    let connectCalls = 0;
    let clearCalls = 0;

    await assert.rejects(
      clearLocalAgentAttention("ag-post-resolve-abort", {
        signal,
        resolveConnection: () =>
          Promise.resolve({ target: "127.0.0.1:6767" }).then((conn) => {
            queueMicrotask(() => controller.abort());
            return conn;
          }),
        createClient: () => {
          createCalls++;
          return {
            async connect() {
              connectCalls++;
            },
            async clearAgentAttention() {
              clearCalls++;
            },
            async close() {},
          };
        },
      }),
      /已取消/,
    );
    assert.deepEqual(
      { createCalls, connectCalls, clearCalls, listeners: activeListenerCount() },
      { createCalls: 0, connectCalls: 0, clearCalls: 0, listeners: 0 },
    );
  }

  // 3. Abort in microtask window between connect settle and clearAgentAttention invocation -> clearCalls MUST be 0
  {
    const { controller, signal, activeListenerCount } = trackAbortSignal();
    let connectCalls = 0;
    let clearCalls = 0;
    let closeCalls = 0;

    await assert.rejects(
      clearLocalAgentAttention("ag-connect-clear-race", {
        signal,
        resolveConnection: async () => ({ target: "127.0.0.1:6767" }),
        createClient: () => ({
          connect() {
            connectCalls++;
            return Promise.resolve().then(() => {
              queueMicrotask(() => controller.abort());
            });
          },
          async clearAgentAttention() {
            clearCalls++;
          },
          async close() {
            closeCalls++;
          },
        }),
      }),
      /已取消/,
    );
    assert.deepEqual(
      { connectCalls, clearCalls, closeCalls, listeners: activeListenerCount() },
      { connectCalls: 1, clearCalls: 0, closeCalls: 1, listeners: 0 },
    );
  }

  // 4. Abort mid-connect -> rejects immediately, closes once, swallows late underlying reject cleanly
  {
    const { controller, signal, activeListenerCount } = trackAbortSignal();
    let clearCalls = 0;
    let closeCalls = 0;
    let rejectPendingConnect: ((err: Error) => void) | undefined;

    await assert.rejects(
      clearLocalAgentAttention("ag-mid-connect-abort", {
        signal,
        resolveConnection: async () => ({ target: "127.0.0.1:6767" }),
        createClient: () => ({
          connect() {
            return new Promise<void>((_resolve, reject) => {
              rejectPendingConnect = reject;
              queueMicrotask(() => controller.abort());
            });
          },
          async clearAgentAttention() {
            clearCalls++;
          },
          async close() {
            closeCalls++;
            rejectPendingConnect?.(new Error("socket closed during abort"));
          },
        }),
      }),
      /已取消/,
    );
    await Promise.resolve();
    assert.deepEqual(
      { clearCalls, closeCalls, listeners: activeListenerCount() },
      { clearCalls: 0, closeCalls: 1, listeners: 0 },
    );
  }

  // 5. Happy path -> connect once, clear once, close once, listeners cleaned up
  {
    const { signal, activeListenerCount } = trackAbortSignal();
    const sent: string[] = [];
    let connectCalls = 0;
    let closeCalls = 0;

    await clearLocalAgentAttention("ag-happy-clear", {
      signal,
      resolveConnection: async () => ({ target: "127.0.0.1:6767" }),
      createClient: () => ({
        async connect() {
          connectCalls++;
        },
        async clearAgentAttention(id) {
          sent.push(id);
        },
        async close() {
          closeCalls++;
        },
      }),
    });
    assert.deepEqual(
      { connectCalls, sent, closeCalls, listeners: activeListenerCount() },
      { connectCalls: 1, sent: ["ag-happy-clear"], closeCalls: 1, listeners: 0 },
    );
  }
});

test("server/mark-agent-read: enforces switch, protects error/permission states, and verifies post-clear snapshot", async () => {
  const clearCalls: string[] = [];

  const runWithSequence = async (
    agentId: string,
    snapshots: Array<{ agent: MarkAgentReadSnapshot } | null | Error>,
    prefs = SESSION_POLICY_DEFAULTS,
    clearImpl: (id: string) => Promise<void> = async (id) => {
      clearCalls.push(id);
    },
  ) => {
    let idx = 0;
    return executeMarkAgentRead(
      { agentId },
      {
        getPrefs: async () => prefs,
        clearAttention: clearImpl,
        paseo: {
          agents: {
            ref() {
              return {
                async refresh() {
                  const next = snapshots[Math.min(idx++, snapshots.length - 1)];
                  if (next instanceof Error) {
                    throw next;
                  }
                  return next;
                },
              };
            },
          },
        },
      },
    );
  };

  // 1. Switch disabled
  const disabledRes = await runWithSequence(
    "ag-1",
    [{ agent: makeSnapshot() }],
    { ...SESSION_POLICY_DEFAULTS, enableMarkAgentRead: false },
  );
  assert.equal(disabledRes.isError, true);
  assert.match(disabledRes.text ?? "", /enableMarkAgentRead/);
  assert.deepEqual(clearCalls, []);

  // 2. Invalid blank input
  const blankRes = await runWithSequence("   ", [{ agent: makeSnapshot() }]);
  assert.equal(blankRes.isError, true);
  assert.deepEqual((blankRes.structuredContent as { reason?: string }).reason, "invalid_input");

  // 3. Not found
  const notFoundRes = await runWithSequence("ag-missing", [null]);
  assert.equal(notFoundRes.isError, true);
  assert.deepEqual((notFoundRes.structuredContent as { reason?: string }).reason, "not_found");

  // 4. Refresh error
  const refreshErrRes = await runWithSequence("ag-err-ref", [new Error("daemon down")]);
  assert.equal(refreshErrRes.isError, true);
  assert.deepEqual((refreshErrRes.structuredContent as { reason?: string }).reason, "refresh_failed");

  // 5. Permission protection via pendingPermissions and via attentionReason
  const permListRes = await runWithSequence("ag-perm-1", [
    { agent: makeSnapshot({ pendingPermissions: [{ requestId: "req-1" }], attentionReason: "finished" }) },
  ]);
  assert.equal(permListRes.isError, true);
  assert.deepEqual((permListRes.structuredContent as { reason?: string }).reason, "protected_permission");

  const permReasonRes = await runWithSequence("ag-perm-2", [
    { agent: makeSnapshot({ pendingPermissions: [], attentionReason: "permission" }) },
  ]);
  assert.equal(permReasonRes.isError, true);
  assert.deepEqual((permReasonRes.structuredContent as { reason?: string }).reason, "protected_permission");

  // 6. Error protection via attentionReason and via status
  const errReasonRes = await runWithSequence("ag-err-1", [
    { agent: makeSnapshot({ status: "idle", attentionReason: "error", lastError: "boom" }) },
  ]);
  assert.equal(errReasonRes.isError, true);
  assert.deepEqual((errReasonRes.structuredContent as { reason?: string }).reason, "protected_error");

  const errStatusRes = await runWithSequence("ag-err-2", [
    { agent: makeSnapshot({ status: "error", attentionReason: "finished" }) },
  ]);
  assert.equal(errStatusRes.isError, true);
  assert.deepEqual((errStatusRes.structuredContent as { reason?: string }).reason, "protected_error");

  // 7. Unknown attentionReason defensive protection
  const unknownReasonRes = await runWithSequence("ag-unknown", [
    {
      agent: makeSnapshot({
        requiresAttention: true,
        attentionReason: "unexpected" as MarkAgentReadSnapshot["attentionReason"],
      }),
    },
  ]);
  assert.equal(unknownReasonRes.isError, true);
  assert.deepEqual((unknownReasonRes.structuredContent as { reason?: string }).reason, "protected_attention_reason");

  // 8. Already read -> idempotent skip without clearAttention
  const noAttnRes = await runWithSequence("ag-clean", [
    { agent: makeSnapshot({ requiresAttention: false, attentionReason: null }) },
  ]);
  assert.equal(noAttnRes.isError, false);
  assert.deepEqual((noAttnRes.structuredContent as { reason?: string }).reason, "no_attention");
  assert.deepEqual(clearCalls, []);

  // 9. Clear throws
  const clearThrowsRes = await runWithSequence(
    "ag-fail-clear",
    [{ agent: makeSnapshot() }],
    SESSION_POLICY_DEFAULTS,
    async () => {
      throw new Error("ws rejected");
    },
  );
  assert.equal(clearThrowsRes.isError, true);
  assert.deepEqual((clearThrowsRes.structuredContent as { reason?: string }).reason, "clear_failed");

  // 10. Post-clear refresh shows attention still true -> clear_not_effective
  const notEffectiveRes = await runWithSequence("ag-sticky", [
    { agent: makeSnapshot({ requiresAttention: true, attentionReason: "finished" }) },
    { agent: makeSnapshot({ requiresAttention: true, attentionReason: "finished" }) },
  ]);
  assert.equal(notEffectiveRes.isError, true);
  assert.deepEqual((notEffectiveRes.structuredContent as { reason?: string }).reason, "clear_not_effective");

  // 11. Post-clear refresh fails -> verify_failed
  const verifyFailRes = await runWithSequence("ag-verify-fail", [
    { agent: makeSnapshot({ requiresAttention: true, attentionReason: "finished" }) },
    new Error("post refresh timeout"),
  ]);
  assert.equal(verifyFailRes.isError, true);
  assert.deepEqual((verifyFailRes.structuredContent as { reason?: string }).reason, "verify_failed");

  // 12. Happy path: finished attention cleared and verified
  clearCalls.length = 0;
  const okRes = await runWithSequence("ag-ok", [
    { agent: makeSnapshot({ id: "ag-ok", requiresAttention: true, attentionReason: "finished" }) },
    { agent: makeSnapshot({ id: "ag-ok", requiresAttention: false, attentionReason: null }) },
  ]);
  assert.equal(okRes.isError, false);
  assert.deepEqual(clearCalls, ["ag-ok"]);
  assert.deepEqual(okRes.structuredContent, {
    cleared: true,
    agentId: "ag-ok",
    previousAttentionReason: "finished",
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
  });
});

test("server/policy: injects tiered guidance and mark_agent_read tool idempotently for interactive agents", () => {
  const tool = createMarkAgentReadTool(async () => SESSION_POLICY_DEFAULTS);
  assert.equal(tool.name, MARK_AGENT_READ_TOOL_NAME);

  const result = evaluateAgentOpenBefore(makeOpenRequest(), SESSION_POLICY_DEFAULTS, tool);
  assert(result);
  assert.deepEqual(result.appendSystemPrompt, [SESSION_POLICY_PROMPT]);
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0].name, "mark_agent_read");

  // Verify compact hard-boundary prompt stays within <= 1.4 KB budget
  assert.ok(
    Buffer.byteLength(SESSION_POLICY_PROMPT, "utf8") <= 1433,
    `SESSION_POLICY_PROMPT exceeds 1.4 KB budget: ${Buffer.byteLength(SESSION_POLICY_PROMPT, "utf8")} bytes`,
  );

  // Verify existing wording boundaries and 5 hard redlines remain intact
  assert(SESSION_POLICY_PROMPT.includes(SESSION_POLICY_MARKER));
  assert(!SESSION_POLICY_PROMPT.includes("[paseo-session-router]"));
  assert(!SESSION_POLICY_PROMPT.includes("仅需隔离分支时用"));
  assert(!SESSION_POLICY_PROMPT.includes("UI 执行 Detach"));
  assert(!SESSION_POLICY_PROMPT.includes("脱离后仍保留"));
  assert(!SESSION_POLICY_PROMPT.includes("必收双通知"));
  assert(!SESSION_POLICY_PROMPT.includes("百分百必达"));
  assert(!SESSION_POLICY_PROMPT.includes("在取消前先跑完当前步骤"));
  assert(SESSION_POLICY_PROMPT.includes("conversations"));
  assert(SESSION_POLICY_PROMPT.includes('isolation: "local"'));
  assert(SESSION_POLICY_PROMPT.includes("git worktree add"));
  assert(SESSION_POLICY_PROMPT.includes("同工作区 Paseo 子代理"));
  assert(SESSION_POLICY_PROMPT.includes("长耗时深度调研分析"));
  assert(SESSION_POLICY_PROMPT.includes("跨池异构"));
  assert(SESSION_POLICY_PROMPT.includes(".agents/agents/<角色>.md"));
  assert(SESSION_POLICY_PROMPT.includes("invoke_subagent"));
  assert(SESSION_POLICY_PROMPT.includes("仅限短平快纯只读快查"));
  assert(SESSION_POLICY_PROMPT.includes("AGY/Codex 统一"));
  assert(!SESSION_POLICY_PROMPT.includes("承接同系列纯只读定位与调研"));
  assert(SESSION_POLICY_PROMPT.includes("full-access"));
  assert(SESSION_POLICY_PROMPT.includes("未指定供应商的 Gemini 模型默认走 better-paseo-antigravity"));
  assert(SESSION_POLICY_PROMPT.includes("better-paseo-antigravity/<model>"));
  assert(!/gemini-4-hydrogen|\bhydrogen\b/i.test(SESSION_POLICY_PROMPT));
  assert(SESSION_POLICY_PROMPT.includes("list_models"));
  assert(SESSION_POLICY_PROMPT.includes('activeTurnBehavior: "interrupt"'));
  assert(SESSION_POLICY_PROMPT.includes("notifyOnFinish: false"));
  assert(SESSION_POLICY_PROMPT.includes("agentId"));
  assert(SESSION_POLICY_PROMPT.includes("要求主动回报"));
  assert(SESSION_POLICY_PROMPT.includes("核查现场"));
  assert(SESSION_POLICY_PROMPT.includes("安全停靠"));
  assert(SESSION_POLICY_PROMPT.includes("maxRuns: 1"));
  assert(!/gemini-helium/i.test(SESSION_POLICY_PROMPT));
  assert(!/helium/i.test(SESSION_POLICY_PROMPT));
  assert(SESSION_POLICY_PROMPT.includes("delete_heartbeat"));
  assert(SESSION_POLICY_PROMPT.includes("完结不自动归档"));
  assert(SESSION_POLICY_PROMPT.includes("mark_agent_read"));
  assert(SESSION_POLICY_PROMPT.includes("mcp_paseo_mark_agent_read"));
  assert(SESSION_POLICY_PROMPT.includes(SESSION_POLICY_REFERENCE_PATH));

  // Verify offloaded playbooks exist intact in REFERENCE.md
  const referenceDoc = readFileSync(path.resolve(process.cwd(), "REFERENCE.md"), "utf8");
  assert(referenceDoc.includes("ANTIGRAVITY_CSRF_TOKEN"));
  assert(referenceDoc.includes("所有长耗时深度调研与分析"));
  assert(referenceDoc.includes("仅限短平快、纯只读定位与检索"));
  assert(referenceDoc.includes("AGY 与 Codex 统一口径"));
  assert(referenceDoc.includes("禁止用于长耗时深度调研与分析"));
  assert(!referenceDoc.includes("不再以“短平快”一刀切限制耗时"));
  assert(referenceDoc.includes('manage_subagents(Action="list")'));
  assert(referenceDoc.includes("send_message"));
  assert(referenceDoc.includes("剩余事项与恢复入口"));
  assert(referenceDoc.includes("mcp_paseo_create_heartbeat"));
  const overview = readFileSync(path.resolve(process.cwd(), "OVERVIEW.md"), "utf8");
  assert(overview.includes("long-running deep research/analysis"));
  assert(overview.includes("quick, read-only lookup/search across both AGY and Codex"));
  assert(!overview.includes("same-family read-only lookup, research, and analysis"));
  const settings = readFileSync(path.resolve(process.cwd(), "client/settings-screen.tsx"), "utf8");
  for (const source of [SESSION_POLICY_PROMPT, referenceDoc, overview, settings]) {
    for (const rule of [
      "maxRuns: 4", "+4/+8/+12/+16 分钟", "前 3 次零工具纯缓存保活",
      "仅极短确认", "不调工具、不续挂", "第 4 次 +16m 首次实质核查",
      "（含小上下文）", "整批提前核收完即删心跳", "maxRuns: 1", "15–20 分钟",
    ]) {
      assert(source.includes(rule), `缺少心跳指引 ${rule}`);
    }
    assert(!/不含小上下文|小上下文不强制保活/.test(source), "不得保留或弱化小上下文例外");
    assert(!/maxRuns:\s*2|\+\s*(?:9|18)\s*(?:m|分钟)/.test(source), "不得残留旧 maxRuns: 2 / +9 / +18 规则");
  }
  const geminiRulePattern = /AGY\s*\/?\s*Gemini[^。\n]*派发 Paseo 子会话[^。\n]*>\s*4\s*(?:m|分钟)[^。\n]*默认[^。\n]*maxRuns:\s*4[^。\n]*（含小上下文）/;
  for (const shortSource of [SESSION_POLICY_PROMPT, overview, settings]) {
    const geminiClause = shortSource.match(/AGY\s*\/?\s*Gemini[^\n]*整批提前核收完即删心跳/);
    assert(geminiClause, "缺少完整 AGY Gemini 心跳指引段落");
    assert(geminiRulePattern.test(geminiClause[0]), "AGY Gemini 规则缺少“派发 Paseo 子会话 + >4m + 默认 + maxRuns: 4 + （含小上下文）”同句约束");
    assert(!/(?:>|≤)\s*10\s*(?:m|分钟)/.test(geminiClause[0]), "AGY Gemini 指引段不得残留 >10m / ≤10 分钟旧阈值");
  }
  const refOverviewMatch = referenceDoc.match(/- 同一派发会话同一时刻只共用 1 个 `mcp_paseo_create_heartbeat`[^\n]+/);
  assert(refOverviewMatch, "REFERENCE.md 缺少共用心跳概述句");
  assert(geminiRulePattern.test(refOverviewMatch[0]), "REFERENCE.md 概述句缺少 AGY Gemini >4 分钟默认 maxRuns: 4（含小上下文）约束");
  assert(!/(?:>|≤)\s*10\s*(?:m|分钟)/.test(refOverviewMatch[0]), "REFERENCE.md 概述句不得残留 >10 / ≤10 旧阈值");
  const geminiRefMatch = referenceDoc.match(/- `AGY \/ Gemini`[\s\S]*?(?=\n    - `Codex`)/);
  assert(geminiRefMatch, "REFERENCE.md 缺少 AGY / Gemini 心跳说明段");
  const geminiRefSection = geminiRefMatch[0];
  assert(/预计\s*≤\s*4\s*分钟[^。\n]*maxRuns:\s*1/.test(geminiRefSection), "REFERENCE.md 缺少 ≤4 分钟单次核查说明");
  assert(
    /派发 Paseo 子会话且预计\s*>\s*4\s*分钟[^。\n]*\*\*默认\*\*[^。\n]*\*\*`maxRuns: 4`\*\*[^。\n]*（含小上下文）/.test(geminiRefSection),
    "REFERENCE.md AGY / Gemini 段缺少 >4 分钟默认 maxRuns: 4（含小上下文）约束",
  );
  assert(!/(?:>|≤)\s*10\s*(?:m|分钟)/.test(geminiRefSection), "REFERENCE.md AGY / Gemini 段不得残留 >10 / ≤10 旧阈值");
  assert(referenceDoc.includes("混有异常或待复查项时仅按短间隔单次复查，不直接退避至 15–20 分钟"));
  assert(referenceDoc.includes("59,3,7,11 * * * *"));
  assert(referenceDoc.includes("mcp_paseo_delete_heartbeat"));
  assert(referenceDoc.includes("enableMarkAgentRead"));
  assert(referenceDoc.includes("better-paseo-antigravity"));
  assert(referenceDoc.includes("better-paseo-antigravity/<model>"));
  assert(!/gemini-4-hydrogen|\bhydrogen\b/i.test(referenceDoc));
  assert(!/gemini-4-hydrogen|\bhydrogen\b/i.test(overview));
  assert(!/gemini-helium/i.test(referenceDoc));
  assert(!/gemini-helium/i.test(overview));
  assert(!/helium/i.test(referenceDoc));
  assert(!/helium/i.test(overview));

  // Idempotent when both marker and tool already exist
  const alreadyInjected = evaluateAgentOpenBefore(
    makeOpenRequest({ appendSystemPrompt: [SESSION_POLICY_PROMPT], tools: [tool] }),
    SESSION_POLICY_DEFAULTS,
    tool,
  );
  assert.equal(alreadyInjected, undefined);

  // Prompt disabled still injects tool cleanly when tool missing
  const toolOnly = evaluateAgentOpenBefore(
    makeOpenRequest(),
    { ...SESSION_POLICY_DEFAULTS, injectRoutingGuidance: false },
    tool,
  );
  assert(toolOnly);
  assert.equal(toolOnly.appendSystemPrompt, undefined);
  assert.equal(toolOnly.tools.length, 1);
  assert.equal(toolOnly.tools[0].name, "mark_agent_read");

  // Skipped when background or history; and undefined without tool when prompt disabled
  assert.equal(
    evaluateAgentOpenBefore(makeOpenRequest({ background: true }), SESSION_POLICY_DEFAULTS, tool),
    undefined,
  );
  assert.equal(
    evaluateAgentOpenBefore(makeOpenRequest({ purpose: "history" }), SESSION_POLICY_DEFAULTS, tool),
    undefined,
  );
  assert.equal(
    evaluateAgentOpenBefore(makeOpenRequest(), {
      ...SESSION_POLICY_DEFAULTS,
      injectRoutingGuidance: false,
    }),
    undefined,
  );
});

test("server/session-routing-prompt: resolves REFERENCE.md safely from PASEO_HOME/config.json in CJS bundles", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-policy-ref-"));
  try {
    const fakePaseoHome = path.join(tempRoot, "paseo-home");
    const fakePluginDir = path.join(tempRoot, "installed-plugin");
    const expectedRef = path.join(fakePluginDir, "REFERENCE.md");

    // Missing config falls back cleanly without throwing
    assert.equal(resolveReferenceDocPath({ paseoHome: fakePaseoHome }), "REFERENCE.md");

    // Configured plugin directory in PASEO_HOME/config.json resolves readable REFERENCE.md
    mkdirSync(fakePaseoHome, { recursive: true });
    mkdirSync(fakePluginDir, { recursive: true });
    writeFileSync(expectedRef, "# Reference\n", "utf8");
    writeFileSync(
      path.join(fakePaseoHome, "config.json"),
      JSON.stringify({
        plugins: {
          "paseo-session-policy": {
            source: "directory",
            path: fakePluginDir,
            enabled: true,
          },
        },
      }),
      "utf8",
    );

    assert.equal(resolveReferenceDocPath({ paseoHome: fakePaseoHome }), expectedRef);

    // Non-existent REFERENCE.md in configured dir falls back safely
    rmSync(expectedRef, { force: true });
    assert.equal(resolveReferenceDocPath({ paseoHome: fakePaseoHome }), "REFERENCE.md");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
