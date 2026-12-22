import http from "node:http";
import https from "node:https";
import type net from "node:net";
import tls from "node:tls";

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_VALUE_PATTERN = /[\r\n\0\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export interface HttpGetTextOptions {
  headers?: Record<string, string>;
  proxyUrl?: string | null;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface HttpTextResponse {
  status: number;
  contentType: string;
  text: string;
}

function defaultPort(protocol: string): number {
  return protocol === "https:" ? 443 : 80;
}

function targetPortNumber(url: URL): number {
  if (url.port) {
    const parsed = Number(url.port);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return defaultPort(url.protocol);
}

function hostHeaderValue(url: URL): string {
  const isDefault =
    !url.port ||
    (url.protocol === "https:" && url.port === "443") ||
    (url.protocol === "http:" && url.port === "80");
  return isDefault ? url.hostname : `${url.hostname}:${url.port}`;
}

function validateAndCopyHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new Error("Invalid request header name");
    }
    if (typeof value !== "string" || INVALID_HEADER_VALUE_PATTERN.test(value)) {
      throw new Error("Invalid request header value");
    }
    out[name] = value;
  }
  return out;
}

function safeError(prefix: string, err: unknown): Error {
  const code =
    err !== null && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  if (code === "ERR_INVALID_CHAR" || code === "ERR_HTTP_INVALID_HEADER_VALUE") {
    return new Error(`${prefix}: invalid header or request parameter`);
  }
  if (err instanceof Error) {
    return new Error(`${prefix}: ${err.message}`);
  }
  return new Error(prefix);
}

