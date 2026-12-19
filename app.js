/* PhotoBridge – direct any‑device ⇄ any‑device photo transfer over WebRTC (PeerJS).
 * Each device gets a 6-digit code. One device connects to the other's code
 * (by QR scan or typing). After that, either side can send files.
 * Files travel device-to-device; the PeerJS server is only used to introduce them.
 */
(() => {
  'use strict';

  const PREFIX = 'photobridge-v1-';
  const CHUNK = 16 * 1024;          // fallback DataChannel message size (always safe)
  const BIG_CHUNK = 64 * 1024;      // used when both browsers allow it: 4x fewer messages
  const READ_SLICE = 4 * 1024 * 1024; // read files from disk 4 MB at a time (next one read ahead)
  const HIGH_WATER = 4 * 1024 * 1024; // keep up to 4 MB queued in the channel so Wi‑Fi never idles
  const LOW_WATER = 1024 * 1024;      // refill when the queue drops below 1 MB
  const MAX_INFLIGHT = 6;             // files sent but not yet confirmed (no waiting between photos)
  const MAX_INFLIGHT_BYTES = 96 * 1024 * 1024;
  const SHARE_BATCH = 40;           // how many files to hand the iOS share sheet at once
  // Received files live in memory until saved. Safari on iPhone crashes if a tab holds too
  // much, so the receiver pauses the sender once this many bytes are waiting to be saved.
  const MOBILE_BUDGET = 400 * 1024 * 1024;
  const DESKTOP_BUDGET = 1536 * 1024 * 1024;

  const PEER_OPTS = {
    debug: 1,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },
      ],
    },
  };

  // Optional self-hosted signalling server: ?peerhost=example.com&peerport=443&peerpath=/
  const qs = new URLSearchParams(location.search);
  if (qs.get('peerhost')) {
    PEER_OPTS.host = qs.get('peerhost');
    PEER_OPTS.port = Number(qs.get('peerport') || 443);
    PEER_OPTS.path = qs.get('peerpath') || '/';
    PEER_OPTS.secure = qs.get('peersecure') ? qs.get('peersecure') === '1' : PEER_OPTS.port === 443;
  }

  const ua = navigator.userAgent;
  const isMobile = /iPhone|iPad|iPod|Android/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIOS = /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const $ = (id) => document.getElementById(id);
  const el = {
    pair: $('pair'), connected: $('connected'), qr: $('qr'), mycode: $('mycode'),
    pairstatus: $('pairstatus'), joinform: $('joinform'), joincode: $('joincode'),
    conntext: $('conntext'), disconnect: $('disconnect'), filepick: $('filepick'),
    sendprogress: $('sendprogress'), recvprogress: $('recvprogress'), gallery: $('gallery'),
    rcount: $('rcount'), paused: $('paused'), saveall: $('saveall'), saveallWrap: $('saveall-wrap'), dropzone: $('dropzone'),
  };

  let peer = null;
  let myCode = null;
  let conn = null;
  let lastJoinCode = null;      // set when *we* initiated the connection (for auto-reconnect)
  let sending = false;
  const sendQueue = [];
  const received = [];          // { file: File, url, saved }
  let wakeLock = null;
  let heldBytes = 0;            // bytes received but not yet saved (still in memory)
  let pausedSender = false;     // we asked the sender to wait until we save
  let resumeWaiter = null;      // sender side: resolves when receiver says resume
  let remotePaused = false;     // sender side: receiver asked us to wait until it saves

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randCode = () => String(Math.floor(100000 + Math.random() * 900000));
  const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' :
    n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';

  const EXT_TYPES = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
    mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', avi: 'video/x-msvideo',
  };
  function guessType(name, type) {
    if (type) return type;
    const ext = (name.split('.').pop() || '').toLowerCase();
    return EXT_TYPES[ext] || 'application/octet-stream';
  }

  function setStatus(text, isErr) {
    el.pairstatus.textContent = text;
    el.pairstatus.classList.toggle('err', !!isErr);
    const s2 = document.getElementById('pairstatus2');
    if (s2) { s2.textContent = /^Waiting/.test(text) ? '' : text; s2.classList.toggle('err', !!isErr); }
  }

  function progressBlock(container, label) {
    const wrap = document.createElement('div');
    wrap.innerHTML = '<div class="ptext"></div><div class="bar"><div></div></div>';
    container.prepend(wrap);
    const text = wrap.querySelector('.ptext');
    const bar = wrap.querySelector('.bar > div');
    text.textContent = label;
    let last = 0;
    return {
      update(frac, t, force) {
        // redraw at most ~8 times a second: drawing on every chunk slows the transfer down
        const now = Date.now();
        if (!force && frac < 1 && now - last < 120) return;
        last = now;
        bar.style.width = (Math.min(1, frac) * 100).toFixed(1) + '%';
        if (t) text.textContent = typeof t === 'function' ? t() : t;
      },
      done(t, color) { bar.style.width = '100%'; if (color) bar.style.background = color; if (t) text.textContent = t; },
      remove() { wrap.remove(); },
    };
  }

  // ---------- QR ----------
  function shareUrl(code) {
    // The QR only opens the website. For security the iPhone must still type the code.
    // A random "s" makes Safari open a fresh page (not an old, already-connected tab)
    const q = new URLSearchParams(location.search);
    q.set('s', Math.random().toString(36).slice(2, 8));
    return location.origin + location.pathname + '?' + q.toString();
  }
  function renderQR(code) {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(shareUrl(code));
      qr.make();
      el.qr.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
    } catch (e) {
      el.qr.textContent = 'QR error';
    }
  }

  // ---------- peer setup ----------
  // A new secret code every time the page opens (security). The QR stays the same.
  function startPeer() {
    myCode = randCode();
    el.mycode.textContent = myCode;
    renderQR(myCode);
    setStatus('Connecting to pairing server…');

    peer = new Peer(PREFIX + myCode, PEER_OPTS);

    peer.on('open', () => {
      setStatus(conn && conn.open ? 'Connected' : 'Waiting for the other device… · अर्को डिभाइस पर्खँदै');
    });

    peer.on('connection', (c) => {
      // the other device connected to us
      lastJoinCode = null;
      attachConnection(c);
    });

    peer.on('disconnected', () => {
      // lost signalling server (e.g. phone screen locked). Existing data connection may still be alive.
      setTimeout(() => { if (peer && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 1000);
    });

    peer.on('error', (err) => {
      console.warn('peer error', err.type, err);
      if (err.type === 'unavailable-id') {
        peer.destroy();
        startPeer();
      } else if (err.type === 'peer-unavailable') {
        setStatus('No device found with that code. Check the code and that the other page is open. · कोड मिलेन', true);
      } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error' || err.type === 'socket-closed') {
        setStatus('Network problem – retrying… (check internet)', true);
        setTimeout(() => { if (peer && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
      } else {
        setStatus('Error: ' + err.type, true);
      }
    });
  }

  function joinCode(code) {
    if (!peer || peer.disconnected) { setStatus('Not ready yet, try again in a second', true); return; }
    if (code === myCode) { setStatus('That is this device\'s own code. Enter the code shown on the OTHER device.', true); return; }
    lastJoinCode = code;
    setStatus('Connecting to ' + code + '… · जोडिँदै');
    const c = peer.connect(PREFIX + code, { reliable: true, serialization: 'raw' });
    attachConnection(c);
    // If ICE never completes, tell the user.
    setTimeout(() => {
      if (c && !c.open && conn === c) {
        setStatus('Could not connect. Make sure both devices are on the SAME Wi‑Fi, then try again.', true);
      }
    }, 20000);
  }

  function attachConnection(c) {
    if (conn && conn !== c) { try { conn.close(); } catch (_) {} }
    conn = c;
    c.on('open', () => {
      if (conn !== c) return;
      onConnected();
    });
    c.on('data', (d) => { if (conn === c) onData(d); });
    c.on('close', () => { if (conn === c) onDisconnected(); });
    c.on('error', (e) => { console.warn('conn error', e); if (conn === c) onDisconnected(); });
  }

  function onConnected() {
    setStatus('Connected');
    el.pair.classList.add('hidden');
    el.connected.classList.remove('hidden');
    el.conntext.textContent = 'Connected · जोडियो ✓';
    // Make sure the data channel signals when it drains
    if (conn.dataChannel) conn.dataChannel.bufferedAmountLowThreshold = LOW_WATER;
    remotePaused = false;
    requestWakeLock();
    pumpQueue();
  }

  function onDisconnected() {
    conn = null;
    sending = false;
    el.connected.classList.add('hidden');
    el.pair.classList.remove('hidden');
    if (received.length) {
      // keep showing what we already got
      el.connected.classList.remove('hidden');
      el.conntext.textContent = 'Disconnected · छुट्यो – reconnect below';
    }
    setStatus('Disconnected. Type the code again to reconnect.', true);
    lastJoinCode = null; // never reconnect by itself: the code must be typed again
  }

  el.joinform.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = el.joincode.value.replace(/\D/g, '');
    if (code.length !== 6) { setStatus('Enter the 6-digit code', true); return; }
    joinCode(code);
  });

  el.disconnect.addEventListener('click', () => {
    lastJoinCode = null;
    if (conn) conn.close();
    onDisconnected();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
    requestWakeLock();
  });

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) { /* not supported – fine */ }
  }

  // ---------- sending ----------
  function enqueue(files, label) {
    const list = Array.from(files).filter((f) => f && f.size >= 0 && f.name);
    if (!list.length) return;
    sendQueue.push(...list);
    // one status row per folder: ⏳ waiting → 📤 sending x/y → ✅ sent
    const g = { label: label || 'Photos', total: list.length, sent: 0, skipped: 0, bytes: list.reduce((a, b) => a + b.size, 0), row: document.createElement('div') };
    g.row.className = 'grow';
    document.getElementById('groups').appendChild(g.row);
    for (const f of list) fileGroup.set(f, g);
    renderGroup(g);
    pumpQueue();
  }
  const fileGroup = new WeakMap();
  function renderGroup(g, active) {
    const done = g.sent + g.skipped >= g.total;
    const icon = done ? '✅' : active ? '📤' : '⏳';
    const state = done ? (g.skipped ? `sent (${g.skipped} skipped) · पठाइयो` : 'sent · पठाइयो')
      : g.sent ? `sending… ${g.sent}/${g.total} · पठाउँदै` : (active ? 'sending… · पठाउँदै' : 'waiting · पर्खँदै');
    g.row.classList.toggle('done', done);
    g.row.classList.toggle('active', !!active && !done);
    g.row.innerHTML = '';
    const box = document.createElement('span'); box.className = 'gbox'; box.textContent = icon;
    const name = document.createElement('span'); name.className = 'gname'; name.textContent = `${g.label.replace(/^📁 /, '📁 ')}`;
    const info = document.createElement('span'); info.className = 'ginfo'; info.textContent = `${g.total} photos · ${fmtBytes(g.bytes)} — ${state}`;
    g.row.append(box, name, info);
  }
  function note(text, isErr) {
    const d = document.createElement('div');
    d.className = 'ptext' + (isErr ? ' err' : '');
    d.style.margin = '6px 0';
    d.textContent = text;
    el.sendprogress.prepend(d);
  }
  const isMedia = (f) => /^(image|video)\//.test(guessType(f.name, f.type));
  function addFolderFiles(all, fallbackName) {
    const arr = Array.from(all);
    const media = arr.filter(isMedia);
    const top = new Set(arr.map((f) => (f.webkitRelativePath || '').split('/')[0]).filter(Boolean));
    const name = top.size ? [...top].join(', ') : fallbackName;
    if (!media.length) {
      note(`⚠️ No photos or videos found in “${name}” (${arr.length} other file(s)). · फोल्डरमा फोटो भेटिएन`, true);
      return;
    }
    enqueue(media, '📁 ' + name);
  }

  el.filepick.addEventListener('change', () => {
    enqueue(el.filepick.files, '🖼️ Photos');
    el.filepick.value = '';
  });
  const folderpick = document.getElementById('folderpick');
  folderpick.addEventListener('change', () => {
    const files = Array.from(folderpick.files); // copy before clearing the input
    folderpick.value = '';
    if (!files.length) { note('⚠️ The folder was empty, or “Upload” was not clicked in the browser’s question. Try again and click Upload (nothing is uploaded to the internet).', true); return; }
    showFolderPicker(files);
  });

  // ---- choose many folders: list the sub-folders of the picked folder with checkboxes ----
  let fgroups = null;
  function showFolderPicker(files) {
    const media = files.filter(isMedia);
    const root = (files[0].webkitRelativePath || '').split('/')[0] || 'Folder';
    if (!media.length) { note(`⚠️ No photos or videos found in “${root}”. · फोल्डरमा फोटो भेटिएन`, true); return; }
    const groups = new Map();
    for (const f of media) {
      const parts = (f.webkitRelativePath || f.name).split('/');
      const key = parts.length > 2 ? parts[1] : '';  // '' = photos directly in the chosen folder
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    if (groups.size === 1) { enqueue(media, '📁 ' + root); return; } // nothing to choose
    fgroups = { root, groups, checked: new Set(groups.keys()) };
    renderFolderPicker();
    document.getElementById('fpanel').classList.remove('hidden');
  }
  function renderFolderPicker() {
    const { root, groups, checked } = fgroups;
    const keys = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    document.getElementById('froot').textContent = `All folders in “${root}” (${keys.length}) · सबै`;
    document.getElementById('fall').checked = checked.size === keys.length;
    const box = document.getElementById('flist'); box.innerHTML = '';
    for (const k of keys) {
      const list = groups.get(k);
      const row = document.createElement('div'); row.className = 'frow';
      const label = document.createElement('label');
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = checked.has(k);
      cb.onchange = () => { if (cb.checked) checked.add(k); else checked.delete(k); renderFolderPicker(); };
      label.append(cb, document.createTextNode(k === '' ? `🖼️ Photos directly in “${root}”` : '📁 ' + k));
      const n = document.createElement('span'); n.className = 'n';
      n.textContent = `${list.length} · ${fmtBytes(list.reduce((a, b) => a + b.size, 0))}`;
      row.append(label, n); box.appendChild(row);
    }
    const sel = keys.filter((k) => checked.has(k));
    const cnt = sel.reduce((a, k) => a + groups.get(k).length, 0);
    const btn = document.getElementById('fsend');
    btn.disabled = !cnt;
    btn.textContent = `📤 Send ${sel.length} folder(s) – ${cnt} photos · पठाउनुहोस्`;
  }
  document.getElementById('fall').addEventListener('change', (e) => {
    if (!fgroups) return;
    if (e.target.checked) fgroups.checked = new Set(fgroups.groups.keys()); else fgroups.checked.clear();
    renderFolderPicker();
  });
  document.getElementById('fsend').addEventListener('click', () => {
    if (!fgroups) return;
    for (const k of [...fgroups.groups.keys()].sort()) {
      if (fgroups.checked.has(k)) enqueue(fgroups.groups.get(k), '📁 ' + (k || fgroups.root));
    }
    fgroups = null;
    document.getElementById('fpanel').classList.add('hidden');
  });
  document.getElementById('fcancel').addEventListener('click', () => { fgroups = null; document.getElementById('fpanel').classList.add('hidden'); });

  // Drag & drop (laptop)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; if (conn && conn.open) el.dropzone.classList.remove('hidden'); });
  window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; el.dropzone.classList.add('hidden'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); dragDepth = 0; el.dropzone.classList.add('hidden');
    if (!conn || !conn.open) { alert('Connect a device first · पहिले डिभाइस जोड्नुहोस्'); return; }
    const files = await filesFromDrop(e.dataTransfer);
    const media = files.filter(isMedia);
    if (!media.length) { note(`⚠️ No photos or videos in what you dropped (${files.length} file(s)).`, true); return; }
    enqueue(media, '📁 Dropped');
  });

  async function filesFromDrop(dt) {
    const out = [];
    const items = dt.items ? Array.from(dt.items) : [];
    const entries = items.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!entries.length) return Array.from(dt.files || []);
    async function walk(entry) {
      if (entry.isFile) {
        out.push(await new Promise((res, rej) => entry.file(res, rej)));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          for (const b of batch) await walk(b);
        } while (batch.length);
      }
    }
    for (const en of entries) await walk(en);
    return out;
  }

  function waitForDrain() {
    const dc = conn && conn.dataChannel;
    if (!((conn.bufferSize || 0) > 0 || (dc && dc.bufferedAmount > HIGH_WATER))) return null;
    return drainSlow(dc);
  }
  async function drainSlow(dc) {
    while (conn && conn.open && ((conn.bufferSize || 0) > 0 || (dc && dc.bufferedAmount > HIGH_WATER))) {
      await new Promise((r) => {
        let done = false;
        const fin = () => { if (!done) { done = true; r(); } };
        if (dc) dc.addEventListener('bufferedamountlow', fin, { once: true });
        setTimeout(fin, 50);
      });
    }
  }

  const pendingAcks = new Map(); // id -> resolve

  function chunkSize() {
    const pc = conn && conn.peerConnection;
    const max = pc && pc.sctp && pc.sctp.maxMessageSize;
    return max && max >= BIG_CHUNK ? BIG_CHUNK : CHUNK;
  }

  async function pumpQueue() {
    if (sending || !conn || !conn.open || !sendQueue.length) return;
    sending = true;
    let total = sendQueue.length;
    let n = 0, done = 0;
    const p = progressBlock(el.sendprogress, '');
    const unacked = [];            // sent, waiting for the iPhone's confirmation
    const inflight = new Set();
    let inflightBytes = 0, failed = null;
    const t0 = Date.now();
    let bytesOut = 0;
    const speed = () => {
      const sec = (Date.now() - t0) / 1000;
      return sec > 0.5 ? ` · ${fmtBytes(bytesOut / sec)}/s` : '';
    };
    try {
      while (sendQueue.length && conn && conn.open) {
        if (failed) throw failed;
        if (remotePaused) {
          await Promise.all(inflight);
          if (failed) throw failed;
          if (!remotePaused) continue;
          p.update(done / total, `⏸ ${done}/${total} sent. Waiting: tap the green Save button on the other device to continue · अर्को डिभाइसमा Save थिच्नुहोस्`, true);
          await waitForResume();
          continue;
        }
        if (inflight.size >= MAX_INFLIGHT || (inflight.size && inflightBytes >= MAX_INFLIGHT_BYTES)) {
          await Promise.race(inflight);
          continue;
        }
        const file = sendQueue[0];
        total = Math.max(total, n + sendQueue.length);
        n++;
        const g = fileGroup.get(file);
        if (g) renderGroup(g, true);
        let ackP;
        const base = bytesOut;
        try {
          ackP = (await sendFile(file, (frac) => {
            bytesOut = base + frac * file.size;
            p.update((n - 1 + frac) / total,
              () => `Sending ${n}/${total}: ${file.name} (${fmtBytes(file.size)})${speed()}`);
          })).ack;
        } catch (e) {
          if (e && e.unreadable) { // e.g. OneDrive "online-only" file: skip it, keep going
            sendQueue.shift();
            done++;
            if (g) { g.skipped++; renderGroup(g, true); }
            note(`⚠️ Skipped ${file.name}: Windows could not read it (if it's in OneDrive, right‑click the folder → “Always keep on this device”).`, true);
            continue;
          }
          throw e;
        }
        sendQueue.shift();
        bytesOut = base + file.size;
        unacked.push(file);
        inflightBytes += file.size;
        const pr = ackP.then((res) => {
          inflight.delete(pr);
          inflightBytes -= file.size;
          if (!res || !res.ok) { failed = failed || new Error('no confirmation from receiver'); return; }
          const i = unacked.indexOf(file); if (i >= 0) unacked.splice(i, 1);
          done++;
          if (g) { g.sent++; renderGroup(g, !!sendQueue.length); }
          if (res.hold) remotePaused = true;
        });
        inflight.add(pr);
      }
      await Promise.all(inflight);
      if (failed) throw failed;
      if (!sendQueue.length && !unacked.length) {
        const sec = Math.max(0.001, (Date.now() - t0) / 1000);
        p.done(`✅ Sent ${total} file(s) · ${total} वटा पठाइयो (${fmtBytes(bytesOut)} in ${sec.toFixed(1)} s · ${fmtBytes(bytesOut / sec)}/s)`, '#22c55e');
      } else p.done(`⚠️ Stopped – connection lost. ${sendQueue.length + unacked.length} file(s) will resume after reconnecting.`, '#f59e0b');
    } catch (e) {
      console.error(e);
      p.done('⚠️ Send failed: ' + (e && e.message ? e.message : e) + ' – reconnect and it will resume.', '#ef4444');
    } finally {
      // anything not confirmed goes back to the front of the queue
      if (unacked.length) sendQueue.unshift(...unacked);
      sending = false;
      if (failed && conn && conn.open && sendQueue.length) setTimeout(pumpQueue, 500);
    }
  }

  async function sendFile(file, onProgress) {
    const c = conn;
    const id = Math.random().toString(36).slice(2);
    const CH = chunkSize();
    c.send(JSON.stringify({ t: 'meta', id, name: file.name, type: guessType(file.name, file.type), size: file.size, lastModified: file.lastModified }));
    let sent = 0;
    const read = (off) => file.slice(off, Math.min(file.size, off + READ_SLICE)).arrayBuffer();
    let next = file.size ? read(0) : null;
    for (let off = 0; off < file.size; off += READ_SLICE) {
      let buf;
      try { buf = await next; }
      catch (err) {
        c.send(JSON.stringify({ t: 'abort', id }));
        const e2 = new Error('cannot read ' + file.name); e2.unreadable = true; throw e2;
      }
      // read the next piece from disk while this one goes over Wi‑Fi
      next = off + READ_SLICE < file.size ? read(off + READ_SLICE) : null;
      if (next) next.catch(() => {});
      for (let i = 0; i < buf.byteLength; i += CH) {
        if (!c.open) throw new Error('connection closed');
        await waitForDrain();
        c.send(buf.slice(i, Math.min(buf.byteLength, i + CH)));
        sent += Math.min(CH, buf.byteLength - i);
        onProgress(file.size ? sent / file.size : 1);
      }
    }
    // don't wait here: the next photo starts right away, the confirmation arrives later
    const ack = new Promise((res) => pendingAcks.set(id, res));
    c.send(JSON.stringify({ t: 'end', id }));
    onProgress(1);
    // wrapped in an object so `await sendFile()` doesn't wait for the confirmation
    return { ack: Promise.race([ack, sleep(180000).then(() => null)]).then((r) => { pendingAcks.delete(id); return r; }) };
  }

  // Sender: wait until the receiver has saved what it holds (or the connection drops)
  function waitForResume() {
    return new Promise((res) => {
      const c = conn;
      const finish = () => { clearInterval(iv); resumeWaiter = null; res(); };
      const iv = setInterval(() => { if (!c || !c.open) finish(); }, 500);
      resumeWaiter = finish;
    });
  }

  function needPause() {
    const unsavedCount = received.filter((r) => !r.saved).length;
    return heldBytes >= (isMobile ? MOBILE_BUDGET : DESKTOP_BUDGET) || (isIOS && unsavedCount >= SHARE_BATCH);
  }

  // ---------- receiving ----------
  let incoming = null; // { meta, chunks, got, prog }

  function onData(d) {
    if (typeof d === 'string') {
      let msg;
      try { msg = JSON.parse(d); } catch (_) { return; }
      if (msg.t === 'meta') {
        incoming = { meta: msg, chunks: [], got: 0,
          prog: progressBlock(el.recvprogress, `Receiving ${msg.name} (${fmtBytes(msg.size)})…`) };
        if (msg.size === 0) incoming.prog.update(1);
      } else if (msg.t === 'abort') {
        if (incoming && incoming.meta.id === msg.id) { incoming.prog.remove(); incoming = null; }
      } else if (msg.t === 'end') {
        if (!incoming || incoming.meta.id !== msg.id) return;
        const { meta, chunks, got, prog } = incoming;
        incoming = null;
        prog.remove();
        if (got !== meta.size) {
          conn && conn.send(JSON.stringify({ t: 'ack', id: msg.id, ok: false }));
          return;
        }
        const file = new File(chunks, meta.name, { type: meta.type, lastModified: meta.lastModified || Date.now() });
        addReceived(file);
        const hold = needPause();
        if (hold) { pausedSender = true; updateSaveAllLabel(); }
        conn && conn.send(JSON.stringify({ t: 'ack', id: msg.id, ok: true, hold }));
      } else if (msg.t === 'ack') {
        const r = pendingAcks.get(msg.id);
        if (r) r(msg);
      } else if (msg.t === 'resume') {
        remotePaused = false;
        if (resumeWaiter) { const w = resumeWaiter; resumeWaiter = null; w(); }
      }
      return;
    }
    // binary chunk
    if (!incoming) return;
    const ab = d instanceof ArrayBuffer ? d : (d && d.buffer ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : null);
    if (!ab) { if (d instanceof Blob) { incoming.chunks.push(d); incoming.got += d.size; } return; }
    incoming.chunks.push(ab);
    incoming.got += ab.byteLength;
    const inc = incoming;
    inc.prog.update(inc.meta.size ? inc.got / inc.meta.size : 1,
      () => `Receiving ${inc.meta.name}: ${fmtBytes(inc.got)} / ${fmtBytes(inc.meta.size)}`);
  }

  function addReceived(file) {
    const item = { file, url: URL.createObjectURL(file), saved: false, size: file.size, name: file.name };
    received.push(item);
    heldBytes += file.size;
    el.saveallWrap.classList.remove('hidden');
    updateSaveAllLabel();

    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.title = file.name;
    tile.dataset.url = item.url;
    const fallback = () => { tile.innerHTML = `<div class="fallback">📄 ${escapeHtml(file.name)}</div>`; };
    if (file.type.startsWith('video/')) {
      const v = document.createElement('video');
      v.src = item.url; v.muted = true; v.playsInline = true; v.preload = 'metadata';
      v.onerror = fallback;
      tile.appendChild(v);
    } else {
      const img = document.createElement('img');
      img.src = item.url; img.alt = file.name; img.loading = 'lazy';
      img.onerror = fallback;
      tile.appendChild(img);
    }
    tile.addEventListener('click', () => { if (!item.saved) saveItems([item]); });
    const del = document.createElement('button');
    del.className = 'del'; del.title = 'Delete'; del.textContent = '✕';
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteItems([item]); });
    tile.appendChild(del);
    item.tile = tile;
    el.gallery.prepend(tile);
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Remove photos from this page (frees memory). Photos already saved in the Photos app stay there.
  function deleteItems(items) {
    for (const it of items) {
      const i = received.indexOf(it);
      if (i < 0) continue;
      received.splice(i, 1);
      if (!it.saved) heldBytes -= it.size;
      if (it.url) URL.revokeObjectURL(it.url);
      it.file = null; it.url = null;
      if (it.tile) it.tile.remove();
    }
    el.saveallWrap.classList.toggle('hidden', !received.length);
    updateSaveAllLabel();
    if (pausedSender && !needPause() && conn && conn.open) {
      pausedSender = false;
      conn.send(JSON.stringify({ t: 'resume' }));
    }
  }
  document.getElementById('delsaved').addEventListener('click', () => deleteItems(received.filter((r) => r.saved)));
  document.getElementById('delall').addEventListener('click', () => {
    if (!received.length) return;
    if (confirm(`Delete all ${received.length} photo(s) from this page?\n(Photos you already saved stay in your Photos app.)\n\nयो page बाट सबै फोटो हटाउने?`)) deleteItems(received.slice());
  });
  document.getElementById('pcclear').addEventListener('click', () => {
    el.sendprogress.innerHTML = '';
    document.querySelectorAll('#groups .grow.done').forEach((r) => r.remove()); // keep folders still waiting
  });

  function markSaved(items) {
    for (const it of items) {
      if (it.saved) continue;
      it.saved = true;
      // free the memory: the photo is now in Photos / Downloads
      heldBytes -= it.size;
      const url = it.url;
      it.file = null; it.url = null;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      if (it.tile) {
        it.tile.classList.add('done');
        it.tile.innerHTML = `<div class="fallback">✓ ${escapeHtml(it.name)}</div>`;
      }
    }
    updateSaveAllLabel();
    if (pausedSender && !needPause() && conn && conn.open) {
      pausedSender = false;
      conn.send(JSON.stringify({ t: 'resume' }));
    }
  }

  function updateSaveAllLabel() {
    const unsaved = received.filter((r) => !r.saved).length;
    const savedCount = received.length - unsaved;
    el.rcount.textContent = received.length + (savedCount ? ` (${savedCount} saved)` : '');
    el.paused.classList.toggle('hidden', !pausedSender);
    if (!isIOS) {
      el.saveall.textContent = unsaved ? `⬇️ Download all (${unsaved}) · सबै डाउनलोड गर्नुहोस्` : '✅ All downloaded';
    } else if (unsaved > SHARE_BATCH) {
      el.saveall.textContent = `⬇️ Save next ${SHARE_BATCH} of ${unsaved} to Photos · Photos मा सेभ गर्नुहोस्`;
    } else {
      el.saveall.textContent = unsaved ? `⬇️ Save ${unsaved} to Photos · Photos मा सेभ गर्नुहोस्` : '✅ All saved · सबै सेभ भयो';
    }
    el.saveall.disabled = unsaved === 0;
    document.getElementById('delbar').classList.toggle('hidden', !received.length);
    document.getElementById('delsaved').disabled = savedCount === 0;
    document.querySelectorAll('.ios-only').forEach((n) => n.classList.toggle('hidden', !isIOS));
  }

  el.saveall.addEventListener('click', () => {
    const unsaved = received.filter((r) => !r.saved);
    if (!unsaved.length) return;
    saveItems(isIOS ? unsaved.slice(0, SHARE_BATCH) : unsaved);
  });

  // Must be called directly from a tap (iOS requires a user gesture for navigator.share)
  function saveItems(items) {
    const files = items.map((i) => i.file);
    if (isIOS && navigator.canShare && navigator.share && navigator.canShare({ files })) {
      navigator.share({ files }).then(() => markSaved(items)).catch((e) => {
        if (e && e.name === 'AbortError') return; // user cancelled
        console.warn('share failed', e);
        if (items.length > 1) alert('Saving many at once failed. Tap each photo to save it one by one. · एक-एक गरी सेभ गर्नुहोस्');
        else downloadItems(items);
      });
    } else {
      downloadItems(items);
    }
  }

  async function downloadItems(items) {
    for (const it of items) {
      const a = document.createElement('a');
      a.href = it.url; a.download = it.file.name;
      document.body.appendChild(a); a.click(); a.remove();
      markSaved([it]);
      if (items.length > 1) await sleep(350);
    }
  }

  // ---------- go ----------
  if (!window.Peer) {
    setStatus('Failed to load. Refresh the page.', true);
    return;
  }
  if (location.protocol === 'file:') {
    setStatus('Open this from the website URL (not a local file) so the other device can scan it.', true);
  }
  // Any device can send or receive. The SENDING device shows the QR + code,
  // the RECEIVING device types the code (security: scanning alone never connects).
  // Default: laptop sends, phone receives; the user can switch before connecting.
  function setRole(role, remember) {
    if (conn && conn.open) return; // don't switch while connected
    document.body.classList.toggle('is-send', role === 'send');
    document.body.classList.toggle('is-recv', role === 'recv');
    if (remember) { try { localStorage.setItem('pb-role', role); } catch (_) {} }
  }
  let savedRole = null;
  try { savedRole = localStorage.getItem('pb-role'); } catch (_) {}
  setRole(savedRole === 'send' || savedRole === 'recv' ? savedRole : (isMobile ? 'recv' : 'send'));
  $('role-send').addEventListener('click', () => setRole('send', true));
  $('role-recv').addEventListener('click', () => setRole('recv', true));
  // iPhone/iPad cannot pick folders in the browser: only show "Choose photos" there
  if (isIOS) $('folderpick-wrap').classList.add('hidden');
  updateSaveAllLabel();
  startPeer();
})();
