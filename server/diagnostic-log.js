// @ts-check
'use strict';
const fs = require('fs');
const path = require('path');
const { cleanRow } = require('../shared/playback-diagnostics.mjs');

const SAMPLE_MS = 50;
const LATE_MS = 100;
const DAY = 86400000;
const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const pad = (n, size = 2) => String(n).padStart(size, '0');
// The server's own clock and zone, so one evening stays in one file and reads naturally.
function localDay(at) {
  const d = new Date(at);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function localTime(at) {
  const d = new Date(at),
    offset = -d.getTimezoneOffset(),
    sign = offset < 0 ? '-' : '+';
  return (
    localDay(at) +
    'T' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes()) +
    ':' +
    pad(d.getSeconds()) +
    '.' +
    pad(d.getMilliseconds(), 3) +
    sign +
    pad(Math.floor(Math.abs(offset) / 60)) +
    ':' +
    pad(Math.abs(offset) % 60)
  );
}

/**
 * One timeline per day of what players and the server saw, kept on the server so a
 * problem can be read afterwards without asking viewers for anything. Lines are JSON:
 * server log lines (`source: 'server'`) and viewer player rows (`source: 'viewer'`).
 * Writes are batched and asynchronous so playback never waits on the disk, and the
 * folder never grows past its size limit.
 */
