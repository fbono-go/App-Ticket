/* ═══════════════════════════════════════════════════════════
   GO Mantenimiento · Fotos en comentarios del ticket (COM-v1)
   Un solo módulo para oficial.html y proveedor.html.
     ComentarioUI.montar(idContenedor)  → botones "Sacar foto" / "Galería" + vista previa
     ComentarioUI.adjuntos()            → [{filename, data, 'mime-type'}] listo para Zammad
     ComentarioUI.cantidad()            → fotos elegidas
     ComentarioUI.limpiar()             → borra la selección
     ComentarioUI.fotosDelTicket(t, apiGet, proxy) → URLs de TODAS las fotos del ticket
   Las fotos viajan dentro del artículo (POST /api/v1/ticket_articles), por el
   catch-all del proxy con el token del usuario: no hace falta nada nuevo en el server.
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const MAX_FOTOS = 3;
  const MAX_DIM = 1600, CALIDAD = 0.7;   // ~250 KB por foto: 3 fotos entran holgadas en el límite de 12 MB
  const MAX_ARTICULOS = 25;              // tope de artículos a revisar por ticket (los más recientes + el original)

  let fotos = [];       // [{data, preview}]
  let cont = null;

  const css = document.createElement('style');
  css.textContent =
    '.cm-bts{display:flex;gap:8px;margin-top:8px;}' +
    '.cm-bts .bs{flex:1;padding:10px;font-size:13px;}' +
    '.cm-prev{display:flex;gap:8px;flex-wrap:wrap;}' +
    '.cm-prev:not(:empty){margin-top:8px;}' +
    '.cm-ft{position:relative;}' +
    '.cm-ft img{width:64px;height:64px;object-fit:cover;border-radius:8px;border:1px solid var(--border);display:block;}' +
    '.cm-x{position:absolute;top:-6px;right:-6px;background:#B91C1C;color:#fff;width:20px;height:20px;border-radius:50%;' +
    'font-size:15px;line-height:19px;text-align:center;cursor:pointer;font-weight:700;}';
  document.head.appendChild(css);

  function comprimir(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let w = img.width, h = img.height;
        const k = Math.min(1, MAX_DIM / Math.max(w, h));
        w = Math.round(w * k); h = Math.round(h * k);
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        const durl = cv.toDataURL('image/jpeg', CALIDAD);
        resolve({ data: durl.slice(durl.indexOf(',') + 1), preview: durl });
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('imagen inválida')); };
      img.src = url;
    });
  }

  function pintar() {
    const prev = cont && cont.querySelector('.cm-prev');
    if (!prev) return;
    prev.innerHTML = '';
    fotos.forEach((f, i) => {
      const w = document.createElement('span');
      w.className = 'cm-ft';
      const im = document.createElement('img');
      im.src = f.preview; im.alt = 'Foto ' + (i + 1);
      const x = document.createElement('span');
      x.className = 'cm-x'; x.textContent = '×';
      x.onclick = () => { fotos.splice(i, 1); pintar(); };
      w.appendChild(im); w.appendChild(x);
      prev.appendChild(w);
    });
    cont.querySelectorAll('.cm-bts .bs').forEach(b => { b.disabled = fotos.length >= MAX_FOTOS; });
  }

  async function elegir(input) {
    const archivos = Array.from(input.files || []);
    input.value = '';
    for (const f of archivos) {
      if (fotos.length >= MAX_FOTOS) { alert('Máximo ' + MAX_FOTOS + ' fotos por comentario.'); break; }
      try { fotos.push(await comprimir(f)); }
      catch (e) { console.warn('foto', e.message); }
    }
    pintar();
  }

  function montar(id) {
    cont = document.getElementById(id);
    if (!cont) return;
    cont.innerHTML =
      '<div class="cm-bts">' +
        '<button type="button" class="bs" data-k="cam"><i class="ti ti-camera" style="margin-right:5px;"></i>Sacar foto</button>' +
        '<button type="button" class="bs" data-k="gal"><i class="ti ti-photo" style="margin-right:5px;"></i>Galería</button>' +
      '</div>' +
      '<input type="file" accept="image/*" capture="environment" data-k="cam" style="display:none;"/>' +
      '<input type="file" accept="image/*" multiple data-k="gal" style="display:none;"/>' +
      '<div class="cm-prev"></div>';
    cont.querySelectorAll('button[data-k]').forEach(b => {
      b.onclick = () => cont.querySelector('input[data-k="' + b.dataset.k + '"]').click();
    });
    cont.querySelectorAll('input[type=file]').forEach(i => { i.onchange = () => elegir(i); });
    pintar();
  }

  function adjuntos() {
    const sello = Date.now();
    return fotos.map((f, i) => ({ filename: 'foto_' + sello + '_' + (i + 1) + '.jpg', data: f.data, 'mime-type': 'image/jpeg' }));
  }

  function limpiar() { fotos = []; pintar(); }

  /* Fotos de todos los artículos del ticket (el original y los comentarios).
     Cada GET /ticket_articles/:id se permite sin token, así que funciona igual
     para quien todavía no cargó el suyo. Se piden en paralelo. */
  async function fotosDelTicket(t, apiGet, proxy) {
    const ids = (Array.isArray(t.article_ids) ? t.article_ids.slice() : []).sort((a, b) => a - b);
    if (!ids.length) return [];
    const elegidos = ids.length > MAX_ARTICULOS ? [ids[0]].concat(ids.slice(-(MAX_ARTICULOS - 1))) : ids;
    const arts = await Promise.all(elegidos.map(id => apiGet('/ticket_articles/' + id).catch(() => null)));
    const urls = [];
    arts.forEach((a, k) => {
      if (!a || !Array.isArray(a.attachments)) return;
      a.attachments.forEach(at => {
        const ct = (at.preferences && (at.preferences['Content-Type'] || at.preferences['Mime-Type'])) || '';
        const esImg = /^image\//i.test(ct) || /\.(jpe?g|png|webp|gif|heic)$/i.test(at.filename || '');
        const size = parseInt(at.size || 0, 10);
        if (esImg && (!size || size > 4000))   // descarta logos/firmas embebidas
          urls.push(proxy + '/api/adjunto/' + t.id + '/' + elegidos[k] + '/' + at.id);
      });
    });
    return urls;
  }

  window.ComentarioUI = { montar, adjuntos, cantidad: () => fotos.length, limpiar, fotosDelTicket };
})();
