/*
 * Speicher auf dem Gerät: ersetzt den Datenspeicher von claude.ai.
 * Einträge und Dateien liegen in IndexedDB. Übertragen wird nur, wenn „Gemeinsam nutzen“ eingerichtet ist, und dann verschlüsselt.
 */
(() => {
  const SUBS = ['stops', 'plan', 'costs', 'bookings', 'pack', 'ideas', 'routes', 'spots'];
  const PFAD = new RegExp(`^(?:(?:trips|rubrics|photos|challenges|orte|duelle)/[\\w-]{1,80}|trips/[\\w-]{1,80}/(?:${SUBS.join('|')})/[\\w-]{1,80})$`);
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
  // Schreibvorgänge nacheinander, damit der Abgleich keinen Eintrag überholt
  let kette = Promise.resolve();
  const reihe = f => { const p = kette.then(f, f); kette = p.catch(() => {}); return p; };
  const eintrag = p => {
    if (!PFAD.test(p)) throw fehler('invalid_argument');
    const setze = async d => { await schreibe(['eintraege'], t => t.objectStore('eintraege').put(d, p)); docs.set(p, d); melde(p); anstossen(); };
    return {
      id: p.split('/').pop(),
      set: d => { const x = kopie(d); return reihe(() => setze(x)); },
      update: d => { const x = kopie(d); return reihe(async () => { if (!docs.has(p)) throw fehler('invalid_argument'); await setze({ ...docs.get(p), ...x }); }); },
      delete: () => reihe(async () => { await schreibe(['eintraege'], t => t.objectStore('eintraege').delete(p)); docs.delete(p); melde(p); anstossen(); })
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
        urls.set(id, URL.createObjectURL(new Blob([b], { type: t }))); docs.set(p, n); melde(p); anstossen(); fehl = 0;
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
        await vorErsetzen(); await schreibe(['eintraege', 'dateien'], t => { const E = t.objectStore('eintraege'), D = t.objectStore('dateien'); E.clear(); D.clear(); for (const [p, v] of Object.entries(j.docs)) E.put(v, p); for (const f of F) D.put(f.x, f.id); });
        funk?.postMessage(1); history.replaceState(null, '', location.pathname); location.reload();
      } catch (e) { d.close(); hinweis('Das hat nicht geklappt', e.code === 'quota_exceeded' ? 'Auf dem Handy ist zu wenig Speicher frei. Es wurde nichts verändert.' : 'Es wurde nichts verändert. Versucht es noch einmal.'); }
    };
    if (!da) return los();
    d.innerHTML = `<h2>Alles auf diesem Gerät ersetzen?</h2><p>In der Datei: ${reisen.map(esc).join(', ') || 'keine Reisen'}. Stand vom ${esc(new Date(j.am).toLocaleDateString('de-DE'))}.</p><p>Alle Reisen, Fotos und Tickets, die jetzt auf diesem Gerät sind, werden dadurch ersetzt.</p>${zugang ? '<p>Weil ihr die App gemeinsam nutzt, gelten die Einträge aus der Datei danach auf beiden Handys. Neuere Fotos und Einträge aus dem gemeinsamen Speicher kommen wieder dazu.</p>' : ''}<div class="foot"><button class="go" data-l>Ersetzen</button><button data-zu>Abbrechen</button></div>`;
    d.querySelector('[data-l]').onclick = los;
  }

  /* ---------- Gemeinsam nutzen ----------
   * Beide Handys gleichen sich über einen privaten GitHub-Speicher ab. Alles wird vorher auf dem Handy verschlüsselt
   * (AES-256-GCM), der Schlüssel steht nur im Einladungscode. „basis“ ist der zuletzt gemeinsame Stand: Daraus ergibt
   * sich je Feld, wer etwas geändert oder gelöscht hat. */
  const merk = (() => {
    let d = null;
    const auf = async () => { if (!d) { const r = indexedDB.open('reiseplaner-teilen', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); d = await warte(r); d.onversionchange = () => { d.close(); d = null; }; } return d; };
    return {
      get: async k => warte((await auf()).transaction('kv').objectStore('kv').get(k)),
      set: async (k, v) => { const t = (await auf()).transaction('kv', 'readwrite'), p = fertig(t); v === undefined ? t.objectStore('kv').delete(k) : t.objectStore('kv').put(v, k); await p; }
    };
  })();
  const b64u = u => { let s = ''; for (const x of new Uint8Array(u)) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const vonB64u = s => new Uint8Array(bytes(s.replace(/-/g, '+').replace(/_/g, '/')));
  const kan = x => Array.isArray(x) ? '[' + x.map(kan).join() + ']' : x && typeof x === 'object' ? '{' + Object.keys(x).filter(k => x[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + kan(x[k])).join() + '}' : JSON.stringify(x) ?? 'null';
  const gl = (a, b) => a === b || kan(a) === kan(b);

  let zugang = null, aes = null, mac = null, stand = { art: 'ruht' }, laeuft = false, nochmal = false, kopf = '', baum = null, pause = 0, halt = false, uhr = 0;
  const blobs = new Map(), namen = new Map();
  const setStand = (art, text = '') => { stand = { art, text }; zeigStand(); };

  /* Verschlüsseln */
  async function schluessel(z) {
    const k = vonB64u(z.key); if (k.length !== 32) throw Error('Der Einladungscode ist unvollständig.');
    aes = await crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['encrypt', 'decrypt']);
    mac = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); namen.clear();
  }
  const ort = async (a, n) => { const s = a + n; if (!namen.has(s)) namen.set(s, a + [...new Uint8Array(await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode(s)))].slice(0, 16).map(x => x.toString(16).padStart(2, '0')).join('')); return namen.get(s); };
  async function zu(pfad, u) {
    const iv = crypto.getRandomValues(new Uint8Array(12)), c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(pfad) }, aes, u)), o = new Uint8Array(13 + c.length);
    o[0] = 1; o.set(iv, 1); o.set(c, 13); return o;
  }
  async function offen(pfad, b) {
    const u = new Uint8Array(b);
    try { if (u[0] !== 1) throw 0; return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(1, 13), additionalData: new TextEncoder().encode(pfad) }, aes, u.subarray(13))); }
    catch { throw fehler('schluessel', 'Der Einladungscode passt nicht zu diesem Speicher.'); }
  }
  const durch = async (u, S) => new Uint8Array(await new Response(new Blob([u]).stream().pipeThrough(S)).arrayBuffer());
  async function packe(pfad, x) { const u = new TextEncoder().encode(JSON.stringify(x)), z = 'CompressionStream' in self ? await durch(u, new CompressionStream('gzip')) : null, o = new Uint8Array(1 + (z || u).length); o[0] = z ? 1 : 0; o.set(z || u, 1); return zu(pfad, o); }
  async function entpacke(pfad, b) { const u = await offen(pfad, b), v = u.subarray(1); return JSON.parse(new TextDecoder().decode(u[0] ? await durch(v, new DecompressionStream('gzip')) : v)); }

  /* GitHub */
  async function api(pfad, o = {}) {
    let a;
    try { a = await fetch('https://api.github.com/repos/' + (o.repo || zugang.repo) + pfad, { method: o.m || 'GET', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(o.b ? 180000 : 60000), headers: { Authorization: 'Bearer ' + (o.token || zugang.token), Accept: o.roh ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', ...(o.b ? { 'Content-Type': 'application/json' } : {}) }, body: o.b ? JSON.stringify(o.b) : undefined }); }
    catch { throw fehler('netz', 'Keine Verbindung.'); }
    const ab = a.headers.get('github-authentication-token-expiration'); if (ab && zugang) zugang.ablauf = ab.slice(0, 10);
    if (a.ok) return o.roh ? a.arrayBuffer() : a.json();
    const t = (await a.json().catch(() => ({}))).message || '', wart = +a.headers.get('retry-after') || (a.headers.get('x-ratelimit-remaining') === '0' ? Math.max(30, +a.headers.get('x-ratelimit-reset') - Date.now() / 1000) : 0);
    if (a.status === 429 || a.status === 403 && (wart || /rate limit|abuse/i.test(t))) { pause = Date.now() + Math.min(3600, wart || 90) * 1000; throw fehler('pause', 'GitHub bittet um eine kurze Pause.'); }
    if (a.status === 401) throw fehler('zugang', 'Der GitHub-Schlüssel ist abgelaufen oder ungültig.');
    if (a.status === 403) throw fehler('zugang', 'Der GitHub-Schlüssel darf nicht in den Speicher schreiben. Bei „Contents“ muss „Read and write“ stehen.');
    if (a.status === 404) throw fehler('fehlt', 'Der Speicher wurde nicht gefunden, oder der Schlüssel ist nicht für ihn freigegeben.');
    if (a.status === 409 || a.status === 422) throw fehler('neu', t);
    throw fehler('netz', 'GitHub antwortet gerade nicht.');
  }

  /* Zusammenführen: b = gemeinsamer Stand, l = dieses Handy, r = Speicher */
  function reihen(b, l, r) {
    const K = x => typeof x === 'string' ? x : x && typeof x === 'object' ? x.asset || x.id : null, k = L => L.map(K);
    if (![b, l, r].every(Array.isArray) || [...b, ...l, ...r].some(x => !K(x))) return l;
    const B = k(b), L = k(l), R = k(r);
    return [...r.filter((_, i) => !B.includes(R[i]) || L.includes(R[i])).map(x => { const i = L.indexOf(K(x)), j = B.indexOf(K(x)); return i < 0 || typeof x === 'string' ? x : j < 0 || !gl(l[i], b[j]) ? l[i] : x; }), ...l.filter((_, i) => !R.includes(L[i]) && !B.includes(L[i]))];
  }
  function mische(b, l, r, vorn) {
    if (l && r) {
      if (gl(l, r)) return l;
      if (!b) return vorn === 'lokal' ? { ...r, ...l } : { ...l, ...r };
      const o = {};
      for (const k of new Set([...Object.keys(r), ...Object.keys(l)])) {
        const x = gl(l[k], b[k]) ? r[k] : gl(r[k], b[k]) || gl(l[k], r[k]) ? l[k] : Array.isArray(l[k]) ? reihen(b[k] || [], l[k], r[k]) : l[k];
        if (x !== undefined) o[k] = x;
      }
      return o;
    }
    if (l) return b && gl(l, b) ? null : l;
    if (r) return b && gl(r, b) ? null : r;
    return null;
  }
  const fach = p => { const t = p.split('/'); return t[0] === 'trips' ? 'trips/' + t[1] : t[0]; };
  const bilder = D => { const S = new Set(), f = x => { if (Array.isArray(x)) x.forEach(f); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) typeof v === 'string' ? (k === 'asset' || k === 'bild') && /^[\w-]{1,80}$/.test(v) && S.add(v) : f(v); }; for (const d of D.values()) f(d); return S; };
  const alle = S => { const M = new Map(); for (const f of Object.values(S)) for (const [p, d] of Object.entries(f.d)) M.set(p, d); return M; };

  async function festschreiben(E) {
    const c = await api('/git/commits/' + kopf), t = await api('/git/trees', { m: 'POST', b: { base_tree: c.tree.sha, tree: E.map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })) } });
    const n = await api('/git/commits', { m: 'POST', b: { message: 'Abgleich', tree: t.sha, parents: [kopf] } });
    await api('/git/refs/heads/' + zugang.zweig, { m: 'PATCH', b: { sha: n.sha, force: false } });
    kopf = n.sha; for (const [p, s] of E) s ? baum.set(p, s) : baum.delete(p);
  }
  const hoch = async u => (await api('/git/blobs', { m: 'POST', b: { content: await b64(new Blob([u])), encoding: 'base64' } })).sha;

  async function runde() {
    const basis = await merk.get('basis') || { S: {}, K: [], vorn: 'fern' }, erst = !Object.keys(basis.S).length;
    const k = (await api('/git/ref/heads/' + zugang.zweig)).object.sha;
    // Eine veraltete Antwort darf den eigenen, neueren Stand nicht zurückdrehen
    if (basis.K.includes(k) && basis.K.at(-1) !== k) return 'spaeter';
    if (k !== kopf || !baum) { const t = await api('/git/trees/' + k + '?recursive=1'); if (t.truncated) throw fehler('voll', 'Der gemeinsame Speicher ist zu groß geworden.'); baum = new Map(t.tree.filter(x => x.type === 'blob' && /^[sd]\//.test(x.path)).map(x => [x.path, x.sha])); kopf = k; }
    const R = {}; for (const [p, sha] of baum) if (p[0] === 's') R[p] = basis.S[p]?.sha === sha ? basis.S[p] : { sha, ...await api('/git/blobs/' + sha, { roh: 1 }).then(b => entpacke(p, b)) };
    const leer = !Object.keys(R).length;
    let B = leer ? new Map() : alle(basis.S), vorn = leer ? 'lokal' : basis.vorn; const F = alle(R), W = new Set(); let L, M, neu = 0;
    if (halt) return;
    await reihe(async () => {
      L = new Map(docs); const wahr = [...B.keys()].filter(p => PFAD.test(p));
      // Fehlt auf diesem Handy plötzlich fast alles, war es kein Löschen: vom Speicher auffüllen
      if (wahr.length > 20 && L.size < wahr.length * .3) { B = new Map(); vorn = 'fern'; }
      M = new Map(); for (const p of new Set([...L.keys(), ...F.keys()])) { const x = PFAD.test(p) ? mische(B.get(p), L.get(p), F.get(p), vorn) : F.get(p); if (x) M.set(p, x); }
      const put = [...M].filter(([p, x]) => PFAD.test(p) && x && typeof x === 'object' && !Array.isArray(x) && !(L.has(p) && gl(L.get(p), x))), weg = [...L.keys()].filter(p => !M.has(p));
      if (put.length || weg.length) {
        await schreibe(['eintraege'], t => { const E = t.objectStore('eintraege'); for (const [p, x] of put) E.put(x, p); for (const p of weg) E.delete(p); });
        for (const [p, x] of put) { if (p.startsWith('photos/') && !L.has(p)) neu++; docs.set(p, x); W.add(p.slice(0, p.lastIndexOf('/'))); } for (const p of weg) { docs.delete(p); W.add(p.slice(0, p.lastIndexOf('/'))); }
      }
      if (!leer) { basis.S = R; basis.vorn = 'fern'; basis.K = [...basis.K.filter(x => x !== kopf), kopf].slice(-60); await merk.set('basis', basis); }
    });
    if (W.size) { for (const h of hoerer) if (W.has(h.c)) h.los(); funk?.postMessage(1); }
    if (neu && !erst) document.dispatchEvent(new CustomEvent('reiseplaner-neu', { detail: neu }));
    const soll = bilder(M); for (const a of bilder(L)) if (!soll.has(a)) await assets.delete(a);
    document.dispatchEvent(new Event('reiseplaner-stand'));

    // Bilder und Tickets hochladen, in kleinen Paketen, damit eine Unterbrechung wenig kostet
    const da = new Set(await warte(idb.transaction('dateien').objectStore('dateien').getAllKeys())), fehlt = [], hol = [];
    for (const a of soll) { const p = await ort('d/', a); if (da.has(a)) { if (!baum.has(p)) fehlt.push([a, p]); } else if (baum.has(p)) hol.push([a, p]); }
    let E = [];
    for (let i = 0; i < fehlt.length; i++) {
      const [a, p] = fehlt[i]; setStand('laeuft', `Bild ${i + 1} von ${fehlt.length} wird geteilt …`);
      if (!blobs.has(p)) { const f = await datei(a); if (!f) continue; const t = new TextEncoder().encode(f.type), b = new Uint8Array(await f.arrayBuffer()), u = new Uint8Array(1 + t.length + b.length); u[0] = t.length; u.set(t, 1); u.set(b, 1 + t.length); blobs.set(p, await hoch(await zu(p, u))); }
      E.push([p, blobs.get(p)]); if (E.length === 8) { await festschreiben(E); E = []; }
      if (halt) return;
    }
    // Einträge hochladen
    const G = {}; for (const [p, x] of M) (G[fach(p)] ||= {})[p] = x;
    const alt = Object.fromEntries(Object.entries(R).map(([p, f]) => [f.n, p])), S = { ...R };
    for (const n of new Set([...Object.keys(G), ...Object.keys(alt)])) {
      const p = await ort('s/', n); if (!G[n]) { E.push([p, null]); delete S[p]; continue; }
      if (alt[n] && gl(R[p].d, G[n])) continue;
      const sha = await hoch(await packe(p, { n, d: G[n] })); E.push([p, sha]); S[p] = { sha, n, d: G[n] };
    }
    for (const a of new Set([...bilder(B), ...bilder(F)])) if (!soll.has(a)) { const p = await ort('d/', a); if (baum.has(p)) E.push([p, null]); }
    if (E.length) { setStand('laeuft', 'Änderungen werden geteilt …'); await festschreiben(E); }
    if (halt) return;
    await merk.set('basis', { S, vorn: 'fern', K: [...basis.K.filter(x => x !== kopf), kopf].slice(-60) }); blobs.clear();

    // Fehlende Bilder und Tickets holen
    let n = 0, letzt = Date.now(); const zeig = () => { for (const h of hoerer) if (h.c === 'photos' || h.c === 'orte') h.los(); funk?.postMessage(1); };
    const Q = hol.slice(); if (Q.length) setStand('laeuft', `Bild 1 von ${hol.length} wird geladen …`);
    await Promise.all(Array.from({ length: Math.min(4, Q.length) }, async () => {
      for (let q; !halt && !nochmal && (q = Q.shift());) {
        const [a, p] = q, u = await offen(p, await api('/git/blobs/' + baum.get(p), { roh: 1 })), t = new TextDecoder().decode(u.subarray(1, 1 + u[0])), b = u.slice(1 + u[0]).buffer;
        if (!/^image\/[\w.+-]+$|^application\/pdf$/.test(t)) continue;
        await schreibe(['dateien'], z => z.objectStore('dateien').put({ t, b }, a)); if (t.startsWith('image/')) urls.set(a, URL.createObjectURL(new Blob([b], { type: t })));
        setStand('laeuft', `Bild ${++n} von ${hol.length} wird geladen …`); if (Date.now() - letzt > 1500) { letzt = Date.now(); zeig(); }
      }
    }));
    if (n) zeig();
  }
  async function abgleich(hand) {
    if (!zugang || halt) return; if (laeuft) { nochmal = true; return; }
    if (!hand && Date.now() < pause) return;
    laeuft = true; if (hand) setStand('laeuft', 'Wird abgeglichen …');
    const tu = async () => {
      for (let i = 0; i < 6; i++) {
        try { nochmal = false; const e = await runde(); if (e === 'spaeter') { anstossen(6000); break; } if (!nochmal) break; }
        catch (e) { if (e.code !== 'neu' || i === 5) throw e; baum = null; await new Promise(z => setTimeout(z, 400 + Math.random() * 900)); }
      }
      await merk.set('zuletzt', Date.now()); zugang.zuletzt = Date.now(); setStand('ok');
    };
    let ok = false;
    try { await (navigator.locks ? navigator.locks.request('reiseplaner-abgleich', { ifAvailable: !hand }, l => l && tu()) : tu()); ok = true; }
    catch (e) { baum = null; if (e.code === 'netz') setStand('offline'); else if (e.code === 'pause') { setStand('pause'); anstossen(pause - Date.now() + 1000); } else setStand('fehler', e.code ? e.message : 'Der Abgleich hat nicht geklappt.'); if (!e.code) console.error(e); if (typeof hand === 'object') hand.fehler = e; }
    finally { laeuft = false; }
    if (ok && nochmal) anstossen(500); return ok;
  }
  function anstossen(ms = 4000) { if (!zugang) return; clearTimeout(uhr); uhr = setTimeout(() => abgleich(), ms); }
  setInterval(() => { if (document.visibilityState === 'visible') abgleich(); }, 30000);
  document.addEventListener('visibilitychange', () => { if (zugang) abgleich(); }); addEventListener('online', () => abgleich());
  const teilenBereit = bereit.then(async () => { const z = await merk.get('zugang'); if (!z) return; await schluessel(z); z.zuletzt = await merk.get('zuletzt'); zugang = z; document.dispatchEvent(new Event('reiseplaner-stand')); abgleich(); }).catch(() => {});

  /* Oberfläche */
  const ICH = 'reiseplaner-ich', ich = () => { try { return localStorage.getItem(ICH) || ''; } catch { return ''; } };
  const leute = () => { const M = new Map(); for (const [p, d] of docs) if (/^trips\/[^/]+$/.test(p)) for (const x of d.people || []) if (x?.id) { const m = M.get(x.id) || { id: x.id, name: x.name, n: 0 }; m.n++; M.set(x.id, m); } return [...M.values()].sort((a, b) => b.n - a.n); };
  // Fotos ohne Namen auf diesem Handy gehören der Person, die es benutzt
  async function binIch(id) {
    const vorher = ich(); try { localStorage.setItem(ICH, id); } catch {}
    if (!vorher) for (const [p, d] of [...docs]) if (p.startsWith('photos/') && !d.von) await eintrag(p).update({ von: id });
    document.dispatchEvent(new Event('reiseplaner-stand'));
  }
  const vorhin = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'gerade eben' : m < 60 ? `vor ${m} ${m === 1 ? 'Minute' : 'Minuten'}` : m < 1440 ? `vor ${Math.round(m / 60)} ${Math.round(m / 60) === 1 ? 'Stunde' : 'Stunden'}` : 'am ' + new Date(t).toLocaleDateString('de-DE'); };
  function zeigStand() {
    for (const e of document.querySelectorAll('.lstat')) {
      const s = stand, seit = zugang?.zuletzt ? ` Zuletzt abgeglichen: ${vorhin(zugang.zuletzt)}.` : '', bald = zugang?.ablauf && Date.parse(zugang.ablauf) - Date.now() < 21 * 864e5 ? ` Der GitHub-Schlüssel läuft am ${new Date(zugang.ablauf).toLocaleDateString('de-DE')} ab. Erneuert ihn unter „Einstellungen“.` : '';
      const t = (s.art === 'laeuft' ? s.text : s.art === 'fehler' ? s.text + seit : s.art === 'offline' ? 'Keine Verbindung. Änderungen werden nachgeholt, sobald ihr online seid.' + seit : s.art === 'pause' ? 'GitHub bittet um eine kurze Pause. Danach geht es von selbst weiter.' : 'Alles ist geteilt.' + seit) + bald;
      if (e.textContent !== t) e.textContent = t; e.classList.toggle('err', s.art === 'fehler');
    }
  }
  setInterval(zeigStand, 20000);
  addEventListener('DOMContentLoaded', () => { const a = document.getElementById('app'); if (a) new MutationObserver(zeigStand).observe(a, { childList: true }); });
  const teilTafel = leer => zugang ? `<h2>Gemeinsam nutzen</h2><p class="lstat" role="status"></p><div class="foot"><button data-teil="jetzt">Jetzt abgleichen</button><button data-teil="einladen">Zweites Handy einladen</button><button class="bare" data-teil="mehr">Einstellungen</button></div>`
    : leer ? `<h2>Einladung bekommen?</h2><p>Fügt den Einladungscode vom anderen Handy ein. Danach seht ihr beide dieselben Reisen, Fotos und Tickets.</p><div class="foot"><button class="go" data-teil="code">Einladungscode eingeben</button></div>`
    : `<h2>Gemeinsam nutzen</h2><p>Seht auf beiden Handys dieselben Reisen, Fotos, Challenges und Tickets. Was einer einträgt, erscheint beim anderen.</p><div class="foot"><button class="go" data-teil="neu">Gemeinsam nutzen</button><button data-teil="code">Einladungscode eingeben</button></div>`;
  const REPO = /^[\w.-]{1,39}\/[\w.-]{1,100}$/, wirt = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '';
  const wer = () => { const L = leute(); return L.length ? `<label class="f"><span>Wer benutzt dieses Handy?</span><select id="t-ich">${L.map(p => `<option value="${esc(p.id)}"${p.id === ich() ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>` : ''; };
  const TOK = () => 'https://github.com/settings/personal-access-tokens/new?name=Reiseplaner&description=Nur+der+private+Speicher+der+Reiseplaner-App' + (wirt ? '&target_name=' + encodeURIComponent(wirt) : '') + '&expires_in=365&contents=write';
  const beimTun = async (d, b, f) => { const e = d.querySelector('.err'), t = b.textContent; e.textContent = ''; b.disabled = true; b.textContent = 'Wird geprüft …'; try { await f(); } catch (x) { e.textContent = x.code === 'netz' ? 'Keine Verbindung zu GitHub. Prüft das Internet und versucht es noch einmal.' : x.message; b.disabled = false; b.textContent = t; } };
  const tokenOk = t => { if (/^gh[a-z]_/.test(t)) throw Error('Dieser Schlüssel gilt für alle eure Speicher bei GitHub. Erstellt bitte einen, der nur für diesen einen Speicher gilt, über den Link oben.'); if (!/^github_pat_\w{20,}$/.test(t)) throw Error('Das ist kein GitHub-Schlüssel. Er beginnt mit „github_pat_“.'); };
  async function speicherOk(repo, token) { const r = await api('', { repo, token }); if (r.private !== true) throw Error('Dieser Speicher ist öffentlich. Stellt ihn bei GitHub zuerst auf „Private“.'); return r.default_branch || 'main'; }

  function einrichten() {
    const d = dlg(`<h2>Gemeinsam nutzen</h2><p>Eure Daten liegen dann zusätzlich in einem privaten Speicher bei GitHub. Die App verschlüsselt sie vorher, GitHub kann sie nicht lesen. Das müsst ihr nur einmal einrichten.</p>
    <ol class="lol"><li><b>Privaten Speicher anlegen</b><p>Tippt bei GitHub auf „Create repository“. „Private“ muss gewählt sein.</p><p><a class="btn" href="https://github.com/new?name=Reiseplaner-Daten&visibility=private" target="_blank" rel="noopener">Speicher anlegen</a></p></li>
    <li><b>Schlüssel erstellen</b><p>Wählt unter „Repository access“ den Punkt „Only select repositories“ und dort „Reiseplaner-Daten“. Tippt unten auf „Generate token“ und kopiert den Schlüssel.</p><p><a class="btn" href="${esc(TOK())}" target="_blank" rel="noopener">Schlüssel erstellen</a></p></li>
    <li><b>Hier einfügen</b><label class="f"><span>Schlüssel</span><input id="t-tok" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_…"></label><label class="f"><span>Speicher</span><input id="t-repo" autocapitalize="off" autocomplete="off" spellcheck="false" value="${esc(wirt ? wirt + '/Reiseplaner-Daten' : '')}" placeholder="name/Reiseplaner-Daten"></label>${wer()}</li></ol>
    <p class="err" role="alert"></p><div class="foot"><button class="go" data-los>Verbinden</button><button data-zu>Abbrechen</button></div>`);
    d.querySelector('[data-los]').onclick = e => beimTun(d, e.currentTarget, async () => {
      const token = d.querySelector('#t-tok').value.trim(), repo = d.querySelector('#t-repo').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''); tokenOk(token); if (!REPO.test(repo)) throw Error('Der Name des Speichers sieht so aus: name/Reiseplaner-Daten');
      const zweig = await speicherOk(repo, token), z = { repo, token, zweig, key: b64u(crypto.getRandomValues(new Uint8Array(32))) };
      let da = false; try { da = (await api('/git/trees/' + zweig + '?recursive=1', { repo, token })).tree.some(x => x.path === 'pruefung' || /^[sd]\//.test(x.path)); } catch (x) { if (!['neu', 'fehlt'].includes(x.code)) throw x; }
      if (da) throw Error('In diesem Speicher liegen schon geteilte Daten. Nutzt den Einladungscode vom anderen Handy oder legt einen neuen, leeren Speicher an.');
      await schluessel(z);
      try { await api('/contents/pruefung', { repo, token, m: 'PUT', b: { message: 'Start', content: await b64(new Blob([await packe('pruefung', { v: 1 })])) } }); }
      catch (x) { if (x.code === 'neu' || x.code === 'fehlt') throw Error('In diesen Speicher lässt sich nicht schreiben. Prüft beim Schlüssel, ob „Reiseplaner-Daten“ ausgewählt ist und bei „Contents“ „Read and write“ steht.'); throw x; }
      const i = d.querySelector('#t-ich')?.value; if (i) await binIch(i);
      await merk.set('basis', undefined); await merk.set('zugang', z); zugang = z; kopf = ''; baum = null; document.dispatchEvent(new Event('reiseplaner-stand')); d.close(); abgleich(true); einladen(true);
    });
  }
  const einCode = () => 'RP1.' + b64u(new TextEncoder().encode(JSON.stringify({ r: zugang.repo, t: zugang.token, z: zugang.zweig, k: zugang.key })));
  function einladen(frisch) {
    const text = () => `Unser Reiseplaner:\n1. Öffne ${location.origin + location.pathname} in Safari, tippe auf Teilen und dann auf „Zum Home-Bildschirm“.\n2. Öffne die neue App und tippe auf „Einladungscode eingeben“.\n3. Kopiere diese ganze Nachricht und füge sie dort ein.\n\n${einCode()}`;
    const d = dlg(`<h2>${frisch === true ? 'Verbunden. Jetzt das zweite Handy' : 'Zweites Handy einladen'}</h2><p>Schickt die Einladung direkt an die andere Person, zum Beispiel per iMessage oder WhatsApp. Darin stehen auch alle Schritte.</p><p><b>Wer den Code hat, kann alles sehen und ändern, auch Tickets.</b> Löscht die Nachricht deshalb auf beiden Handys, sobald es geklappt hat.</p>${frisch === true ? '<p>Dieses Handy lädt gerade alles hoch. Lasst die App am besten im WLAN offen, bis auf der Startseite ganz unten „Alles ist geteilt“ steht.</p>' : ''}<div class="foot"><button class="go" data-s>Einladung senden</button><button data-k>Kopieren</button><button data-zu>Schließen</button></div>`);
    const kop = async () => { try { await navigator.clipboard.writeText(text()); d.querySelector('[data-k]').textContent = 'Kopiert'; } catch { hinweis('Kopieren nicht möglich', 'Nutzt stattdessen „Einladung senden“.'); } };
    d.querySelector('[data-k]').onclick = kop; d.querySelector('[data-s]').onclick = () => navigator.share ? navigator.share({ text: text() }).catch(() => {}) : kop();
  }
  function eingeben() {
    const d = dlg(`<h2>Einladungscode eingeben</h2><p>Fügt die ganze Nachricht vom anderen Handy hier ein.${docs.size ? ' Was schon auf diesem Handy ist, kommt dazu. Gibt es einen Eintrag auf beiden Handys, gilt der gemeinsame Stand.' : ''}</p><label class="f"><span>Nachricht oder Code</span><textarea id="t-code" rows="5" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea></label><p class="err" role="alert"></p><div class="foot"><button class="go" data-los>Verbinden</button><button data-zu>Abbrechen</button></div>`);
    d.querySelector('[data-los]').onclick = e => beimTun(d, e.currentTarget, async () => {
      const m = d.querySelector('#t-code').value.match(/RP1\.([\w-]{40,})/); if (!m) throw Error('Darin ist kein Einladungscode. Kopiert die ganze Nachricht, der Code beginnt mit „RP1.“.');
      let z; try { const j = JSON.parse(new TextDecoder().decode(vonB64u(m[1]))); z = { repo: j.r, token: j.t, zweig: j.z, key: j.k }; if (!REPO.test(z.repo) || !z.token || !z.zweig || !z.key) throw 0; } catch { throw Error('Der Einladungscode ist unvollständig. Kopiert die ganze Nachricht noch einmal.'); }
      z.zweig = await speicherOk(z.repo, z.token); await schluessel(z);
      await entpacke('pruefung', await api('/git/blobs/' + (await api('/git/trees/' + z.zweig + '?recursive=1', { ...z })).tree.find(x => x.path === 'pruefung')?.sha, { ...z, roh: 1 }));
      await merk.set('basis', undefined); await merk.set('zugang', z); zugang = z; kopf = ''; baum = null; const geladen = new Promise(r => document.addEventListener('reiseplaner-stand', r, { once: true })), h = {};
      d.querySelector('[data-los]').textContent = 'Reisen werden geladen …'; await Promise.race([geladen, abgleich(h)]);
      if (h.fehler) { zugang = null; await merk.set('zugang', undefined); throw h.fehler; }
      document.dispatchEvent(new Event('reiseplaner-stand'));
      if (leute().length) { const p = leute(); d.innerHTML = `<h2>Wer benutzt dieses Handy?</h2><p>Dann steht bei euren Fotos, von wem sie sind.</p><div class="foot">${p.slice(0, 6).map(x => `<button data-p="${esc(x.id)}">${esc(x.name)}</button>`).join('')}</div>`; d.querySelectorAll('[data-p]').forEach(b => b.onclick = async () => { await binIch(b.dataset.p); d.close(); hinweis('Verbunden', 'Die Fotos und Tickets werden im Hintergrund geladen. Lasst die App dafür am besten im WLAN offen.'); }); }
      else { d.close(); hinweis('Verbunden', 'Die beiden Handys gleichen sich ab jetzt ab.'); }
    });
  }
  function mehr() {
    const d = dlg(`<h2>Einstellungen zum Teilen</h2>${wer()}<p class="small mute">Speicher bei GitHub: ${esc(zugang.repo)}</p><label class="f"><span>Neuer GitHub-Schlüssel (nur nötig, wenn der alte abläuft)</span><input id="t-tok" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_…"></label><p class="small mute"><a href="${esc(TOK())}" target="_blank" rel="noopener">Schlüssel bei GitHub erstellen</a>. Danach braucht auch das andere Handy eine neue Einladung.</p><p class="err" role="alert"></p><div class="foot"><button class="go" data-los>Speichern</button><button data-zu>Abbrechen</button><button class="bare" data-ende>Teilen beenden</button></div>`);
    d.querySelector('[data-los]').onclick = e => beimTun(d, e.currentTarget, async () => {
      const t = d.querySelector('#t-tok').value.trim(), i = d.querySelector('#t-ich')?.value; if (t) { tokenOk(t); await speicherOk(zugang.repo, t); const { zuletzt, ablauf, ...z } = { ...zugang, token: t }; await merk.set('zugang', z); zugang = { ...z, zuletzt }; }
      if (i && i !== ich()) await binIch(i); d.close(); abgleich(true);
    });
    d.querySelector('[data-ende]').onclick = e => { const b = e.currentTarget; if (!b.dataset.sicher) { b.dataset.sicher = 1; b.textContent = 'Wirklich beenden?'; d.querySelector('.err').textContent = 'Alles bleibt auf diesem Handy, wird aber nicht mehr abgeglichen. Soll niemand mehr Zugriff haben, löscht zusätzlich den Schlüssel bei GitHub.'; return; }
      (async () => { zugang = null; await merk.set('zugang', undefined); await merk.set('basis', undefined); d.close(); document.dispatchEvent(new Event('reiseplaner-stand')); })(); };
  }
  // Eine eingespielte Sicherung ergänzt den gemeinsamen Stand. Sie löscht nichts auf dem anderen Handy
  async function vorErsetzen() { if (!zugang) return; halt = true; const f = () => merk.set('basis', { S: {}, K: [], vorn: 'lokal' }); await (navigator.locks ? navigator.locks.request('reiseplaner-abgleich', f) : f()); }
  document.addEventListener('click', e => { const b = e.target.closest?.('[data-teil]'); if (b) ({ jetzt: () => abgleich(true), einladen, mehr, code: eingeben, neu: einrichten })[b.dataset.teil]?.(); });

  const eigen = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const tafel = leer => `<section class="ltafel">${eigen ? '' : '<h2>Als App aufs Handy</h2><p>Öffnet diese Seite in Safari, tippt auf Teilen und dann auf „Zum Home-Bildschirm“. Spielt eure Daten erst danach in der App ein, denn sie hat einen eigenen Speicher.</p>'}
  ${teilTafel(leer)}
  <h2>${leer ? 'Sicherung einspielen' : 'Daten sichern'}</h2><p>${leer ? 'Ihr habt schon eine Sicherung? Spielt sie hier ein.' : zugang ? 'Eure Reisen, Fotos und Tickets liegen auf beiden Handys und verschlüsselt im gemeinsamen Speicher. Eine Sicherung lohnt sich trotzdem ab und zu.' : 'Eure Reisen, Fotos und Tickets liegen nur auf diesem Gerät. Sichert sie nach größeren Änderungen.'}</p>
  <div class="foot"><label class="btn">Daten einspielen<input class="vh" type="file" data-lokal="ein"></label>${leer ? '' : '<button data-lokal="sichern">Daten sichern</button>'}</div>
  <h2>App-Version</h2><p>Stand vom 30.12.2026, 10:52 Uhr. Neue Versionen lädt die App beim Öffnen selbst, eure Daten bleiben dabei erhalten.</p><div class="foot"><button data-lokal="neu">Nach Update suchen</button></div></section>`;
  document.addEventListener('click', e => {
    const f = e.target.closest?.('[data-datei]'); if (f) { e.preventDefault(); zeige(f.dataset.datei, f.textContent.trim()); }
    if (e.target.closest?.('[data-lokal=sichern]')) sichern();
  });
  document.addEventListener('change', e => { if (e.target.dataset?.lokal === 'ein' && e.target.files[0]) { const f = e.target.files[0]; e.target.value = ''; einspielen(f); } });

  window.Lokal = { url: id => urls.get(id) || '', tafel, abgleich };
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
