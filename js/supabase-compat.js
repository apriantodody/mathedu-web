/**
 * supabase-compat.js  — MathEdu LMS
 * ============================================================
 * Shim yang meniru Firebase Realtime Database (compat API)
 * di atas Supabase Postgres + Realtime.
 *
 * API yang diimplementasikan (sesuai pemakaian di kode LMS):
 *   database.ref(path)
 *     .on('value', cb)          — langganan realtime
 *     .off()                    — berhenti langganan
 *     .once('value')            — baca sekali → Promise<snap>
 *     .set(value)               — tulis nilai → Promise
 *     .update(patch)            — patch nilai → Promise
 *     .remove()                 — hapus nilai → Promise
 *     .push()                   — tambah child dengan key baru → { key, set }
 *     .transaction(fn)          — atomic read-modify-write → Promise
 *
 *   Snapshot:
 *     .val()   → nilai JavaScript
 *     .key     → segmen terakhir path
 *
 * Strategi penyimpanan:
 *   Satu baris per root-node di tabel `lms_nodes (node, value jsonb, version)`.
 *   Path 'root/sub/key' → root-node = 'root', JSON-path = sub → key.
 *   Seluruh subtree disimpan di JSONB; read / write selalu membaca root
 *   lalu mengekstrak / menyuntikkan subtree yang relevan.
 * ============================================================
 */

