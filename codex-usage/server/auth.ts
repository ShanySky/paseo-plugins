import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";

const ACCOUNT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type CodexIdentityKind = "account_id" | "subject" | "anonymous";

export type CodexAuthResult =
  | {
      status: "ok";
      codexHome: string;
      authPath: string;
      accessToken: string;
      accountId?: string;
      identityKind: CodexIdentityKind;
      accountKey?: string;
      expiresAtMs?: number;
      fingerprint: string;
    }
  | {
      status: "missing" | "invalid";
      codexHome: string;
      authPath: string;
      fingerprint: null;
    };

export function resolveCodexHome(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fallbackHome: string = os.homedir(),
): string {
  const configured = env.CODEX_HOME?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || fallbackHome;
  return path.resolve(home, ".codex");
}

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readObject(
  obj: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  if (!obj) return null;
  const val = obj[key];
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readExpiresAtMs(claims: Record<string, unknown> | null): number | undefined {
  if (!claims) return undefined;
  const exp = claims.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) {
    return undefined;
  }
  return exp > 1e12 ? exp : exp * 1000;
}

function formatAccountIdKey(accountId: string): string {
  if (!accountId.includes("@") && ACCOUNT_KEY_PATTERN.test(accountId)) {
    return accountId;
  }
  return hashAccountKey(`acct:${accountId}`);
}

export async function readCodexAuth(codexHomeInput: string): Promise<CodexAuthResult> {
  const codexHome = path.resolve(codexHomeInput);
  const authPath = path.join(codexHome, "auth.json");

  let rawText: string;
  try {
    rawText = await readFile(authPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      status: code === "ENOENT" ? "missing" : "invalid",
      codexHome,
      authPath,
      fingerprint: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      status: "invalid",
      codexHome,
      authPath,
      fingerprint: null,
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "invalid",
      codexHome,
      authPath,
      fingerprint: null,
    };
  }

  const root = parsed as Record<string, unknown>;
  const tokens = readObject(root, "tokens");
  const accessToken = readNonEmptyString(tokens?.access_token);
  if (!accessToken) {
    return {
      status: "invalid",
      codexHome,
      authPath,
      fingerprint: null,
    };
  }

  const idToken = readNonEmptyString(tokens?.id_token);
  const explicitAccountId = readNonEmptyString(tokens?.account_id);

  const accessClaims = decodeJwtPayload(accessToken);
  const idClaims = decodeJwtPayload(idToken);
  const accessAuth = readObject(accessClaims, "https://api.openai.com/auth");
  const idAuth = readObject(idClaims, "https://api.openai.com/auth");

  const claimAccountId =
    readNonEmptyString(accessAuth?.chatgpt_account_id) ??
    readNonEmptyString(accessClaims?.chatgpt_account_id) ??
    readNonEmptyString(idAuth?.chatgpt_account_id) ??
    readNonEmptyString(idClaims?.chatgpt_account_id);

  const accountId = explicitAccountId ?? claimAccountId;

  let identityKind: CodexIdentityKind;
  let accountKey: string | undefined;

  if (accountId) {
    identityKind = "account_id";
    accountKey = formatAccountIdKey(accountId);
  } else {
    const subject =
      readNonEmptyString(accessClaims?.sub) ??
      readNonEmptyString(idClaims?.sub) ??
      readNonEmptyString(accessAuth?.chatgpt_user_id) ??
      readNonEmptyString(idAuth?.chatgpt_user_id) ??
      readNonEmptyString(accessClaims?.user_id) ??
      readNonEmptyString(idClaims?.user_id);

    if (subject) {
      const issuer =
        readNonEmptyString(accessClaims?.iss) ?? readNonEmptyString(idClaims?.iss) ?? "";
      identityKind = "subject";
      accountKey = hashAccountKey(`subject:${issuer}\0${subject}`);
    } else {
      identityKind = "anonymous";
    }
  }

  const expiresAtMs = readExpiresAtMs(accessClaims);
  const fingerprint = hashAccountKey(`${accessToken}\0${accountId ?? ""}`);

  return {
    status: "ok",
    codexHome,
    authPath,
    accessToken,
    ...(accountId ? { accountId } : {}),
    identityKind,
    ...(accountKey ? { accountKey } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    fingerprint,
  };
}
