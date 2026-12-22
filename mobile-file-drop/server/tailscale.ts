import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 判断 IPv4 地址是否位于 Tailscale 使用的 CGNAT 网段（100.64.0.0/10）。
 */
export function isTailscaleCgnatIpv4(ip: string): boolean {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) {
    return false;
  }
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

/**
 * 从系统网络接口中兜底查找 Tailscale IPv4 地址。
 */
export function findTailscaleIpv4FromInterfaces(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    const isTailscaleIface = name.toLowerCase().includes("tailscale");
    for (const entry of entries) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (isTailscaleIface || isTailscaleCgnatIpv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

/**
 * 解析手机端访问电脑端 HTTP 服务时应使用的主机地址（优先使用手动覆盖值，其次自动探测 Tailscale IPv4）。
 */
export async function resolveDownloadHost(hostOverride: string): Promise<string> {
  const trimmed = hostOverride.trim();
  if (trimmed) {
    return trimmed;
  }

  try {
    const { stdout } = await execFileAsync("tailscale", ["ip", "-4"], {
      timeout: 2000,
      windowsHide: true,
    });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^\d{1,3}(\.\d{1,3}){3}$/.test(line));
    if (firstLine) {
      return firstLine;
    }
  } catch {
    // 忽略 CLI 调用失败，继续尝试读取网络接口
  }

  const fromIface = findTailscaleIpv4FromInterfaces();
  if (fromIface) {
    return fromIface;
  }

  throw new Error(
    "未能自动探测到 Tailscale IPv4 地址。请确认电脑端 Tailscale 已连接，或在「设置 → 插件 → Mobile File Drop」中手动填写下载主机地址。",
  );
}