class DiagnosticLog {
  /**
   * @param {{directory:string, keepDays:number, maxBytes:number, logger?:any, now?:() => number}} options
   */
  constructor({ directory, keepDays, maxBytes, logger, now = Date.now }) {
    this.directory = directory;
    this.keepDays = keepDays;
    this.maxBytes = maxBytes;
    this.logger = logger;
    this.now = now;
    /** @type {Map<string,string[]>} lines waiting to be written, per day */
    this.pending = new Map();
    /** @type {Map<string,number>} bytes on disk per day */
    this.sizes = new Map();
    /** @type {Map<string,number>} last accepted sequence per viewer page load */
    this.cursors = new Map();
    this.full = '';
    this.writing = fs.promises
      .mkdir(directory, { recursive: true })
      .then(() => this.pruneFiles())
      .catch(error => {
        this.logger?.warn?.('Diagnostics', `Diagnostics folder unavailable: ${error.message}`);
      });
    // Use monotonic time for delay and wall time only for the timeline.
    this.lastTick = performance.now();
    this.sampler = setInterval(() => this.sampleLoop(performance.now()), SAMPLE_MS);
    this.sampler.unref();
    this.timer = setInterval(() => void this.flush(), 2000);
    this.pruner = setInterval(() => void this.prune(), 3600000);
    this.timer.unref?.();
    this.pruner.unref?.();
  }
  sampleLoop(tick) {
    const delay = tick - this.lastTick - SAMPLE_MS;
    this.lastTick = tick;
    if (delay < LATE_MS) return;
    const at = this.now(),
      delayMs = Math.round(delay);
    this.append(at, {
      at: localTime(at),
      source: 'server',
      tag: 'EventLoop',
      level: 'warn',
      delayMs,
      message: 'Server timer ran ' + delayMs + ' ms late',
    });
  }
  append(at, line) {
    const day = localDay(at),
      lines = this.pending.get(day) || [];
    if (lines.length >= 20000) return;
    lines.push(JSON.stringify(line));
    this.pending.set(day, lines);
  }
  /** A line the server logged at info or above. */
  server(level, tag, message) {
    const at = this.now();
    this.append(at, { at: localTime(at), source: 'server', level, tag, message: String(message).slice(0, 2000) });
  }
  /**
   * Rows uploaded by one viewer's player. Each row passes the recorder's own allowlist
   * again. The cursor advances on acceptance, before the asynchronous flush.
   * @param {{room:any, viewerId:string, name:string, title?:string, stream:string, rows:any[]}} upload
   * @returns {number} rows accepted by the recorder
   */
  viewer({ room, viewerId, name, title, stream, rows }) {
    const key = viewerId + '|' + stream,
      after = this.cursors.get(key) || 0,
      now = this.now();
    let last = after,
      kept = 0;
    for (const raw of rows) {
      const row = cleanRow(raw);
      if (!row || row.sequence <= after || Math.abs(row.at - now) > DAY) continue;
      last = Math.max(last, row.sequence);
      kept++;
      // The player's own change counters are kept apart so they never shadow the room's ID.
      const { at, room: roomChanges, media, stream: streamChanges, grant, observation, ...fields } = row;
      this.append(at, {
        at: localTime(at),
        source: 'viewer',
        room: room.roomId,
        roomName: room.name || undefined,
        viewer: name,
        viewerId,
        title,
        ...fields,
        changes: { room: roomChanges, media, stream: streamChanges, grant, observation },
      });
    }
    if (last > after) {
      this.cursors.delete(key);
      this.cursors.set(key, last);
      if (this.cursors.size > 2000) this.cursors.delete(this.cursors.keys().next().value);
    }
    return kept;
  }
  flush() {
    // Extend older destinations before a newer batch can reclaim their space.
    const batches = [...this.pending].sort(([a], [b]) => a.localeCompare(b));
    this.pending.clear();
    if (!batches.length) return this.writing;
    this.writing = this.writing.then(async () => {
      for (const [day, lines] of batches) {
        const text = lines.join('\n') + '\n',
          bytes = Buffer.byteLength(text);
        if (this.total() + bytes > this.maxBytes) await this.pruneFiles(bytes, day);
        // Never grow past the limit, even within one busy day.
        if (this.total() + bytes > this.maxBytes) {
          if (this.full !== day) {
            this.full = day;
            this.logger?.warn?.(
              'Diagnostics',
              'The diagnostics folder is full, so new entries are skipped until the oldest day is removed. Raise diagnostics.max_mb to keep more.',
            );
          }
          continue;
        }
        try {
          await fs.promises.appendFile(path.join(this.directory, day + '.jsonl'), text);
          this.sizes.set(day, (this.sizes.get(day) || 0) + bytes);
        } catch (error) {
          this.logger?.warn?.('Diagnostics', `Could not write diagnostics: ${error.message}`);
        }
      }
    });
    return this.writing;
  }
  total() {
    let sum = 0;
    for (const size of this.sizes.values()) sum += size;
    return sum;
  }
  prune() {
    this.writing = this.writing.then(() => this.pruneFiles());
    return this.writing;
  }
  /** Runs on the write queue. Preserve today and the daily file the incoming batch extends. */
  async pruneFiles(bytes = 0, writeDay = '') {
    let files;
    try {
      files = await fs.promises.readdir(this.directory);
    } catch {
      return;
    }
    const days = [];
    for (const name of files.sort()) {
      const day = FILE.exec(name)?.[1];
      if (!day) continue;
      const file = path.join(this.directory, name),
        stat = await fs.promises.stat(file).catch(() => undefined);
      if (stat) days.push({ day, file, size: stat.size });
    }
    this.sizes = new Map(days.map(item => [item.day, item.size]));
    const now = this.now(),
      today = localDay(now),
      start = new Date(now);
    start.setHours(12, 0, 0, 0);
    start.setDate(start.getDate() - (this.keepDays - 1));
    const oldest = localDay(start.getTime());
    const eligible = days.filter(item => item.day !== today && item.day !== writeDay);
    const remove = async ({ day, file }) => {
      if (day === localDay(this.now())) return false;
      try {
        await fs.promises.unlink(file);
      } catch {
        return false;
      }
      this.sizes.delete(day);
      return true;
    };
    for (const item of eligible) {
      if (item.day >= oldest) break;
      await remove(item);
    }

    const archives = eligible.filter(item => item.day >= oldest && item.size > 0);
    let remaining = archives.reduce((sum, item) => sum + item.size, 0),
      needed = this.total() + bytes - this.maxBytes;
    for (const item of archives) {
      // Keep the remaining archives if the batch cannot fit, including after a failed unlink.
      if (needed <= 0 || (bytes > 0 && needed > remaining)) break;
      remaining -= item.size;
      if (await remove(item)) needed -= item.size;
    }
  }
  async close() {
    clearInterval(this.sampler);
    clearInterval(this.timer);
    clearInterval(this.pruner);
    await this.flush();
  }
}

module.exports = { DiagnosticLog };
