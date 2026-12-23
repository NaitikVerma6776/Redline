import { open } from "node:fs/promises";

// Bound agent-written result files as well as pipe output.
export async function readBoundedTextFile(path: string, limit: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error("Subprocess result file exceeded its limit.");
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await file.close();
  }
}

// Drain streams after overflow without retaining further bytes. Never return a
// truncated prefix, since it may split a credential or a JSON record.
export class BoundedOutput {
  private chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;
  constructor(private readonly limit: number) {}
  push(chunk: Buffer): void {
    if (this.truncated) return;
    if (chunk.length > this.limit - this.bytes) {
      this.truncated = true;
      this.chunks = [];
      return;
    }
    this.bytes += chunk.length;
    this.chunks.push(chunk);
  }
  buffer(): Buffer {
    if (this.truncated) throw new Error("Subprocess output exceeded its limit.");
    return Buffer.concat(this.chunks, this.bytes);
  }
}

export class CommandOutputLimitError extends Error {
  constructor(readonly exitCode: number | null, readonly timedOut: boolean) {
    super("Subprocess output exceeded its limit; output omitted.");
    this.name = "CommandOutputLimitError";
  }
}

export const STDOUT_LIMIT = 4 * 1024 * 1024;
export const STDERR_LIMIT = 1024 * 1024;
