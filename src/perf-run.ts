// What a run cost the machine it was traced on.

/** Sink costs belong to the run. The time of an append is only knowable
 * AFTER that line is on disk. Don't rewrite it or double the write rate. */
export class RunMeter {
  private start = Bun.nanoseconds();
  private initial = usage();
  private records = 0;
  private bytes = 0;
  private encode = 0;
  private write = 0;
  private publish = 0;
  private longest = 0;

  appended(start: number, encoded: number, bytes: number) {
    const end = Bun.nanoseconds();
    this.records++;
    this.bytes += bytes;
    this.encode += encoded - start;
    this.write += end - encoded;
    this.longest = Math.max(this.longest, end - start);
  }
  published(start: number) { this.publish += Bun.nanoseconds() - start; }

  snapshot() {
    const from = this.initial;
    const to = usage();
    const us = (ns: number) => Math.round(ns / 1000);
    return {
      wallUs: us(Bun.nanoseconds() - this.start),
      records: this.records, jsonlBytes: this.bytes,
      encodeUs: us(this.encode), writeUs: us(this.write), maxAppendUs: us(this.longest),
      publishUs: us(this.publish),
      ...(from && to ? {
        userUs: to.userCPUTime - from.userCPUTime, systemUs: to.systemCPUTime - from.systemCPUTime,
        peakRssKiB: peakKiB(to.maxRSS, process.memoryUsage().rss), fsRead: to.fsRead - from.fsRead, fsWrite: to.fsWrite - from.fsWrite,
      } : {}),
    };
  }
}
export type RunPerformance = ReturnType<RunMeter["snapshot"]>;

/** getrusage counts peak memory in KiB on Linux and in bytes on macOS, and the
 * runtime may or may not convert it. A peak in bytes is never below what is
 * in use now; the same peak in KiB is a thousand times below it. */
export const peakKiB = (maxRss: number, rssBytes: number): number => (maxRss >= rssBytes / 2 ? Math.round(maxRss / 1024) : maxRss);

function usage() {
  try { return process.resourceUsage(); } catch { return null; }
}
