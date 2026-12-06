/**
 * In-memory sliding-window counters, e.g. "failed logins from this IP in the
 * last 10 minutes". Bounded: at most MAX_KEYS keys (the oldest is dropped) and
 * at most MAX_HITS timestamps per key, and a periodic sweep removes keys with
 * nothing recent - so an attack can't grow memory without limit.
 * Reset on restart (acceptable: account locks are persisted separately).
 */
const clock = { now: () => Date.now() }; // overridable in tests

const MAX_KEYS = 10000;
const MAX_HITS = 500;
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // nothing needs more than an hour of history

class Windows {
  constructor() {
    this.map = new Map(); // key -> [{ t, v }]
  }

  /** Record one hit (optionally with a value, e.g. the email tried) and return the list for this key. */
  hit(key, value = null) {
    const now = clock.now();
    let list = this.map.get(key);
    if (!list) {
      if (this.map.size >= MAX_KEYS) this.map.delete(this.map.keys().next().value);
      list = [];
      this.map.set(key, list);
    }
    list.push({ t: now, v: value });
    if (list.length > MAX_HITS) list.splice(0, list.length - MAX_HITS);
    return list;
  }

  /** Hits for this key within the last `ms`. */
  recent(key, ms) {
    const list = this.map.get(key);
    if (!list) return [];
    const since = clock.now() - ms;
    return list.filter((h) => h.t >= since);
  }

  count(key, ms) { return this.recent(key, ms).length; }

  /** Distinct values recorded for this key within the last `ms`. */
  distinct(key, ms) { return new Set(this.recent(key, ms).map((h) => h.v).filter((v) => v !== null)).size; }

  clear(key) { this.map.delete(key); }

  sweep() {
    const since = clock.now() - MAX_AGE_MS;
    for (const [key, list] of this.map) {
      const kept = list.filter((h) => h.t >= since);
      if (kept.length) this.map.set(key, kept); else this.map.delete(key);
    }
  }

  get size() { return this.map.size; }
  reset() { this.map.clear(); }
}

const windows = new Windows();
const sweeper = setInterval(() => windows.sweep(), 5 * 60 * 1000);
sweeper.unref?.();

module.exports = { windows, Windows, clock, MAX_KEYS };
