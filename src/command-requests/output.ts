/** Return a valid UTF-8 suffix whose encoded size never exceeds the byte budget. */
export function utf8Tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - maxBytes);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return { text: bytes.subarray(start).toString("utf8"), truncated: start > 0 };
}

/** Retain newest bytes while continuing to drain every data event. */
export class OutputTail {
  private bytes = Buffer.alloc(0);
  private start = 0;
  private length = 0;
  truncated = false;
  constructor(private readonly cap: number) {}
  append(chunk: Buffer): void {
    const total = this.length + chunk.length;
    if (total > this.cap) this.truncated = true;
    if (!this.cap || !chunk.length) return;
    if (chunk.length >= this.cap) {
      if (this.bytes.length !== this.cap) this.bytes = Buffer.allocUnsafe(this.cap);
      chunk.copy(this.bytes, 0, chunk.length - this.cap);
      this.start = 0; this.length = this.cap;
      return;
    }
    const needed = Math.min(this.cap, total);
    if (needed > this.bytes.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.cap, Math.max(needed, this.bytes.length * 2, 1024)));
      this.copyTo(grown);
      this.bytes = grown; this.start = 0;
    }
    const discarded = Math.max(0, total - this.cap);
    this.start = (this.start + discarded) % this.bytes.length;
    this.length -= discarded;
    const end = (this.start + this.length) % this.bytes.length;
    const first = Math.min(chunk.length, this.bytes.length - end);
    chunk.copy(this.bytes, end, 0, first);
    chunk.copy(this.bytes, 0, first);
    this.length += chunk.length;
  }
  private copyTo(target: Buffer): void {
    const first = Math.min(this.length, this.bytes.length - this.start);
    this.bytes.copy(target, 0, this.start, this.start + first);
    this.bytes.copy(target, first, 0, this.length - first);
  }
  checkpoint(): { bytes: Buffer; truncated: boolean } {
    const bytes = Buffer.allocUnsafe(this.length);
    this.copyTo(bytes);
    return { bytes, truncated: this.truncated };
  }
  changedSince(checkpoint: ReturnType<OutputTail["checkpoint"]>): boolean {
    if (this.truncated !== checkpoint.truncated || this.length !== checkpoint.bytes.length) return true;
    const first = Math.min(this.length, this.bytes.length - this.start);
    return !this.bytes.subarray(this.start, this.start + first).equals(checkpoint.bytes.subarray(0, first)) ||
      !this.bytes.subarray(0, this.length - first).equals(checkpoint.bytes.subarray(first));
  }
  snapshot(): { text: string; truncated: boolean; responseTruncated: boolean } {
    const bytes = Buffer.allocUnsafe(this.length);
    this.copyTo(bytes);
    const decoded = utf8Tail(bytes.toString("utf8"), this.cap);
    return { text: decoded.text, truncated: this.truncated, responseTruncated: decoded.truncated };
  }
  take(): string {
    const text = this.snapshot().text;
    this.bytes = Buffer.alloc(0);
    this.start = 0; this.length = 0;
    return text;
  }
}
