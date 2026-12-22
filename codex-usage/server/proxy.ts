import { execFile } from "node:child_process";

const WININET_REG_PATH = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const WININET_TIMEOUT_MS = 2_000;

export interface ProxyResolveOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  readSystemProxy?: (targetUrl: URL) => Promise<string | null>;
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function defaultPort(protocol: string): string {
  if (protocol === "https:") return "443";
  if (protocol === "http:") return "80";
  return "";
}

function matchWildcardPattern(hostname: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(hostname);
}

function matchesBypassRule(hostname: string, port: string, rawRule: string): boolean {
  const rule = rawRule.trim().toLowerCase();
  if (!rule) return false;
  if (rule === "*") return true;
  if (rule === "<local>") {
    return !hostname.includes(".") || hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  }

  let ruleHost = rule;
  let rulePort: string | undefined;

  if (rule.startsWith("[")) {
    const closeBracket = rule.indexOf("]");
    if (closeBracket > 0) {
      ruleHost = rule.slice(1, closeBracket);
      const after = rule.slice(closeBracket + 1);
      if (after.startsWith(":") && after.length > 1) {
        rulePort = after.slice(1);
      }
    }
  } else {
    const lastColon = rule.lastIndexOf(":");
    if (lastColon > 0 && /^\d+$/.test(rule.slice(lastColon + 1))) {
      ruleHost = rule.slice(0, lastColon);
      rulePort = rule.slice(lastColon + 1);
    }
  }

  if (rulePort && port !== rulePort) {
    return false;
  }

  if (ruleHost.includes("*")) {
    return matchWildcardPattern(hostname, ruleHost);
  }

  if (ruleHost.startsWith(".")) {
    const bare = ruleHost.slice(1);
    return hostname === bare || hostname.endsWith(ruleHost);
  }

  return hostname === ruleHost || hostname.endsWith(`.${ruleHost}`);
}

export function shouldBypassProxy(targetUrl: URL, bypassList: string | undefined): boolean {
  if (!bypassList) return false;
  const hostname = normalizeHost(targetUrl.hostname);
  const port = targetUrl.port || defaultPort(targetUrl.protocol);
  const rules = bypassList.split(/[,;]/);
  for (const rule of rules) {
    if (matchesBypassRule(hostname, port, rule)) {
      return true;
    }
  }
  return false;
}

export function normalizeProxyUrl(
  raw: string | undefined,
  defaultScheme = "http",
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function readEnvValue(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

function selectWindowsProxyServer(proxyServerRaw: string, protocol: string): string | null {
  const trimmed = proxyServerRaw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("=")) {
    return normalizeProxyUrl(trimmed);
  }

  const entries = new Map<string, string>();
  for (const part of trimmed.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (val) entries.set(key, val);
  }

  const protoKey = protocol.replace(":", "").toLowerCase();
  const directMatch =
    entries.get(protoKey) ?? (protoKey === "https" ? entries.get("http") : undefined);
  if (directMatch !== undefined) {
    return normalizeProxyUrl(directMatch, "http");
  }

  const socksMatch = entries.get("socks");
  if (socksMatch !== undefined) {
    return normalizeProxyUrl(socksMatch, "socks5");
  }

  return null;
}

export function parseWindowsProxyOutput(stdout: string, targetUrl: URL): string | null {
  let enabled = false;
  let proxyServer: string | undefined;
  let proxyOverride: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([A-Za-z0-9_]+)\s+REG_[A-Z_]+\s+(.+)$/.exec(line);
    if (!match) continue;
    const name = match[1];
    const value = match[2].trim();
    if (name === "ProxyEnable") {
      const numeric = Number(value);
      enabled = Number.isFinite(numeric) && numeric !== 0;
    } else if (name === "ProxyServer") {
      proxyServer = value;
    } else if (name === "ProxyOverride") {
      proxyOverride = value;
    }
  }

  if (!enabled || !proxyServer) return null;
  if (shouldBypassProxy(targetUrl, proxyOverride)) return null;
  return selectWindowsProxyServer(proxyServer, targetUrl.protocol);
}

export function readWindowsSystemProxy(targetUrl: URL): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "reg.exe",
      ["query", WININET_REG_PATH],
      { windowsHide: true, timeout: WININET_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== "string") {
          resolve(null);
          return;
        }
        resolve(parseWindowsProxyOutput(stdout, targetUrl));
      },
    );
  });
}

export async function resolveProxyForUrl(
  targetUrlInput: string | URL,
  options: ProxyResolveOptions = {},
): Promise<string | null> {
  const targetUrl =
    targetUrlInput instanceof URL ? targetUrlInput : new URL(targetUrlInput);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  const noProxy = readEnvValue(env, ["NO_PROXY", "no_proxy"]);
  const envKeys =
    targetUrl.protocol === "https:"
      ? ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
      : ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

  const rawEnvProxy = readEnvValue(env, envKeys);
  if (rawEnvProxy !== undefined) {
    if (shouldBypassProxy(targetUrl, noProxy)) {
      return null;
    }
    return normalizeProxyUrl(rawEnvProxy);
  }

  if (platform === "win32") {
    const reader = options.readSystemProxy ?? readWindowsSystemProxy;
    return reader(targetUrl);
  }

  return null;
}
