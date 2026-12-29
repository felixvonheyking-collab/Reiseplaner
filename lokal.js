/*
 * Speicher auf dem Gerät: ersetzt den Datenspeicher von claude.ai.
 * Einträge und Dateien liegen in IndexedDB. Nichts davon wird übertragen.
 */
(() => {
  const SUBS = ['stops', 'plan', 'costs', 'bookings', 'pack', 'ideas', 'routes', 'spots'];
  const PFAD = new RegExp(`^(?:(?:trips|rubrics|photos|challenges|orte)/[\\w-]{1,80}|trips/[\\w-]{1,80}/(?:${SUBS.join('|')})/[\\w-]{1,80})$`);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt()};`);
  const fehler = (code, m) => Object.assign(Error(m || code), { code });
  const docs = new Map(), hoerer = new Set(), urls = new Map();
  let idb = null;

  const warte = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const fertig = t => new Promise((ok, no) => { t.oncomplete = () => ok(); t.onabort = t.onerror = () => no(t.error?.name === 'QuotaExceededError' ? fehler('quota_exceeded') : t.error || Error('Speichern nicht möglich.')); });
  const schreibe = async (stores, f) => { const t = idb.transaction(stores, 'readwrite'), p = fertig(t); f(t); await p; };

  async function laden() {
    docs.clear();
    const t = idb.transaction('eintraege'), s = t.objectStore('eintraege');
    const [k, v] = await Promise.all([warte(s.getAllKeys()), warte(s.getAll())]);
    k.forEach((x, i) => docs.set(x, v[i]));
  }
  const bereit = (async () => {
    const r = indexedDB.open('reiseplaner', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('eintraege'); r.result.createObjectStore('dateien'); };
    idb = await warte(r); idb.onversionchange = () => idb.close();
    await laden();
    // Bilder vorab bereitstellen, PDFs erst beim Öffnen
    const ids = new Set(); for (const [p, d] of docs) if (p.startsWith('photos/')) ids.add(d.asset); else if (p.startsWith('orte/') && d.bild) ids.add(d.bild);
    await Promise.all([...ids].map(async id => { const f = await datei(id); if (f) urls.set(id, URL.createObjectURL(f)); }));
    navigator.storage?.persist?.().catch(() => {});
  })();
  bereit.catch(() => {});

  const funk = 'BroadcastChannel' in self ? new BroadcastChannel('reiseplaner') : null;
  if (funk) funk.onmessage = async () => { await bereit; await laden(); for (const h of hoerer) h.los(); };
  const melde = p => { const c = p.slice(0, p.lastIndexOf('/')); for (const h of hoerer) if (h.c === c) h.los(); funk?.postMessage(1); };

  const kopie = x => JSON.parse(JSON.stringify(x));
  const eintrag = p => {
    if (!PFAD.test(p)) throw fehler('invalid_argument');
    const setze = async d => { await schreibe(['eintraege'], t => t.objectStore('eintraege').put(d, p)); docs.set(p, d); melde(p); };
    return {
      id: p.split('/').pop(),
      set: d => setze(kopie(d)),
      update: async d => { if (!docs.has(p)) throw fehler('invalid_argument'); await setze({ ...docs.get(p), ...kopie(d) }); },
      delete: async () => { await schreibe(['eintraege'], t => t.objectStore('eintraege').delete(p)); docs.delete(p); melde(p); }
    };
  };
  const db = {
    doc: eintrag,
    collection: c => ({
      doc: id => eintrag(c + '/' + id),
      onSnapshot(f) {
        const h = { c, los() {
          const n = c.length + 1, L = [];
          for (const [p, d] of docs) if (p.startsWith(c + '/') && !p.includes('/', n)) L.push({ id: p.slice(n), data: () => kopie(d) });
          f({ docs: L, size: L.length, metadata: { fromCache: false } });
        } };
        hoerer.add(h); queueMicrotask(() => hoerer.has(h) && h.los());
        return () => hoerer.delete(h);
      }
    })
  };

  async function datei(id) {
    const x = await warte(idb.transaction('dateien').objectStore('dateien').get(id));
    return x ? new Blob([x.b], { type: x.t }) : null;
  }
  const assets = {
    async upload(blob) {
      if (!/^image\/|^application\/pdf$/.test(blob.type)) throw fehler('unsupported_type');
      const id = [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, '0')).join(''), b = await blob.arrayBuffer();
      await schreibe(['dateien'], t => t.objectStore('dateien').put({ t: blob.type, b }, id));
      if (blob.type.startsWith('image/')) urls.set(id, URL.createObjectURL(blob));
      return { id };
    },
    async delete(id) { await schreibe(['dateien'], t => t.objectStore('dateien').delete(id)); if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); } }
  };

  // Fehlende Stadtfotos einmalig von Wikimedia Commons laden, danach liegen sie auf dem Gerät
  bereit.then(async () => {
    const L = [...docs].filter(([p, d]) => p.startsWith('orte/') && !d.bild && /^https:\/\/upload\.wikimedia\.org\//.test(d.fern?.u || '')); let fehl = 0;
    for (const [p, d] of L) {
      if (!navigator.onLine || fehl > 2) return;
      try {
        const a = await fetch(d.fern.u, { referrerPolicy: 'no-referrer', credentials: 'omit' }), t = a.headers.get('content-type') || '';
        if (!a.ok || !/^image\/(jpeg|png|webp)/.test(t)) throw Error(a.status);
        const b = await a.arrayBuffer(), id = 'ort-' + p.slice(5), x = docs.get(p); if (!x || x.bild || x.fern?.u !== d.fern.u) continue;
        const n = { ...x, bild: id, w: d.fern.w, h: d.fern.h };
        await schreibe(['eintraege', 'dateien'], z => { z.objectStore('dateien').put({ t, b }, id); z.objectStore('eintraege').put(n, p); });
        urls.set(id, URL.createObjectURL(new Blob([b], { type: t }))); docs.set(p, n); melde(p); fehl = 0;
      } catch { fehl++; }
      await new Promise(f => setTimeout(f, 700));
    }
  }).catch(() => {});

  /* ---------- Dialoge ---------- */
  const dlg = html => {
    const d = document.createElement('dialog'); d.className = 'ldlg'; d.innerHTML = html; document.body.append(d);
    d.addEventListener('close', () => d.remove()); d.addEventListener('click', e => { if (e.target.closest('[data-zu]')) d.close(); });
    d.showModal(); return d;
  };
  const hinweis = (h, t) => dlg(`<h2>${esc(h)}</h2><p>${esc(t)}</p><div class="foot"><button class="go" data-zu>In Ordnung</button></div>`);

  /* ---------- Dokumente ansehen ---------- */
  let pdfjs = null;
  const V = document.currentScript?.src.split('?')[1] || '';
  async function teilen(blob, name) {
    const f = new File([blob], name, { type: blob.type });
    if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  async function zeige(id, name) {
    const d = dlg(`<div class="lk"><button data-zu>Schließen</button><b>${esc(name)}</b><button data-t>Teilen</button></div><div class="ls"><p>Wird geöffnet …</p></div>`), S = d.querySelector('.ls');
    d.classList.add('voll');
    let doc = null, ob = null, aus = false; d.addEventListener('close', () => { aus = true; ob?.disconnect(); doc?.destroy(); });
    try {
      await bereit; const b = await datei(id); if (!b) throw Error('Diese Datei ist auf diesem Gerät nicht gespeichert.');
      const endung = b.type === 'application/pdf' ? '.pdf' : '.' + b.type.split('/')[1].replace('jpeg', 'jpg').replace(/\+.*/, '');
      const dn = name.replace(/\s*\(PDF\)$/i, '').replace(/\.(pdf|jpe?g|png|webp)$/i, '').replace(/[\\/:*?"<>|]/g, '-') + endung;
      d.querySelector('[data-t]').onclick = () => teilen(b, dn);
      if (b.type !== 'application/pdf') { const i = new Image(); i.src = URL.createObjectURL(b); i.alt = name; d.addEventListener('close', () => URL.revokeObjectURL(i.src)); S.replaceChildren(i); return; }
      if (!pdfjs) { pdfjs = await import(new URL('pdf.js?' + V, document.baseURI)); pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf-worker.js?' + V, document.baseURI).href; }
      doc = await pdfjs.getDocument({ data: await b.arrayBuffer(), isEvalSupported: false, standardFontDataUrl: new URL('pdf-schriften/', document.baseURI).href }).promise; if (aus) return doc.destroy();
      const p1 = (await doc.getPage(1)).getViewport({ scale: 1 });
      S.replaceChildren(...Array.from({ length: doc.numPages }, (_, i) => { const x = document.createElement('div'); x.className = 'ps'; x.dataset.n = i + 1; x.style.aspectRatio = p1.width / p1.height; return x; }));
      ob = new IntersectionObserver(E => E.forEach(async e => {
        const x = e.target; if (!e.isIntersecting) { x.replaceChildren(); x.dataset.da = ''; return; }
        if (x.dataset.da) return; const n = x.dataset.da = String(Math.random());
        const p = await doc.getPage(+x.dataset.n), v0 = p.getViewport({ scale: 1 }), br = x.clientWidth, v = p.getViewport({ scale: br / v0.width * Math.min(3, Math.max(2, devicePixelRatio)) });
        x.style.aspectRatio = v0.width / v0.height; const c = document.createElement('canvas'); c.width = v.width; c.height = v.height;
        await p.render({ canvasContext: c.getContext('2d'), viewport: v }).promise; if (aus || x.dataset.da !== n) return;
        const L = (await p.getAnnotations()).filter(a => a.subtype === 'Link' && /^https?:/.test(a.url || '')).map(a => {
          const [x1, y1, x2, y2] = v0.convertToViewportRectangle(a.rect), l = document.createElement('a'); l.href = a.url; l.target = '_blank'; l.rel = 'noopener'; l.setAttribute('aria-label', a.url);
          l.style.cssText = `left:${Math.min(x1, x2) / v0.width * 100}%;top:${Math.min(y1, y2) / v0.height * 100}%;width:${Math.abs(x2 - x1) / v0.width * 100}%;height:${Math.abs(y2 - y1) / v0.height * 100}%`; return l; });
        if (x.dataset.da === n) x.replaceChildren(c, ...L);
      }), { root: S, rootMargin: '100% 0px' });
      S.querySelectorAll('.ps').forEach(x => ob.observe(x));
    } catch (e) { if (!aus) S.innerHTML = `<p>${esc(e.message || 'Die Datei lässt sich nicht öffnen.')}</p>`; }
  }

  /* ---------- Sichern und Einspielen ---------- */
  const b64 = async bl => (await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(bl); })).split(',')[1];
  const bytes = s => { const a = atob(s), u = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) u[i] = a.charCodeAt(i); return u.buffer; };
  async function sichern() {
    await bereit; const d = dlg('<h2>Daten sichern</h2><p>Die Datei wird vorbereitet …</p><div class="foot"><button data-zu>Abbrechen</button></div>');
    try {
      const t = idb.transaction('dateien').objectStore('dateien'), [k, v] = await Promise.all([warte(t.getAllKeys()), warte(t.getAll())]);
      const F = []; for (let i = 0; i < k.length; i++) F.push(JSON.stringify({ id: k[i], t: v[i].t, b: await b64(new Blob([v[i].b])) }));
      const bl = new Blob([`{"art":"reiseplaner","v":1,"am":${JSON.stringify(new Date().toISOString())},"docs":${JSON.stringify(Object.fromEntries(docs))},"dateien":[`, F.join(','), ']}'], { type: 'application/json' });
      if (!d.isConnected) return; const n = new Date(), tag = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
      d.innerHTML = `<h2>Sicherung ist fertig</h2><p>Sie enthält alle Reisen, Fotos und Tickets (${(bl.size / 1048576).toFixed(1).replace('.', ',')} MB). Gebt sie nur an Personen weiter, die eure Tickets sehen dürfen.</p><div class="foot"><button class="go" data-s>Speichern oder senden</button><button data-zu>Schließen</button></div>`;
      d.querySelector('[data-s]').onclick = () => teilen(bl, `Reiseplaner-Sicherung-${tag}.json`);
    } catch { if (d.isConnected) d.innerHTML = '<h2>Das hat nicht geklappt</h2><p>Die Sicherung konnte nicht erstellt werden. Schließt die App und versucht es noch einmal.</p><div class="foot"><button class="go" data-zu>In Ordnung</button></div>'; }
  }
  function pruefe(j) {
    if (/^reiseplaner-/.test(j?.art) && !['reiseplaner-ergaenzung', 'reiseplaner-nachtrag', 'reiseplaner-orte', 'reiseplaner-fuellen'].includes(j.art)) throw Error('Diese Datei braucht eine neuere Version der App. Tippt ganz unten auf „Nach Update suchen“ und spielt sie danach noch einmal ein.');
    if (!['reiseplaner', 'reiseplaner-ergaenzung', 'reiseplaner-nachtrag', 'reiseplaner-orte', 'reiseplaner-fuellen'].includes(j?.art) || j.v !== 1 || !j.docs || typeof j.docs !== 'object' || !Array.isArray(j.dateien)) throw Error('Das ist keine Sicherung des Reiseplaners.');
    for (const [p, d] of Object.entries(j.docs)) if (!PFAD.test(p) || !d || typeof d !== 'object' || Array.isArray(d)) throw Error('Die Sicherung ist beschädigt.');
    for (const f of j.dateien) if (!/^[\w-]{1,80}$/.test(f?.id) || !/^image\/[\w.+-]+$|^application\/pdf$/.test(f.t) || typeof f.b !== 'string') throw Error('Die Sicherung ist beschädigt.');
    if (j.art === 'reiseplaner-nachtrag' && (!/^[\w-]{1,80}$/.test(j.reise) || !Array.isArray(j.anhang) || !j.anhang.length || j.anhang.some(a => typeof a?.name !== 'string' || !j.dateien.some(f => f.id === a.asset)))) throw Error('Die Datei ist beschädigt.');
    return j;
  }
  // Legt Dokumente zu einer Reise, die schon auf dem Gerät ist. Eine ältere Fassung mit demselben Namen wird ersetzt.
  async function nachtragen(j, d) {
    const pfad = 'trips/' + j.reise, r = docs.get(pfad); if (!r) { d.close(); return hinweis('Die Reise fehlt', 'Die Reise zu diesen Dokumenten ist nicht auf diesem Gerät. Spielt zuerst eure Sicherung ein.'); }
    const da = r.files || [], neu = j.anhang.filter(a => !da.some(f => f.asset === a.asset)), weg = da.filter(f => neu.some(a => a.name === f.name));
    if (!neu.length) { d.close(); return hinweis('Schon alles da', 'Die Dokumente aus dieser Datei liegen bereits bei der Reise. Es wurde nichts verändert.'); }
    d.innerHTML = `<h2>${neu.length === 1 ? 'Ein Dokument' : neu.length + ' Dokumente'} hinzufügen?</h2><ul>${neu.map(a => `<li>${esc(a.name)}</li>`).join('')}</ul><p>Kommt zur Reise „${esc(r.name)}“. ${weg.length ? 'Die ältere Fassung wird ersetzt, alles andere bleibt unverändert.' : 'Alles, was schon auf diesem Gerät ist, bleibt unverändert.'}</p><div class="foot"><button class="go" data-l>Hinzufügen</button><button data-zu>Abbrechen</button></div>`;
    d.querySelector('[data-l]').onclick = async () => {
      d.innerHTML = '<h2>Dokumente hinzufügen</h2><p>Wird gespeichert …</p>';
      try {
        const D = j.dateien.filter(f => neu.some(a => a.asset === f.id)).map(f => ({ id: f.id, x: { t: f.t, b: bytes(f.b) } })), r2 = { ...docs.get(pfad) };
        r2.files = [...(r2.files || []).filter(f => !weg.some(w => w.asset === f.asset)), ...neu.map(a => ({ asset: a.asset, name: a.name }))];
        await schreibe(['eintraege', 'dateien'], t => { t.objectStore('eintraege').put(r2, pfad); for (const f of D) t.objectStore('dateien').put(f.x, f.id); for (const w of weg) t.objectStore('dateien').delete(w.asset); });
        funk?.postMessage(1); location.hash = 'route-' + j.reise; location.reload();
      } catch (e) { d.close(); hinweis('Das hat nicht geklappt', 'Es wurde nichts verändert. Versucht es noch einmal.'); }
    };
  }
  // Fügt neue Reisen hinzu. Was schon auf dem Gerät ist, bleibt unverändert.
  async function ergaenzen(j, d) {
    const neu = Object.keys(j.docs).filter(p => /^trips\/[^/]+$/.test(p) && !docs.has(p)).sort((a, b) => (j.docs[a].start || '').localeCompare(j.docs[b].start || ''));
    const alt = Object.keys(j.docs).filter(p => /^trips\/[^/]+$/.test(p)).length - neu.length;
    if (!neu.length) { d.close(); return hinweis('Schon alles da', 'Alle Reisen aus dieser Datei sind bereits auf diesem Gerät. Es wurde nichts verändert.'); }
    d.innerHTML = `<h2>${neu.length === 1 ? 'Eine Reise' : neu.length + ' Reisen'} hinzufügen?</h2><ul>${neu.map(p => `<li>${esc(j.docs[p].name || 'Ohne Namen')}</li>`).join('')}</ul><p>Alles, was schon auf diesem Gerät ist, bleibt unverändert.${alt ? ` ${alt === 1 ? 'Eine Reise ist' : alt + ' Reisen sind'} schon da und ${alt === 1 ? 'wird' : 'werden'} übersprungen.` : ''}</p><div class="foot"><button class="go" data-l>Hinzufügen</button><button data-zu>Abbrechen</button></div>`;
    d.querySelector('[data-l]').onclick = async () => {
      const D = Object.entries(j.docs).filter(([p]) => neu.some(n => p === n || p.startsWith(n + '/')));
      d.innerHTML = '<h2>Reisen hinzufügen</h2><p>Wird gespeichert …</p>';
      try {
        const text = JSON.stringify(D), F = j.dateien.filter(f => text.includes(f.id)).map(f => ({ id: f.id, x: { t: f.t, b: bytes(f.b) } }));
        await schreibe(['eintraege', 'dateien'], t => { for (const [p, v] of D) t.objectStore('eintraege').put(v, p); for (const f of F) t.objectStore('dateien').put(f.x, f.id); });
        funk?.postMessage(1); location.reload();
      } catch (e) { d.close(); hinweis('Das hat nicht geklappt', 'Es wurde nichts verändert. Versucht es noch einmal.'); }
    };
  }
  // Füllt Städte, Foodspots und Hotelvorschläge. Eigene Einträge bleiben unverändert.
  async function orteFuellen(j, d) {
    const gleich = (a, b) => { const f = x => JSON.stringify(Object.entries(x).filter(([k]) => !['bild', 'w', 'h'].includes(k)).sort((x, y) => x[0] < y[0] ? -1 : 1)); return f(a) === f(b); };
    // Orte, die schon da sind, samt nachgeladenem Foto behalten
    const O = Object.entries(j.docs).filter(([p, v]) => p.startsWith('orte/') && !(docs.has(p) && gleich(docs.get(p), v) && (docs.get(p).bild || !v.bild))).map(([p, v]) => { const a = docs.get(p); return [p, a?.bild && !v.bild && a.fern?.u === v.fern?.u ? { ...v, bild: a.bild, w: a.w, h: a.h } : v]; }), Z = Object.entries(j.zahlung || {}).filter(([p]) => docs.has(p) && !docs.get(p).bez), neu = q => Object.entries(j.docs).filter(([p]) => p.split('/')[0] === 'trips' && p.split('/')[2] === q && p.split('/').length === 4 && docs.has(p.split('/').slice(0, 2).join('/')) && !docs.has(p)), S = neu('spots'), K = neu('costs'), I = neu('ideas'), C = Object.entries(j.docs).filter(([p]) => /^challenges\/[a-z0-9]+$/.test(p) && !docs.has(p)), W = Object.entries(j.preise || {}).filter(([p]) => docs.has(p) && !(docs.get(p).amount > 0));
    // Überholte Vorschläge nur entfernen, wenn sie niemand verändert, geplant oder gewählt hat
    const X = Object.entries(j.weg || {}).filter(([p, v]) => /^trips\/[^/]+\/ideas\/[^/]+$/.test(p) && docs.has(p) && gleich(docs.get(p), v));
    const pfad = 'trips/' + j.reise, r = docs.get(pfad), H = r ? (j.anhang || []).filter(a => !(r.files || []).some(f => f.asset === a.asset)) : [], alt = (r?.files || []).filter(f => H.some(a => a.name === f.name));
    if (![O, S, K, I, C, W, Z, H, X].some(x => x.length)) { d.close(); if (j.reise && !r) return hinweis('Die Reise fehlt', 'Die Reise zu dieser Datei ist nicht auf diesem Gerät. Spielt zuerst eure Sicherung ein.'); return hinweis('Schon alles da', 'Alles aus dieser Datei ist bereits auf diesem Gerät. Es wurde nichts verändert.'); }
    const nurC = C.length && ![O, S, K, I, W, Z, H, X].some(x => x.length), nurI = I.length && ![O, S, K, C, W, Z, H, X].some(x => x.length), ti = I.length === 1 ? 'Eine Idee' : I.length + ' Ideen';
    d.innerHTML = nurC ? `<h2>${C.length} Challenges hinzufügen?</h2><p>Jede Stadt bekommt eine eigene Fotochallenge, zum Beispiel ${C.slice(0, 2).map(([, v]) => `${esc(v.ort)}: „${esc(v.name)}“`).join(' und ')}.</p><p>Alles andere bleibt unverändert.</p><div class="foot"><button class="go" data-l>Hinzufügen</button><button data-zu>Abbrechen</button></div>` : nurI ? `<h2>${ti} hinzufügen?</h2><ul>${I.map(([, v]) => `<li>${esc(v.title)}</li>`).join('')}</ul><p>Sie stehen danach unter „Ideen“. Alles andere bleibt unverändert.</p><div class="foot"><button class="go" data-l>Hinzufügen</button><button data-zu>Abbrechen</button></div>` : `<h2>Reisen automatisch füllen?</h2><ul>${O.length ? `<li>${O.length} Orte mit Kurztext, Foto und Empfehlungen</li>` : ''}${S.length ? `<li>${S.length} Lokale aus euren Quittungen und Reservierungen</li>` : ''}${W.length ? `<li>Preise für ${W.length} Buchungen aus euren Mails</li>` : ''}${K.length ? `<li>${K.length} weitere Ausgaben aus euren Mails</li>` : ''}${I.length ? `<li>${ti} für eure Reise</li>` : ''}${C.length ? `<li>${C.length} Fotochallenges für einzelne Städte</li>` : ''}${Z.length ? `<li>Zahlungsstand für ${Z.length} Buchungen</li>` : ''}${H.map(a => `<li>${esc(a.name)}</li>`).join('')}${X.length ? `<li>Entfernt: ${X.map(([, v]) => esc(v.title)).join(' und ')}</li>` : ''}</ul><p>Eure eigenen Fotos, Einträge und selbst eingetragenen Preise bleiben unverändert.</p><div class="foot"><button class="go" data-l>Füllen</button><button data-zu>Abbrechen</button></div>`;
    d.querySelector('[data-l]').onclick = async () => {
      d.innerHTML = `<h2>${nurC ? 'Challenges hinzufügen' : nurI ? 'Ideen hinzufügen' : 'Reisen automatisch füllen'}</h2><p>Wird gespeichert …</p>`;
      try {
        const ids = new Set([...O.map(([, v]) => v.bild), ...H.map(a => a.asset)].filter(Boolean)), D = j.dateien.filter(f => ids.has(f.id)).map(f => ({ id: f.id, x: { t: f.t, b: bytes(f.b) } }));
        const weg = [...alt.map(f => f.asset), ...O.map(([p, v]) => { const a = docs.get(p)?.bild; return a && a !== v.bild ? a : ''; })].filter(Boolean);
        await schreibe(['eintraege', 'dateien'], t => { const E = t.objectStore('eintraege'), F = t.objectStore('dateien'); for (const [p, v] of [...O, ...S, ...K, ...I, ...C]) E.put(v, p); const N = new Map(); for (const [p, v] of W) N.set(p, { ...docs.get(p), ...v }); for (const [p, v] of Z) N.set(p, { ...(N.get(p) || docs.get(p)), bez: v }); for (const [p, v] of N) E.put(v, p); for (const [p] of X) E.delete(p); if (H.length) { const x = docs.get(pfad); E.put({ ...x, files: [...(x.files || []).filter(f => !alt.includes(f)), ...H.map(a => ({ asset: a.asset, name: a.name }))] }, pfad); } for (const w of weg) F.delete(w); for (const f of D) F.put(f.x, f.id); });
        funk?.postMessage(1); if (r) location.hash = (nurI ? 'ideen-' : 'staedte-') + j.reise; location.reload();
      } catch (e) { d.close(); hinweis('Das hat nicht geklappt', e.code === 'quota_exceeded' ? 'Auf dem Handy ist zu wenig Speicher frei. Es wurde nichts verändert.' : 'Es wurde nichts verändert. Versucht es noch einmal.'); }
    };
  }
  async function einspielen(file) {
    let j; const d = dlg('<h2>Daten einspielen</h2><p>Die Datei wird gelesen …</p>');
    try { await bereit; try { j = JSON.parse(await file.text()); } catch { throw Error('Das ist keine Sicherung des Reiseplaners.'); } pruefe(j); } catch (e) { d.close(); return hinweis('Das hat nicht geklappt', e.message); }
    const reisen = Object.keys(j.docs).filter(p => /^trips\/[^/]+$/.test(p)).map(p => j.docs[p].name || 'Ohne Namen'), da = [...docs.keys()].filter(p => /^trips\/[^/]+$/.test(p)).length;
    if (j.art === 'reiseplaner-nachtrag') return nachtragen(j, d);
    if (j.art === 'reiseplaner-ergaenzung') return ergaenzen(j, d);
    if (['reiseplaner-orte', 'reiseplaner-fuellen'].includes(j.art)) return orteFuellen(j, d);
    const los = async () => {
      d.innerHTML = '<h2>Daten einspielen</h2><p>Wird gespeichert …</p>';
      try {
        const F = j.dateien.map(f => ({ id: f.id, x: { t: f.t, b: bytes(f.b) } }));
        await schreibe(['eintraege', 'dateien'], t => { const E = t.objectStore('eintraege'), D = t.objectStore('dateien'); E.clear(); D.clear(); for (const [p, v] of Object.entries(j.docs)) E.put(v, p); for (const f of F) D.put(f.x, f.id); });
        funk?.postMessage(1); history.replaceState(null, '', location.pathname); location.reload();
      } catch (e) { d.close(); hinweis('Das hat nicht geklappt', e.code === 'quota_exceeded' ? 'Auf dem Handy ist zu wenig Speicher frei. Es wurde nichts verändert.' : 'Es wurde nichts verändert. Versucht es noch einmal.'); }
    };
    if (!da) return los();
    d.innerHTML = `<h2>Alles auf diesem Gerät ersetzen?</h2><p>In der Datei: ${reisen.map(esc).join(', ') || 'keine Reisen'}. Stand vom ${esc(new Date(j.am).toLocaleDateString('de-DE'))}.</p><p>Alle Reisen, Fotos und Tickets, die jetzt auf diesem Gerät sind, werden dadurch ersetzt.</p><div class="foot"><button class="go" data-l>Ersetzen</button><button data-zu>Abbrechen</button></div>`;
    d.querySelector('[data-l]').onclick = los;
  }

  const eigen = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const tafel = leer => `<section class="ltafel">${eigen ? '' : '<h2>Als App aufs Handy</h2><p>Öffnet diese Seite in Safari, tippt auf Teilen und dann auf „Zum Home-Bildschirm“. Spielt eure Daten erst danach in der App ein, denn sie hat einen eigenen Speicher.</p>'}
  <h2>Daten auf diesem Gerät</h2><p>${leer ? 'Ihr habt schon eine Sicherung? Spielt sie hier ein.' : 'Eure Reisen, Fotos und Tickets liegen nur auf diesem Gerät. Sichert sie nach größeren Änderungen. Mit derselben Datei bringt ihr auch das zweite Handy auf den gleichen Stand.'}</p>
  <div class="foot"><label class="btn${leer ? ' go' : ''}">Daten einspielen<input class="vh" type="file" data-lokal="ein"></label>${leer ? '' : '<button data-lokal="sichern">Daten sichern</button>'}</div>
  <h2>App-Version</h2><p>Stand vom 30.12.2026, 00:32 Uhr. Neue Versionen lädt die App beim Öffnen selbst, eure Daten bleiben dabei erhalten.</p><div class="foot"><button data-lokal="neu">Nach Update suchen</button></div></section>`;
  document.addEventListener('click', e => {
    const f = e.target.closest?.('[data-datei]'); if (f) { e.preventDefault(); zeige(f.dataset.datei, f.textContent.trim()); }
    if (e.target.closest?.('[data-lokal=sichern]')) sichern();
  });
  document.addEventListener('change', e => { if (e.target.dataset?.lokal === 'ein' && e.target.files[0]) { const f = e.target.files[0]; e.target.value = ''; einspielen(f); } });

  window.Lokal = { url: id => urls.get(id) || '', tafel };
  window.claude = { use: async n => { if (n === 'db') { await bereit; return db; } if (n === 'assets') { await bereit; return assets; } return null; } };

  /* Neue Fassungen: bei jedem Öffnen und jeder Rückkehr nachsehen. Direkt nach dem Start lädt die App sie selbst, sonst fragt eine Leiste (nach der Kamera darf nichts verloren gehen). */
  const sw = navigator.serviceWorker; let reg = null, frisch = Date.now(), beruehrt = false, neu = false;
  for (const x of ['pointerdown', 'keydown']) addEventListener(x, () => { beruehrt = true; }, true);
  const melden = () => {
    if (!beruehrt && Date.now() - frisch < 15000 && !document.querySelector('dialog[open]')) return location.reload();
    if (document.querySelector('.lneu')) return;
    const b = document.createElement('div'); b.className = 'lneu'; b.setAttribute('role', 'status'); b.innerHTML = '<span>Eine neue Version ist da.</span><button class="go">Jetzt laden</button>'; b.querySelector('button').onclick = () => location.reload(); document.body.append(b);
  };
  const nachsehen = async () => { if (!reg) return false; await reg.update(); const w = reg.installing || reg.waiting; if (!w) return neu; await new Promise(z => { const f = () => /activated|redundant/.test(w.state) && z(); w.addEventListener('statechange', f); f(); }); return w.state === 'activated'; };
  if (sw) {
    let hatte = !!sw.controller;
    sw.addEventListener('controllerchange', () => { if (hatte) { neu = true; melden(); } hatte = true; });
    addEventListener('load', async () => { try { reg = await sw.register('./sw.js', { updateViaCache: 'none' }); if (hatte) await nachsehen(); } catch {} });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { frisch = 0; if (neu) melden(); else nachsehen().catch(() => {}); } });
  }
  document.addEventListener('click', async e => {
    const b = e.target.closest?.('[data-lokal=neu]'); if (!b) return; b.disabled = true; b.textContent = 'Wird gesucht …';
    try { if (await nachsehen()) return location.reload(); hinweis('Alles aktuell', 'Ihr habt schon die neueste Version der App.'); } catch { hinweis('Keine Verbindung', 'Die App konnte nicht nach einer neuen Version suchen. Prüft das Internet und versucht es noch einmal.'); }
    b.disabled = false; b.textContent = 'Nach Update suchen';
  });
})();
