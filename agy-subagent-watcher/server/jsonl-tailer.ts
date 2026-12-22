import { watch, type FSWatcher } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  isSamePath,
  openSafeTranscriptFile,
  type TranscriptFileKind,
} from "./path-safety.js";

export interface TailerLineEvent {
  record: Record<string, unknown>;
  fileKind: TranscriptFileKind;
  generation: number;
  lineNumber: number;
}

export interface TailerResetEvent {
  generation: number;
  fileKind: TranscriptFileKind;
}

export interface TailerTruncatedLineEvent {
  generation: number;
  fileKind: TranscriptFileKind;
  droppedBytes: number;
}

export interface TailerMalformedLineEvent {
  generation: number;
  fileKind: TranscriptFileKind;
  lineNumber: number;
}

export interface JsonlTailerOptions {
  brainRoot: string;
  conversationId: string;
  pollIntervalMs?: number;
  maxLineBytes?: number;
  chunkBytes?: number;
  maxTickBytes?: number;
  openTranscriptFile?: typeof openSafeTranscriptFile;
  onLine: (event: TailerLineEvent) => void;
  onReset: (event: TailerResetEvent) => void;
  onTruncatedLine?: (event: TailerTruncatedLineEvent) => void;
  onMalformedLine?: (event: TailerMalformedLineEvent) => void;
  onBatchEnd?: () => void;
  onFirstReadComplete?: (hasFile: boolean) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_LINE_BYTES = 512 * 1024;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_TICK_BYTES = 2 * 1024 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class JsonlTailer {
  private readonly brainRoot: string;
  private readonly conversationId: string;
  private readonly pollIntervalMs: number;
  private readonly maxLineBytes: number;
  private readonly chunkBytes: number;
  private readonly maxTickBytes: number;
  private readonly openTranscriptFile: typeof openSafeTranscriptFile;
  private readonly onLine: (event: TailerLineEvent) => void;
  private readonly onReset: (event: TailerResetEvent) => void;
  private readonly onTruncatedLine?: (event: TailerTruncatedLineEvent) => void;
  private readonly onMalformedLine?: (event: TailerMalformedLineEvent) => void;
  private readonly onBatchEnd?: () => void;
  private readonly onFirstReadComplete?: (hasFile: boolean) => void;

  private activeFilePath: string | null = null;
  private activeFileKind: TranscriptFileKind | null = null;
  private fileIdentity: string | null = null;
  private hasOpenedOnce = false;
  private offset = 0;
  private partialLine = "";
  private partialBytes = 0;
  private discardingOversizeLine = false;
  private droppedBytes = 0;
  private decoder = new StringDecoder("utf8");
  private generation = 0;
  private lineNumber = 0;

  private reading = false;
  private pendingRead = false;
  private currentReadPromise: Promise<void> | null = null;
  private watcher: FSWatcher | null = null;
  private watchedDir: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private immediateTimer: ReturnType<typeof setImmediate> | null = null;
  private started = false;
  private disposed = false;
  private reportedFirstRead = false;

  constructor(options: JsonlTailerOptions) {
    this.brainRoot = options.brainRoot;
    this.conversationId = options.conversationId;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.maxTickBytes = options.maxTickBytes ?? DEFAULT_MAX_TICK_BYTES;
    this.openTranscriptFile = options.openTranscriptFile ?? openSafeTranscriptFile;
    this.onLine = options.onLine;
    this.onReset = options.onReset;
    this.onTruncatedLine = options.onTruncatedLine;
    this.onMalformedLine = options.onMalformedLine;
    this.onBatchEnd = options.onBatchEnd;
    this.onFirstReadComplete = options.onFirstReadComplete;
  }

  getGeneration(): number {
    return this.generation;
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.triggerRead();
    this.pollTimer = setInterval(() => {
      this.triggerRead();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  triggerRead(): void {
    if (this.disposed) return;
    if (this.reading) {
      this.pendingRead = true;
      return;
    }
    void this.readNow();
  }

  async readNow(): Promise<void> {
    if (this.disposed) return;
    if (this.reading) {
      this.pendingRead = true;
      await this.currentReadPromise;
      return;
    }

    this.reading = true;
    const run = this.executeRead().finally(() => {
      this.reading = false;
      this.currentReadPromise = null;
      if (!this.disposed && this.pendingRead) {
        this.pendingRead = false;
        this.scheduleFollowUpRead();
      }
    });
    this.currentReadPromise = run;
    await run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.pendingRead = false;
    if (this.immediateTimer) {
      clearImmediate(this.immediateTimer);
      this.immediateTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeWatcher();
  }

  private scheduleFollowUpRead(): void {
    if (this.disposed || this.immediateTimer) return;
    this.immediateTimer = setImmediate(() => {
      this.immediateTimer = null;
      this.triggerRead();
    });
    this.immediateTimer.unref?.();
  }

  private closeWatcher(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close errors.
      }
      this.watcher = null;
      this.watchedDir = null;
    }
  }

  private ensureWatcher(logsDir: string): void {
    if (this.disposed) return;
    if (this.watcher && this.watchedDir && isSamePath(this.watchedDir, logsDir)) {
      return;
    }
    this.closeWatcher();
    try {
      const nextWatcher = watch(logsDir, { persistent: false }, (eventType) => {
        if (this.disposed) return;
        if (eventType === "rename") {
          this.closeWatcher();
        }
        this.triggerRead();
      });
      nextWatcher.on("error", () => {
        if (this.watcher === nextWatcher) {
          this.closeWatcher();
        }
        if (!this.disposed) {
          this.triggerRead();
        }
      });
      this.watcher = nextWatcher;
      this.watchedDir = logsDir;
    } catch {
      this.closeWatcher();
    }
  }

  private notifyFirstRead(hasFile: boolean): void {
    if (this.disposed || this.reportedFirstRead) return;
    this.reportedFirstRead = true;
    this.onFirstReadComplete?.(hasFile);
  }

  private async executeRead(): Promise<void> {
    const startGen = this.generation;
    const opened = await this.openTranscriptFile(this.brainRoot, this.conversationId);
    if (!opened) {
      if (!this.disposed && this.generation === startGen) {
        this.closeWatcher();
        this.notifyFirstRead(false);
      }
      return;
    }

    const { fh, stat: st, filePath, logsDir, kind } = opened;
    let emitted = false;
    try {
      if (this.disposed || this.generation !== startGen) return;

      this.ensureWatcher(logsDir);

      const birthtimeNs = st.birthtimeNs ?? 0n;
      const identity = `${st.dev.toString()}:${st.ino.toString()}:${birthtimeNs.toString()}`;
      const fileSize = Number(st.size);
      let readGen = startGen;

      const needsReset =
        this.hasOpenedOnce &&
        (this.activeFilePath === null ||
          !isSamePath(this.activeFilePath, filePath) ||
          this.activeFileKind !== kind ||
          this.fileIdentity !== identity ||
          fileSize < this.offset);

      if (needsReset) {
        this.generation += 1;
        readGen = this.generation;
        this.offset = 0;
        this.partialLine = "";
        this.partialBytes = 0;
        this.discardingOversizeLine = false;
        this.droppedBytes = 0;
        this.decoder = new StringDecoder("utf8");
        this.lineNumber = 0;
        this.activeFilePath = filePath;
        this.activeFileKind = kind;
        this.fileIdentity = identity;
        emitted = true;
        this.onReset({ generation: readGen, fileKind: kind });
      } else if (!this.hasOpenedOnce) {
        this.hasOpenedOnce = true;
        this.activeFilePath = filePath;
        this.activeFileKind = kind;
        this.fileIdentity = identity;
      }

      if (fileSize > this.offset) {
        let tickBytes = 0;
        const buffer = Buffer.allocUnsafe(this.chunkBytes);
        while (!this.disposed && this.generation === readGen && tickBytes < this.maxTickBytes) {
          const remaining = fileSize - this.offset;
          if (remaining <= 0) break;
          const toRead = Math.min(this.chunkBytes, remaining, this.maxTickBytes - tickBytes);
          const { bytesRead } = await fh.read(buffer, 0, toRead, this.offset);
          if (this.disposed || this.generation !== readGen) return;
          if (bytesRead <= 0) break;

          this.offset += bytesRead;
          tickBytes += bytesRead;
          const text = this.decoder.write(buffer.subarray(0, bytesRead));
          if (this.processDecodedText(text, kind, readGen)) {
            emitted = true;
          }
        }

        if (!this.disposed && this.generation === readGen && this.offset < fileSize) {
          this.pendingRead = true;
        }
      }

      this.notifyFirstRead(true);
    } catch {
      // Read errors are treated as transient on a live append-only file.
    } finally {
      await fh.close().catch(() => {});
    }

    if (!this.disposed && emitted) {
      this.onBatchEnd?.();
    }
  }

  private processDecodedText(
    text: string,
    fileKind: TranscriptFileKind,
    readGen: number,
  ): boolean {
    if (text.length === 0) return false;
    let emitted = false;
    let cursor = 0;

    while (cursor < text.length) {
      if (this.disposed || this.generation !== readGen) return emitted;
      const newlineIndex = text.indexOf("\n", cursor);

      if (newlineIndex === -1) {
        const segment = text.slice(cursor);
        const segmentBytes = Buffer.byteLength(segment, "utf8");
        if (this.discardingOversizeLine) {
          this.droppedBytes += segmentBytes;
        } else if (this.partialBytes + segmentBytes > this.maxLineBytes) {
          this.droppedBytes = this.partialBytes + segmentBytes;
          this.partialLine = "";
          this.partialBytes = 0;
          this.discardingOversizeLine = true;
        } else {
          this.partialLine += segment;
          this.partialBytes += segmentBytes;
        }
        break;
      }

      const segment = text.slice(cursor, newlineIndex);
      const segmentBytes = Buffer.byteLength(segment, "utf8");
      cursor = newlineIndex + 1;

      if (this.discardingOversizeLine) {
        this.droppedBytes += segmentBytes;
        const totalDropped = this.droppedBytes;
        this.discardingOversizeLine = false;
        this.droppedBytes = 0;
        this.lineNumber += 1;
        this.onTruncatedLine?.({
          generation: readGen,
          fileKind,
          droppedBytes: totalDropped,
        });
        emitted = true;
        continue;
      }

      if (this.partialBytes + segmentBytes > this.maxLineBytes) {
        const totalDropped = this.partialBytes + segmentBytes;
        this.partialLine = "";
        this.partialBytes = 0;
        this.lineNumber += 1;
        this.onTruncatedLine?.({
          generation: readGen,
          fileKind,
          droppedBytes: totalDropped,
        });
        emitted = true;
        continue;
      }

      const rawLine = this.partialLine + segment;
      this.partialLine = "";
      this.partialBytes = 0;

      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length === 0) continue;

      this.lineNumber += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.onMalformedLine?.({
          generation: readGen,
          fileKind,
          lineNumber: this.lineNumber,
        });
        emitted = true;
        continue;
      }

      if (isPlainRecord(parsed)) {
        this.onLine({
          record: parsed,
          fileKind,
          generation: readGen,
          lineNumber: this.lineNumber,
        });
        emitted = true;
      } else {
        this.onMalformedLine?.({
          generation: readGen,
          fileKind,
          lineNumber: this.lineNumber,
        });
        emitted = true;
      }
    }

    return emitted;
  }
}
