import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUsageService } from "../server/service";
import { emptyState, STATE_VERSION } from "../server/scan/state";

// 验证：
// 1. report()/agentReport() 命中缓存耗时极低，且保持 scanning/scanDone/scanTotal/scanError 实时字段；
// 2. prefsSet 变更价格立即失效缓存；
// 3. 冷启动失败后重复调用 report() 不会无限 0ms 重扫（受冷却保护）；
// 4. stop() 返回 Promise、拒绝迟到入队、无 .tmp 泄漏。
async function main(): Promise<void> {
  const tempHome = mkdtempSync(join(tmpdir(), "agent-usage-cache-check-"));
  const dataDir = join(tempHome, "plugin-data", "agent-usage-plugin");
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = tempHome;

  try {
    // 场景 A：缓存命中 + 偏好失效 + 并发 prefsSet / markDirty + stop()
    const state = emptyState();
    state.version = STATE_VERSION;
    const hour = new Date().toISOString().slice(0, 13);
    state.buckets[`${hour}\u0001codex\u0001gpt-5\u0001demo`] = {
      r: 3,
      i: 1000,
      o: 500,
      cr: 200,
      cw: 0,
      rz: 0,
      cost: 0.12,
      credits: 0,
    };
    state.meta.lastScanAt = Date.now();
    await mkdir(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "state.json"), JSON.stringify(state), "utf8");

    const s1 = createUsageService();
    try {
      const r1 = await s1.report("today", undefined, undefined, "day");
      const t0 = performance.now();
      const r2 = await s1.report("today", undefined, undefined, "day");
      const cachedMs = performance.now() - t0;
      assert.equal(r1.generatedAt, r2.generatedAt, "second report() should hit cache");
      assert.equal(r1.totals.requests, r2.totals.requests);
      assert.equal(typeof r2.scanning, "boolean");
      assert.equal(typeof r2.scanDone, "number");
      assert.equal(typeof r2.scanTotal, "number");
      assert.ok(cachedMs < 20, `cached report() took ${cachedMs.toFixed(2)}ms`);

      const a1 = await s1.agentReport("codex", "today", undefined, undefined, "day");
      const a2 = await s1.agentReport("codex", "today", undefined, undefined, "day");
      assert.equal(a1.totals.requests, a2.totals.requests);
      assert.equal(a1, a2, "second agentReport() should return cached object");

      await s1.prefsSet({
        language: "auto",
        refreshMinutes: 0,
        coCreateDismissed: false,
        customModelPrices: [{ model: "gpt-5", input: 10, output: 20 }],
      });
      const r3 = await s1.report("today", undefined, undefined, "day");
      assert.notEqual(r3.generatedAt, r1.generatedAt, "prefsSet should invalidate report cache");

      // 在 stop() 前后并发触发保存与 markDirty，不应抛出或残留 .tmp
      s1.markDirty();
      const stopPromise = s1.stop();
      assert.ok(stopPromise instanceof Promise, "stop() must return a Promise");
      await s1.prefsSet({ language: "auto", refreshMinutes: 0, coCreateDismissed: false });
      await stopPromise;

      const leakedTmps = readdirSync(dataDir).filter((f) => f.endsWith(".tmp"));
      assert.deepEqual(leakedTmps, [], `unexpected leaked temp files: ${leakedTmps.join(",")}`);

      // 场景 B：冷启动（lastScanAt=null）调用 report() 仅排期一次，不因重复 report() 连续 0ms 重扫
      const coldHome = mkdtempSync(join(tmpdir(), "agent-usage-cold-check-"));
      process.env.PASEO_HOME = coldHome;
      const origLog = console.log;
      let scanStartCount = 0;
      console.log = (...args: unknown[]) => {
        const msg = args.map(String).join(" ");
        if (msg.includes("[agent-usage] scan started")) scanStartCount += 1;
      };
      const coldService = createUsageService();
      try {
        // 禁用所有 agent 扫描路径耗时，验证仅首次触发，后续连续 report() 不重复启动
        await coldService.agentsSet([
          { id: "claude", enabled: false },
          { id: "codex", enabled: false },
          { id: "opencode", enabled: false },
          { id: "pi", enabled: false },
          { id: "agy", enabled: false },
          { id: "codebuddy", enabled: false },
        ]);
        await new Promise((r) => setTimeout(r, 700));
        const afterFirst = scanStartCount;
        await coldService.report("today");
        await coldService.report("today");
        await coldService.report("today");
        await new Promise((r) => setTimeout(r, 200));
        assert.ok(afterFirst >= 1, "cold start should trigger initial scan");
        assert.equal(scanStartCount, afterFirst, "repeated report() must not re-trigger cold scan immediately");
      } finally {
        console.log = origLog;
        await coldService.stop();
        rmSync(coldHome, { recursive: true, force: true });
      }

      console.log(`check-service-cache OK (cached report hit ${cachedMs.toFixed(3)}ms, coldStarts=${scanStartCount})`);
    } finally {
      await s1.stop();
    }
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