(function (global) {
  'use strict';

  // ——————————————————————————
  // Konfigurasi — diisi dari inti.js
  // ——————————————————————————
  const SUPABASE_URL = global.__SUPABASE_URL || '';
  const SUPABASE_KEY = global.__SUPABASE_KEY || '';

  // ——————————————————————————
  // Supabase JS SDK (pakai versi ESM dari CDN jika belum ada)
  // ——————————————————————————
  let _supabase;
  function getClient() {
    if (_supabase) return _supabase;
    if (global.supabase && global.supabase.createClient) {
      _supabase = global.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
        realtime: { params: { eventsPerSecond: 5 } }
      });
    } else {
      throw new Error('[supabase-compat] Supabase JS SDK belum termuat.');
    }
    return _supabase;
  }

  // ——————————————————————————
  // Utilitas path
  // ——————————————————————————
  function parsePath(path) {
    const parts = String(path || '').split('/').filter(Boolean);
    return { rootNode: parts[0] || '', subParts: parts.slice(1) };
  }

  // Ekstrak nilai dari JSON-object mengikuti array path.
  function getIn(obj, parts) {
    let cur = obj;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[p] !== undefined ? cur[p] : null;
    }
    return cur !== undefined ? cur : null;
  }

  // Clonekan obj lalu set value di path parts; return root clone.
  function setIn(root, parts, value) {
    root = JSON.parse(JSON.stringify(root == null ? {} : root));
    if (parts.length === 0) return value;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') {
        cur[parts[i]] = {};
      }
      cur = cur[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (value === null) {
      delete cur[last];
    } else {
      cur[last] = value;
    }
    return root;
  }

  // Merge patch (shallow atau deep via path) ke root.
  function mergeIn(root, parts, patch) {
    const existing = getIn(root, parts) || {};
    const merged = Object.assign({}, existing, patch);
    return setIn(root, parts, merged);
  }

  // ——————————————————————————
  // Baca root-node dari Supabase
  // ——————————————————————————
  async function fetchNode(rootNode) {
    if (!rootNode) return null;
    const db = getClient();
    const { data, error } = await db
      .from('lms_nodes')
      .select('value, version')
      .eq('node', rootNode)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  // Tulis root-node ke Supabase (upsert dgn cek versi untuk OCC)
  async function upsertNode(rootNode, newValue, expectedVersion) {
    const db = getClient();
    if (expectedVersion != null) {
      // Optimistic concurrency: update hanya jika version cocok
      const { data, error } = await db
        .from('lms_nodes')
        .update({ value: newValue, version: expectedVersion + 1, updated_at: new Date().toISOString() })
        .eq('node', rootNode)
        .eq('version', expectedVersion)
        .select('node');
      if (error) throw error;
      if (data && data.length) return true;
      // Baris mungkin belum ada sama sekali → cek lalu insert
      const row = await fetchNode(rootNode);
      if (!row) {
        const { error: e2 } = await db.from('lms_nodes').upsert(
          { node: rootNode, value: newValue, version: 1, updated_at: new Date().toISOString() },
          { onConflict: 'node', ignoreDuplicates: false }
        );
        if (e2) throw e2;
        return true;
      }
      // Version tidak cocok → caller harus retry
      return false;
    } else {
      const { error } = await db.from('lms_nodes').upsert(
        { node: rootNode, value: newValue, version: 0, updated_at: new Date().toISOString() },
        { onConflict: 'node', ignoreDuplicates: false }
      );
      if (error) throw error;
      return true;
    }
  }

  // Update multi-path level root: database.ref().update({ 'root/a/b': v, ... })
  // Dipakai antara lain oleh jurnal.js — setiap key adalah path penuh.
  async function multiRootUpdate(patch) {
    const groups = {};
    Object.keys(patch || {}).forEach(k => {
      const parsed = parsePath(k);
      if (!parsed.rootNode || parsed.rootNode === '.info') return;
      if (!groups[parsed.rootNode]) groups[parsed.rootNode] = [];
      groups[parsed.rootNode].push({ subParts: parsed.subParts, value: patch[k] });
    });
    const names = Object.keys(groups);
    if (!names.length) return;
    const db = getClient();
    const { data: rows, error } = await db.from('lms_nodes')
      .select('node, value, version').in('node', names);
    if (error) throw error;
    const byNode = {};
    (rows || []).forEach(r => { byNode[r.node] = r; });
    for (const rn of names) {
      const row = byNode[rn];
      let root = row ? row.value : null;
      const version = row ? row.version : 0;
      for (const ent of groups[rn]) root = setIn(root, ent.subParts, ent.value);
      const ok = await upsertNode(rn, root, row ? version : null);
      if (ok) _nodeCache[rn] = { value: root, version: version + 1 };
    }
  }

  // ——————————————————————————
  // Cache lokal & listeners
  // ——————————————————————————
  const _nodeCache = {};    // rootNode → { value, version }
  const _listeners = {};   // rootNode → [{ path, cb }]
  const _channels = {};    // rootNode → RealtimeChannel

  function notifyListeners(rootNode, rootValue) {
    const ls = _listeners[rootNode] || [];
    ls.forEach(({ subParts, cb }) => {
      const val = getIn(rootValue, subParts);
      cb(makeSnapshot(subParts[subParts.length - 1] || rootNode, val));
    });
  }

  function makeSnapshot(key, val) {
    return {
      val: () => val,
      key: key
    };
  }

  function ensureRealtimeChannel(rootNode) {
    if (_channels[rootNode]) return;
    const db = getClient();
    const ch = db.channel('lms_node_' + rootNode)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'lms_nodes', filter: 'node=eq.' + rootNode },
        (payload) => {
          const newRow = payload.new || {};
          _nodeCache[rootNode] = { value: newRow.value, version: newRow.version };
          notifyListeners(rootNode, newRow.value);
        }
      )
      .subscribe();
    _channels[rootNode] = ch;
  }

  // ——————————————————————————
  // Ref
  // ——————————————————————————
  function makeRef(path) {
    const { rootNode, subParts } = parsePath(path);
    const keyName = subParts.length > 0 ? subParts[subParts.length - 1] : rootNode;

    // .info/serverTimeOffset — Firebase menyediakan offset jam server.
    // Supabase tidak punya padanan langsung; offset 0 cukup karena jam
    // klien dan server sama-sama memakai UTC epoch millisecond.
    if (rootNode === '.info') {
      const staticRef = {
        key: keyName,
        path: path,
        on(_event, cb) { setTimeout(() => cb(makeSnapshot(keyName, 0)), 0); return () => {}; },
        off() {},
        async once() { return makeSnapshot(keyName, 0); },
        async set() {}, async update() {}, async remove() {},
        push() { throw new Error('[supabase-compat] .info tidak dapat ditulis.'); },
        async transaction() { return { committed: false }; }
      };
      return staticRef;
    }

    const ref = {
      key: keyName,
      path: path,

      on(event, cb, errCb) {
        if (event !== 'value') return;
        if (!rootNode) { setTimeout(() => cb(makeSnapshot(keyName, null)), 0); return; }
        if (!_listeners[rootNode]) _listeners[rootNode] = [];
        _listeners[rootNode].push({ subParts, cb });
        ensureRealtimeChannel(rootNode);

        // Kirimkan nilai cache / ambil dari DB
        if (_nodeCache[rootNode] !== undefined) {
          const val = getIn(_nodeCache[rootNode].value, subParts);
          setTimeout(() => cb(makeSnapshot(keyName, val)), 0);
        } else {
          fetchNode(rootNode).then(row => {
            const rv = row ? row.value : null;
            _nodeCache[rootNode] = { value: rv, version: row ? row.version : 0 };
            const val = getIn(rv, subParts);
            cb(makeSnapshot(keyName, val));
          }).catch(e => { if (errCb) errCb(e); });
        }
        return () => this.off(event, cb);
      },

      off(event, cb) {
        if (!rootNode || !_listeners[rootNode]) return;
        if (!cb) {
          _listeners[rootNode] = _listeners[rootNode].filter(l => l.subParts.join('/') !== subParts.join('/'));
        } else {
          _listeners[rootNode] = _listeners[rootNode].filter(l => l.cb !== cb);
        }
      },

      async once(event) {
        if (!rootNode) return makeSnapshot(keyName, null);
        const row = await fetchNode(rootNode);
        const rv = row ? row.value : null;
        _nodeCache[rootNode] = { value: rv, version: row ? row.version : 0 };
        const val = getIn(rv, subParts);
        return makeSnapshot(keyName, val);
      },

      async set(value) {
        if (!rootNode) throw new Error('[supabase-compat] set() pada root database tidak didukung.');
        const row = await fetchNode(rootNode);
        const rv = row ? row.value : null;
        const version = row ? row.version : null;
        const newRoot = subParts.length === 0 ? value : setIn(rv, subParts, value);
        const ok = await upsertNode(rootNode, newRoot, version);
        if (ok) _nodeCache[rootNode] = { value: newRoot, version: (version == null ? 1 : version + 1) };
        else await this.set(value); // versi berubah → satu retry
      },

      async update(patch) {
        // database.ref().update({ 'root/a': v, 'root2/b': w }) — multi-path level root
        if (!rootNode) return multiRootUpdate(patch);
        const row = await fetchNode(rootNode);
        const rv = row ? row.value : null;
        const version = row ? row.version : null;
        let newRoot;
        if (subParts.length === 0) {
          newRoot = Object.assign({}, rv, patch);
        } else {
          newRoot = mergeIn(rv, subParts, patch);
        }
        const ok = await upsertNode(rootNode, newRoot, version);
        if (ok) _nodeCache[rootNode] = { value: newRoot, version: (version == null ? 1 : version + 1) };
        else await this.update(patch); // versi berubah → satu retry
      },

      async remove() {
        await this.set(null);
      },

      push() {
        const newKey = '-' + Math.random().toString(36).slice(2, 11) + Date.now().toString(36).toUpperCase();
        const childPath = path + '/' + newKey;
        const childRef = makeRef(childPath);
        return { key: newKey, set: (v) => childRef.set(v), ...childRef };
      },

      async transaction(fn) {
        let attempt = 0;
        while (attempt < 5) {
          const row = await fetchNode(rootNode);
          const rv = row ? row.value : null;
          const version = row ? row.version : 0;
          const current = getIn(rv, subParts);
          const next = fn(current);
          if (next === undefined) return { committed: false };
          const newRoot = setIn(rv, subParts, next);
          const ok = await upsertNode(rootNode, newRoot, version);
          if (ok) {
            _nodeCache[rootNode] = { value: newRoot, version: version + 1 };
            return { committed: true, snapshot: makeSnapshot(keyName, next) };
          }
          attempt++;
          await new Promise(r => setTimeout(r, 80 * attempt));
        }
        throw new Error('[supabase-compat] Transaksi gagal setelah 5 percobaan.');
      }
    };
    return ref;
  }

  // ——————————————————————————
  // Objek database (menggantikan firebase.database())
  // ——————————————————————————
  const database = {
    ref: (path) => makeRef(path || ''),
  };

  // ——————————————————————————
  // Objek firebase global (compat)
  // ——————————————————————————
  global.firebase = {
    initializeApp(_config) { /* konfigurasi sudah ada di __SUPABASE_URL/__SUPABASE_KEY */ },
    database() { return database; }
  };
  global._lmsDatabase = database;

})(window);
