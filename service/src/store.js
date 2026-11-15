'use strict';
/*
 * Tiny JSON-file store — same discipline as SameTree's store (the
 * pattern is copied deliberately): every mutation runs inside a
 * lockfile-held transaction that RELOADS from disk first, applies the
 * change, then writes back atomically (tmp file + rename). The HTTP
 * server and the scheduler share this file; a naive write-back would
 * lose updates whenever they interleave.
 */
const fs = require('fs');
const path = require('path');

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;
const MAX_EVENTS = 500;

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.lockPath = filePath + '.lock';
    // The lockfile lives beside the data file; both need the directory
    // to exist before the first transaction (acquireLock would
    // otherwise fail with ENOENT on a fresh install).
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.data = Store.emptyData();
    this.load();
  }

  static emptyData() {
    return {
      sites: {},  // id -> site record (see server.js registerSite for the shape)
      alerts: {}, // `${siteId}:${rule}` -> { siteId, rule, lastSentAtMs, activeSinceMs }
      events: [], // { atMs, siteId, kind, detail } — newest last, capped
    };
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = { ...Store.emptyData(), ...parsed };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.data = Store.emptyData();
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.filePath);
  }

  acquireLock() {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        return fs.openSync(this.lockPath, 'wx');
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          const st = fs.statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(this.lockPath); continue; }
        } catch (_) { continue; }
        if (Date.now() > deadline) throw new Error(`store lock timeout: ${this.lockPath}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
  }

  transact(mutate) {
    const fd = this.acquireLock();
    try {
      this.load();
      const result = mutate(this.data);
      this.save();
      return result;
    } finally {
      try { fs.closeSync(fd); } catch (_) {}
      try { fs.unlinkSync(this.lockPath); } catch (_) {}
    }
  }

  /* -------- sites -------- */

  upsertSite(site) {
    this.transact((data) => {
      const prev = data.sites[site.id] || {};
      data.sites[site.id] = { ...prev, ...site };
    });
    return this.getSite(site.id);
  }

  getSite(id) {
    this.load();
    return this.data.sites[id] || null;
  }

  listSites() {
    this.load();
    return Object.values(this.data.sites);
  }

  updateSite(id, patch) {
    return this.transact((data) => {
      if (!data.sites[id]) return null;
      data.sites[id] = { ...data.sites[id], ...patch };
      return data.sites[id];
    });
  }

  /* -------- alert state -------- */

  getAlertState(key) {
    this.load();
    return this.data.alerts[key] || null;
  }

  setAlertState(key, state) {
    this.transact((data) => { data.alerts[key] = state; });
  }

  clearAlertState(key) {
    this.transact((data) => { delete data.alerts[key]; });
  }

  /* -------- event log -------- */

  appendEvent(event) {
    this.transact((data) => {
      data.events.push(event);
      if (data.events.length > MAX_EVENTS) data.events = data.events.slice(-MAX_EVENTS);
    });
  }

  recentEvents(limit = 50) {
    this.load();
    return this.data.events.slice(-limit).reverse();
  }
}

module.exports = { Store, MAX_EVENTS };