export async function httpGetText(
  urlInput: string,
  options: HttpGetTextOptions = {},
): Promise<HttpTextResponse> {
  const target = new URL(urlInput);
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new Error(`Unsupported target protocol: ${target.protocol}`);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  if (options.signal?.aborted) {
    throw new Error("Request aborted");
  }

  const proxyUrl = options.proxyUrl ? new URL(options.proxyUrl) : null;
  if (proxyUrl && proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:") {
    throw new Error(`Unsupported proxy scheme: ${proxyUrl.protocol}`);
  }

  const safeCustomHeaders = validateAndCopyHeaders(options.headers);
  const requestHeaders: Record<string, string> = {
    ...safeCustomHeaders,
    "Accept-Encoding": "identity",
    Connection: "close",
  };

  return new Promise<HttpTextResponse>((resolve, reject) => {
    let settled = false;
    let activeTimer: ReturnType<typeof setTimeout> | undefined;
    let connectReq: http.ClientRequest | undefined;
    let mainReq: http.ClientRequest | undefined;
    let tunnelAgent: http.Agent | undefined;
    let tunnelSocket: net.Socket | undefined;
    let tlsSocket: tls.TLSSocket | undefined;

    const cleanup = () => {
      if (activeTimer !== undefined) {
        clearTimeout(activeTimer);
        activeTimer = undefined;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const destroyHandles = () => {
      try {
        mainReq?.destroy();
      } catch {
        // Ignore teardown errors.
      }
      try {
        connectReq?.destroy();
      } catch {
        // Ignore teardown errors.
      }
      try {
        tlsSocket?.destroy();
      } catch {
        // Ignore teardown errors.
      }
      try {
        tunnelSocket?.destroy();
      } catch {
        // Ignore teardown errors.
      }
      try {
        tunnelAgent?.destroy();
      } catch {
        // Ignore teardown errors.
      }
    };

    const settleResolve = (value: HttpTextResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyHandles();
      resolve(value);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyHandles();
      reject(err);
    };

    const onAbort = () => {
      settleReject(new Error("Request aborted"));
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    activeTimer = setTimeout(() => {
      settleReject(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    activeTimer.unref?.();

    const sendHttpRequest = (connectedSocket?: net.Socket | tls.TLSSocket) => {
      try {
        const port = targetPortNumber(target);
        const onResponse = (res: http.IncomingMessage) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            totalBytes += buf.byteLength;
            if (totalBytes > maxBytes) {
              settleReject(new Error("Response exceeded maximum size limit"));
              return;
            }
            chunks.push(buf);
          });

          res.on("end", () => {
            if (settled) return;
            const rawCt = res.headers["content-type"];
            const contentType = Array.isArray(rawCt) ? rawCt.join(", ") : (rawCt ?? "");
            settleResolve({
              status: res.statusCode ?? 0,
              contentType,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });

          res.on("error", (err) => {
            settleReject(safeError("Upstream response error", err));
          });
        };

        let req: http.ClientRequest;
        if (connectedSocket) {
          const agent = new http.Agent({ keepAlive: false });
          agent.createConnection = () => connectedSocket;
          tunnelAgent = agent;
          req = http.request(
            {
              hostname: target.hostname,
              port,
              path: `${target.pathname}${target.search}`,
              method: "GET",
              headers: {
                Host: hostHeaderValue(target),
                ...requestHeaders,
              },
              agent,
            },
            onResponse,
          );
        } else {
          const transport = target.protocol === "https:" ? https : http;
          req = transport.request(
            {
              protocol: target.protocol,
              hostname: target.hostname,
              port,
              path: `${target.pathname}${target.search}`,
              method: "GET",
              headers: {
                Host: hostHeaderValue(target),
                ...requestHeaders,
              },
              agent: false,
            },
            onResponse,
          );
        }

        mainReq = req;
        req.on("error", (err) => {
          settleReject(safeError("Upstream request failed", err));
        });
        req.end();
      } catch (err) {
        settleReject(safeError("Upstream request failed", err));
      }
    };

    if (!proxyUrl) {
      sendHttpRequest();
      return;
    }

    try {
      const proxyTransport = proxyUrl.protocol === "https:" ? https : http;
      const proxyPort = targetPortNumber(proxyUrl);
      const authority = `${target.hostname}:${targetPortNumber(target)}`;
      const connectHeaders: Record<string, string> = {
        Host: authority,
      };

      if (proxyUrl.username || proxyUrl.password) {
        const rawUser = decodeURIComponent(proxyUrl.username);
        const rawPass = decodeURIComponent(proxyUrl.password);
        const encoded = Buffer.from(`${rawUser}:${rawPass}`, "utf8").toString("base64");
        connectHeaders["Proxy-Authorization"] = `Basic ${encoded}`;
      }

      connectReq = proxyTransport.request({
        protocol: proxyUrl.protocol,
        hostname: proxyUrl.hostname,
        port: proxyPort,
        method: "CONNECT",
        path: authority,
        headers: connectHeaders,
        agent: false,
      });

      connectReq.on("connect", (res, socket, head) => {
        try {
          if (settled) {
            socket.destroy();
            return;
          }
          tunnelSocket = socket;
          socket.on("error", (err) => {
            settleReject(safeError("Proxy tunnel socket error", err));
          });

          if (res.statusCode !== 200) {
            settleReject(new Error(`Proxy CONNECT returned HTTP ${res.statusCode ?? 0}`));
            return;
          }

          if (head && head.length > 0) {
            socket.unshift(head);
          }

          if (target.protocol === "https:") {
            const secureSocket = tls.connect({
              socket,
              servername: target.hostname,
              ALPNProtocols: ["http/1.1"],
            });
            tlsSocket = secureSocket;
            secureSocket.on("error", (err) => {
              settleReject(safeError("TLS handshake via proxy failed", err));
            });
            sendHttpRequest(secureSocket);
          } else {
            sendHttpRequest(socket);
          }
        } catch (err) {
          settleReject(safeError("Proxy tunnel setup failed", err));
        }
      });

      connectReq.on("error", (err) => {
        settleReject(safeError("Proxy connection failed", err));
      });
      connectReq.end();
    } catch (err) {
      settleReject(safeError("Proxy connection failed", err));
    }
  });
}
