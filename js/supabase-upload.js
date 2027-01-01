/**
 * supabase-upload.js  — MathEdu LMS
 * ============================================================
 * Intercepts fetch() calls that were originally routed to
 * the Google Apps Script upload bridge, and redirects them
 * to Supabase Storage — transparently, with the same
 * response shape { status, fileId, fileUrl, previewUrl, downloadUrl }.
 *
 * Calls to appsScriptUrl that are NOT file uploads
 * (e.g. NISN lookup, ujian actions) pass through unmodified.
 * ============================================================
 */
(function (global) {
  'use strict';

  const SUPABASE_URL = global.__SUPABASE_URL || '';
  const SUPABASE_KEY = global.__SUPABASE_KEY || '';

  function getStorageClient() {
    if (global.supabase && global.supabase.createClient) {
      return global.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    }
    throw new Error('[supabase-upload] Supabase JS SDK belum termuat.');
  }

  // Pilih bucket berdasarkan uploadType dari payload
  function chooseBucket(uploadType) {
    if (!uploadType) return 'tugas-siswa';
    const t = String(uploadType).toLowerCase();
    if (t.includes('soal') || t.includes('video')) return 'gambar-soal';
    if (t.includes('pengumuman') || t.includes('lampiran') || t.includes('admin')) return 'lampiran';
    return 'tugas-siswa';   // rangkuman & tugas siswa
  }

  // Base64 (dataURI atau murni) → Uint8Array
  function base64ToBytes(b64) {
    const pure = b64.includes(',') ? b64.split(',')[1] : b64;
    const bStr = atob(pure);
    const bytes = new Uint8Array(bStr.length);
    for (let i = 0; i < bStr.length; i++) bytes[i] = bStr.charCodeAt(i);
    return bytes;
  }

  // Sanitasi nama file agar aman sebagai storage path
  function safeName(name) {
    return String(name || 'file').replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 150);
  }

  // ——————————————————————————
  // Upload satu file ke Supabase Storage
  // ——————————————————————————
  async function uploadToStorage(payload) {
    const { fileName, mimeType, base64Data, courseTitle, uploadType, studentNisn, studentName } = payload;

    const bucket  = chooseBucket(uploadType);
    const folder  = safeName(courseTitle || 'Umum') + '/' + safeName(uploadType || 'lainnya');
    const prefix  = studentNisn ? safeName(studentNisn) + '_' + safeName(studentName || '') + '_' : '';
    const storagePath = folder + '/' + prefix + safeName(fileName);

    const bytes  = base64ToBytes(base64Data);
    const client = getStorageClient();

    const { data, error } = await client.storage
      .from(bucket)
      .upload(storagePath, bytes, {
        contentType: mimeType || 'application/octet-stream',
        upsert: true
      });

    if (error) throw new Error(error.message);

    // Public URL (bucket sudah public)
    const publicUrl = SUPABASE_URL + '/storage/v1/object/public/' + bucket + '/' + storagePath;

    return {
      status: 'success',
      fileId: bucket + '/' + storagePath,   // "bucket/folder/file" — dipakai untuk delete & preview
      fileName: safeName(fileName),
      fileUrl: publicUrl,
      previewUrl: publicUrl,
      downloadUrl: publicUrl + '?download=1',
      _bucket: bucket
    };
  }

  // ——————————————————————————
  // Hapus file dari Supabase Storage
  // ——————————————————————————
  async function deleteFromStorage(fileIds) {
    const client = getStorageClient();
    const byBucket = {};

    for (const id of (fileIds || [])) {
      if (!id) continue;
      // Format: "bucket-name/folder/file" atau path tanpa bucket prefix
      // Coba deteksi bucket dari path prefix
      const knownBuckets = ['tugas-siswa', 'lampiran', 'gambar-soal'];
      let bucket = 'tugas-siswa', path = id;
      for (const b of knownBuckets) {
        if (id.startsWith(b + '/')) { bucket = b; path = id.slice(b.length + 1); break; }
      }
      if (!byBucket[bucket]) byBucket[bucket] = [];
      byBucket[bucket].push(path);
    }

    const results = [];
    for (const [bucket, paths] of Object.entries(byBucket)) {
      const { data, error } = await client.storage.from(bucket).remove(paths);
      paths.forEach(p => results.push({
        fileId: bucket + '/' + p,
        status: error ? 'error' : 'deleted'
      }));
    }
    return { status: 'success', results };
  }

  // ——————————————————————————
  // Monkey-patch fetch
  // Intersep HANYA call ke appsScriptUrl yang membawa payload upload / deleteFiles.
  // Semua panggilan lain (NISN lookup, ujian) lolos ke fetch asli.
  // ——————————————————————————
  const _origFetch = global.fetch.bind(global);

  global.fetch = async function (input, init) {
    const url = String(typeof input === 'string' ? input : (input.url || input));
    const isAppsScript = url.includes('script.google.com/macros/s/');
    if (!isAppsScript || !init || init.method !== 'POST') {
      return _origFetch(input, init);
    }

    let payload;
    try { payload = JSON.parse(init.body || '{}'); } catch { return _origFetch(input, init); }

    // —— Upload file ——
    if (payload.base64Data && payload.fileName) {
      try {
        const result = await uploadToStorage(payload);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (err) {
        return new Response(JSON.stringify({ status: 'error', message: err.message }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // —— Hapus file ——
    if (payload.action === 'deleteFiles') {
      try {
        const result = await deleteFromStorage(payload.fileIds || []);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (err) {
        return new Response(JSON.stringify({ status: 'error', message: err.message }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // Semua aksi lain (NISN lookup, dll.) → terusan ke Apps Script asli
    return _origFetch(input, init);
  };

  // Expose global helpers (opsional, untuk debug)
  global._supabaseUpload = uploadToStorage;
  global._supabaseDeleteFiles = deleteFromStorage;

})(window);
