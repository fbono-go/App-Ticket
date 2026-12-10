/* ═══════════════════════════════════════════════════════════
   GO Mantenimiento · Visor de tickets CERRADOS + buscador por número (CERR-v2)
   Un solo módulo para todas las apps. Cada app lo abre con su contexto:
     Supervisor  → Cerrados.abrir({proxy, sector_id, titulo})  todo el sector,
                   con filtro "Cerrado por" (oficiales y proveedores).
     Oficial / Proveedor / Coordinador
                 → Cerrados.abrir({proxy, owner_id, titulo})   solo los suyos.
   Endpoints del proxy:
     GET /api/cerrados?sector_id|owner_id&dias=N  → lista liviana
     GET /api/cerrado/:id                         → descripción, notas, fotos
     GET /api/buscar-ticket?numero=N              → un ticket en cualquier estado
   Buscador: Cerrados.buscar({proxy}) — solo lectura, cualquier sector.
   Usa las clases del anfitrión (.screen, .ph-row, .back, .frow, .fbtn,
   .dcard, .ddesc, .badge) y agrega las suyas con prefijo cz- .
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const PERIODOS = [[7, '7 días'], [30, '30 días'], [90, '90 días'], [365, '1 año']];
  const POR_PAGINA = 60;
  const CACHE_MS = 3 * 60 * 1000;
  const ESTADO = { 1: ['Nuevo', 'blue'], 2: ['Abierto', 'amber'], 4: ['Cerrado', 'green'] };
  const PRIO = { 5: ['Vital', 'b-vital'], 2: ['Alta', 'b-alta'], 6: ['Media', 'b-media'], 7: ['Baja', 'b-baja'] };

  const st = {
    ctx: null, dias: 30, lista: [], quien: 'todos', q: '', mostrados: POR_PAGINA,
    ctrl: null, listas: new Map(), detalles: new Map(), activo: null, nombres: null, proxy: ''
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fecha(f) {
    const d = new Date(f);
    if (!f || isNaN(d)) return '—';
    return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: '2-digit' }) + ' ' +
           d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  }
  function resolucionMs(t) {
    const ms = new Date(t.close_at) - new Date(t.created_at);
    return isNaN(ms) || ms < 0 ? null : ms;
  }
  function duracion(ms) {
    if (ms == null) return '—';
    const min = Math.round(ms / 60000);
    if (min < 60) return min + ' min';
    const h = Math.floor(min / 60);
    if (h < 24) return h + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
    const d = Math.floor(h / 24);
    return d + (d === 1 ? ' día' : ' días') + (h % 24 ? ' ' + (h % 24) + ' h' : '');
  }

  /* ── Nombres de institución y categoría (data.json, una vez) ── */
  function cargarNombres() {
    if (st.nombres) return st.nombres;
    st.nombres = fetch('./data.json').then((r) => r.ok ? r.json() : {}).then((d) => {
      const m = { inst: {}, cat: {}, sub: {} };
      (d.instituciones || []).forEach((i) => { m.inst[i.v] = i.t; });
      Object.values(d.categorias_por_area || {}).forEach((a) => (a || []).forEach((c) => { m.cat[c.v] = c.t; }));
      Object.values(d.subcategorias_por_categoria || {}).forEach((a) => (a || []).forEach((s) => { m.sub[s.v] = s.t; }));
      return m;
    }).catch(() => ({ inst: {}, cat: {}, sub: {} }));
    return st.nombres;
  }
  // Se completa una vez por ticket: así el buscador y la tarjeta no recalculan.
  function enriquecer(lista, m) {
    lista.forEach((t) => {
      t._inst = m.inst[t.facility] || '';
      t._cat = [m.cat[t.category], m.sub[t.subcategory]].filter(Boolean).join(' · ');
      t._res = resolucionMs(t);
      t._busca = [t.number, t.title, t.owner_name, t.customer_name, t._inst, t._cat].join(' ').toLowerCase();
    });
  }

  /* ── Estilos y pantallas (se crean la primera vez) ─────────── */
  const CSS = `
.cz-ctl{padding:0 16px 10px;}
.cz-buscar{display:flex;align-items:center;gap:8px;background:var(--surface);border:0.5px solid var(--border);
  border-radius:var(--r-sm,10px);padding:9px 12px;}
.cz-buscar i{color:var(--text3);font-size:16px;}
.cz-buscar input{flex:1;border:none;background:none;outline:none;font:inherit;font-size:14px;color:var(--text);min-width:0;}
.cz-stats{display:flex;gap:8px;padding:0 16px 12px;}
.cz-stat{flex:1;background:var(--surface);border:0.5px solid var(--border);border-radius:var(--r-sm,10px);padding:10px 12px;}
.cz-stat b{display:block;font-size:20px;letter-spacing:-0.3px;color:var(--green);}
.cz-stat span{font-size:11px;color:var(--text2);}
.cz-lbl{font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:0.07em;padding:0 16px 6px;}
.cz-tk{background:var(--surface);border:0.5px solid var(--border);border-radius:var(--r);padding:12px 14px;margin-bottom:8px;cursor:pointer;}
.cz-tk:active{transform:scale(0.98);}
.cz-top{display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:4px;}
.cz-num{font-size:11px;color:var(--text3);font-weight:600;}
.cz-tit{font-size:14px;font-weight:600;line-height:1.4;margin-bottom:6px;}
.cz-meta{font-size:12px;color:var(--text2);line-height:1.5;}
.cz-ok{color:var(--green);font-weight:600;}
.cz-msg{text-align:center;color:var(--text2);font-size:13px;padding:36px 16px;line-height:1.6;}
.cz-msg i{display:block;font-size:30px;color:var(--text3);margin-bottom:8px;}
.cz-mas{width:100%;margin:4px 0 16px;padding:11px;border-radius:var(--r-sm,10px);border:0.5px solid var(--border);
  background:var(--surface);color:var(--text);font:inherit;font-size:13px;font-weight:600;cursor:pointer;}
.cz-nota{border-top:0.5px solid var(--border);padding:10px 0;}
.cz-nota:first-child{border-top:none;padding-top:0;}
.cz-nota-h{font-size:11px;color:var(--text3);font-weight:600;margin-bottom:4px;}
.cz-nota-t{font-size:13px;color:var(--text);white-space:pre-wrap;word-break:break-word;}
.cz-fotos{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;}
.cz-fotos img{width:96px;height:96px;object-fit:cover;border-radius:10px;border:0.5px solid var(--border);cursor:pointer;background:var(--surface2);}
.cz-lb{position:fixed;inset:0;background:rgba(0,0,0,0.92);z-index:500;display:none;align-items:center;justify-content:center;}
.cz-lb.on{display:flex;}
.cz-lb img{max-width:96%;max-height:90%;border-radius:8px;}
.cz-spin{animation:cz-gira 0.8s linear infinite;display:inline-block;}
@keyframes cz-gira{to{transform:rotate(360deg);}}`;

  function montar() {
    if ($('s-cerr')) return;
    const css = document.createElement('style');
    css.textContent = CSS;
    document.head.appendChild(css);

    const cont = document.querySelector('.screen').parentNode;
    const lista = document.createElement('div');
    lista.className = 'screen';
    lista.id = 's-cerr';
    lista.innerHTML = `
      <div class="ph-row">
        <button class="back" onclick="history.back()" aria-label="Volver"><i class="ti ti-arrow-left"></i></button>
        <div style="flex:1;min-width:0;"><div class="pt" style="font-size:18px;">Tickets cerrados</div><div class="ps" id="cz-sub">—</div></div>
        <button class="back" id="cz-ref" aria-label="Actualizar"><i class="ti ti-refresh"></i></button>
      </div>
      <div class="frow" id="cz-per">${PERIODOS.map(([d, t]) => `<button class="fbtn" data-d="${d}">${t}</button>`).join('')}</div>
      <div class="cz-ctl"><div class="cz-buscar"><i class="ti ti-search"></i>
        <input id="cz-q" type="search" placeholder="Buscar por número, título, lugar…" autocomplete="off"/></div></div>
      <div id="cz-stats"></div>
      <div id="cz-quien-w" style="display:none;"><div class="cz-lbl">Cerrado por</div><div class="frow" id="cz-quien"></div></div>
      <div id="cz-list" class="tklist"></div>`;
    cont.appendChild(lista);

    const det = document.createElement('div');
    det.className = 'screen';
    det.id = 's-cerr-det';
    det.innerHTML = `
      <div class="ph-row">
        <button class="back" onclick="history.back()" aria-label="Volver"><i class="ti ti-arrow-left"></i></button>
        <div class="pt" style="font-size:18px;">Detalle del ticket</div>
      </div>
      <div style="padding:0 16px 16px;" id="cz-det"></div>`;
    cont.appendChild(det);

    const bus = document.createElement('div');
    bus.className = 'screen';
    bus.id = 's-buscar';
    bus.innerHTML = `
      <div class="ph-row">
        <button class="back" onclick="history.back()" aria-label="Volver"><i class="ti ti-arrow-left"></i></button>
        <div><div class="pt" style="font-size:18px;">Buscar ticket</div><div class="ps">Por número, en cualquier estado</div></div>
      </div>
      <form class="cz-ctl" id="cz-bform" style="display:flex;gap:8px;">
        <div class="cz-buscar" style="flex:1;"><i class="ti ti-hash"></i>
          <input id="cz-bnum" inputmode="numeric" autocomplete="off" placeholder="Número de ticket"/></div>
        <button class="fbtn active" type="submit" style="padding:0 18px;font-size:14px;">Buscar</button>
      </form>
      <div id="cz-bres"></div>`;
    cont.appendChild(bus);

    const lb = document.createElement('div');
    lb.className = 'cz-lb';
    lb.id = 'cz-lb';
    lb.innerHTML = '<img alt="Foto del ticket"/>';
    lb.onclick = () => { lb.classList.remove('on'); lb.firstChild.src = ''; };
    document.body.appendChild(lb);

    $('cz-per').onclick = (e) => {
      const b = e.target.closest('.fbtn');
      if (b && +b.dataset.d !== st.dias) { st.dias = +b.dataset.d; cargar(false); }
    };
    $('cz-quien').onclick = (e) => {
      const b = e.target.closest('.fbtn');
      if (b) { st.quien = b.dataset.q; st.mostrados = POR_PAGINA; pintar(); }
    };
    $('cz-ref').onclick = () => cargar(true);
    $('cz-bform').onsubmit = (e) => { e.preventDefault(); buscarNumero(); };
    let tq = 0;
    $('cz-q').oninput = (e) => {
      clearTimeout(tq);
      tq = setTimeout(() => { st.q = e.target.value.trim().toLowerCase(); st.mostrados = POR_PAGINA; pintar(); }, 150);
    };
    $('cz-list').onclick = (e) => {
      if (e.target.closest('.cz-mas')) { st.mostrados += POR_PAGINA; pintar(); return; }
      const c = e.target.closest('.cz-tk');
      if (c) abrirDetalle(st.lista.find((x) => x.id === +c.dataset.id));
    };
    $('cz-det').onclick = (e) => {
      const img = e.target.closest('.cz-fotos img');
      if (img) { lb.firstChild.src = img.src; lb.classList.add('on'); }
    };
  }

  function mostrar(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    const el = $(id);
    el.classList.add('active');
    el.scrollTop = 0;
    history.pushState({ screen: id }, '');
  }

  /* ── Lista ─────────────────────────────────────────────────── */
  const esSector = () => !!st.ctx.sector_id;
  const claveLista = () => (esSector() ? 's' + st.ctx.sector_id : 'o' + st.ctx.owner_id) + ':' + st.dias;

  async function cargar(forzar) {
    const clave = claveLista();
    st.quien = 'todos';
    st.mostrados = POR_PAGINA;
    document.querySelectorAll('#cz-per .fbtn').forEach((b) => b.classList.toggle('active', +b.dataset.d === st.dias));

    const enCache = st.listas.get(clave);
    if (!forzar && enCache && Date.now() - enCache.t < CACHE_MS) { st.lista = enCache.lista; pintar(); return; }

    if (st.ctrl) st.ctrl.abort();
    const ctrl = st.ctrl = new AbortController();
    st.lista = [];
    $('cz-stats').innerHTML = '';
    $('cz-quien-w').style.display = 'none';
    $('cz-sub').textContent = 'Cargando…';
    $('cz-list').innerHTML = '<div class="cz-msg"><i class="ti ti-loader-2 cz-spin"></i>Buscando tickets cerrados…<br>La primera vez puede tardar unos segundos.</div>';

    try {
      const q = esSector() ? 'sector_id=' + st.ctx.sector_id : 'owner_id=' + st.ctx.owner_id;
      const [r, m] = await Promise.all([
        fetch(st.ctx.proxy + '/api/cerrados?' + q + '&dias=' + st.dias, { signal: ctrl.signal }),
        cargarNombres()
      ]);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (ctrl !== st.ctrl) return;              // llegó tarde: ya se pidió otro período
      enriquecer(d.tickets, m);
      st.lista = d.tickets;
      st.listas.set(clave, { t: Date.now(), lista: st.lista });
      pintar();
    } catch (e) {
      if (e.name === 'AbortError') return;
      $('cz-sub').textContent = 'Sin datos';
      $('cz-list').innerHTML = '<div class="cz-msg"><i class="ti ti-wifi-off"></i>No se pudieron traer los cerrados (' +
        esc(e.message) + ').<br>Tocá <i class="ti ti-refresh" style="display:inline;font-size:13px;"></i> para reintentar.</div>';
    }
  }

  function pintar() {
    const todos = st.lista;
    const periodo = PERIODOS.find((p) => p[0] === st.dias)[1];
    $('cz-sub').textContent = (st.ctx.titulo ? st.ctx.titulo + ' · ' : '') + 'últimos ' + periodo;

    // Chips "Cerrado por": solo en la vista de sector, ordenados por cantidad.
    if (esSector() && todos.length) {
      const cuenta = new Map();
      todos.forEach((t) => cuenta.set(t.owner_id, (cuenta.get(t.owner_id) || 0) + 1));
      const nombre = new Map(todos.map((t) => [t.owner_id, t.owner_name]));
      const chips = [...cuenta].sort((a, b) => b[1] - a[1]);
      $('cz-quien').innerHTML = `<button class="fbtn${st.quien === 'todos' ? ' active' : ''}" data-q="todos">Todos (${todos.length})</button>` +
        chips.map(([id, n]) => `<button class="fbtn${st.quien === String(id) ? ' active' : ''}" data-q="${id}">${esc(nombre.get(id))} (${n})</button>`).join('');
      $('cz-quien-w').style.display = '';
    } else {
      $('cz-quien-w').style.display = 'none';
    }

    const vis = todos.filter((t) =>
      (st.quien === 'todos' || String(t.owner_id) === st.quien) && (!st.q || t._busca.includes(st.q)));

    // Resolución típica = mediana: un ticket olvidado tres meses no la distorsiona.
    const tiempos = vis.map((t) => t._res).filter((x) => x != null).sort((a, b) => a - b);
    const mediana = tiempos.length ? tiempos[Math.floor(tiempos.length / 2)] : null;
    $('cz-stats').innerHTML = todos.length ? `<div class="cz-stats">
      <div class="cz-stat"><b>${vis.length}</b><span>cerrados${vis.length !== todos.length ? ' (filtrados)' : ''}</span></div>
      <div class="cz-stat"><b style="color:var(--text);">${duracion(mediana)}</b><span>resolución típica</span></div></div>` : '';

    if (!vis.length) {
      $('cz-list').innerHTML = '<div class="cz-msg"><i class="ti ti-archive"></i>' +
        (todos.length ? 'Ningún cerrado coincide con la búsqueda.' : 'No hay tickets cerrados en este período.') + '</div>';
      return;
    }
    const verQuien = esSector() && st.quien === 'todos';
    const html = vis.slice(0, st.mostrados).map((t) => {
      const p = PRIO[t.priority_id] || PRIO[6];
      return `<div class="cz-tk" data-id="${t.id}">
        <div class="cz-top"><span class="cz-num">#${esc(t.number)}</span><span class="badge ${p[1]}">${p[0]}</span></div>
        <div class="cz-tit">${esc(t.title || 'Sin título')}</div>
        <div class="cz-meta">${t._inst ? esc(t._inst) + '<br>' : ''}<i class="ti ti-circle-check cz-ok"></i> ${fecha(t.close_at)}` +
        `${verQuien ? ' · ' + esc(t.owner_name) : ''} · en ${duracion(t._res)}</div></div>`;
    }).join('');
    const resto = vis.length - st.mostrados;
    $('cz-list').innerHTML = html + (resto > 0 ? `<button class="cz-mas">Mostrar ${Math.min(resto, POR_PAGINA)} más (quedan ${resto})</button>` : '');
  }

  /* ── Detalle ───────────────────────────────────────────────── */
  function fila(icono, etiqueta, valor) {
    return valor ? `<div class="drow"><span class="dlbl"><i class="ti ti-${icono}"></i>${etiqueta}</span><span class="dval">${esc(valor)}</span></div>` : '';
  }

  function abrirDetalle(t) {
    if (!t) return;
    st.activo = t.id;
    const p = PRIO[t.priority_id] || PRIO[6];
    const cerrado = t.state_id === undefined || t.state_id === 4;   // la lista de cerrados no trae estado
    const e = ESTADO[cerrado ? 4 : t.state_id] || ['Otro estado', 'text3'];
    $('cz-det').innerHTML = `
      <div class="cz-num" style="margin-bottom:4px;">#${esc(t.number)}</div>
      <div style="font-size:18px;font-weight:700;line-height:1.4;margin-bottom:10px;">${esc(t.title || 'Sin título')}</div>
      <div style="display:flex;gap:8px;margin-bottom:14px;"><span class="badge ${p[1]}">${p[0]}</span>
        <span class="badge" style="background:var(--${e[1]}-bg,var(--surface2));color:var(--${e[1]});">${e[0]}</span></div>
      <div class="dcard">
        ${fila('building', 'Institución', t._inst)}
        <div id="cz-lugar"></div>
        ${fila('tag', 'Categoría', t._cat)}
        ${fila('user', 'Solicitante', t.customer_name)}
        ${fila('user-check', cerrado ? 'Cerrado por' : 'Asignado a', t.owner_name)}
        ${fila('calendar', 'Creado', fecha(t.created_at))}
        ${cerrado ? fila('circle-check', 'Cerrado', fecha(t.close_at)) + fila('hourglass', 'Resolución', duracion(t._res)) : ''}
      </div>
      <div id="cz-extra"><div class="cz-msg" style="padding:16px;"><i class="ti ti-loader-2 cz-spin"></i>Cargando descripción y notas…</div></div>`;
    mostrar('s-cerr-det');
    cargarDetalle(t);
  }

  async function cargarDetalle(t) {
    let d = st.detalles.get(t.id);
    if (!d) {
      try {
        const r = await fetch(st.proxy + '/api/cerrado/' + t.id);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        d = await r.json();
        st.detalles.set(t.id, d);
      } catch (e) {
        if (st.activo === t.id) $('cz-extra').innerHTML = '<div class="cz-msg" style="padding:16px;">No se pudo cargar el detalle (' + esc(e.message) + ').</div>';
        return;
      }
    }
    if (st.activo !== t.id) return;               // el usuario ya abrió otro
    const cerrado = t.state_id === undefined || t.state_id === 4;
    $('cz-lugar').innerHTML = fila('map-pin', 'Lugar', d.place) + fila('map-pin-filled', 'Detalle del lugar', d.place_detail) + fila('stairs', 'Piso', d.floor);
    // Sin espacios entre etiquetas: .ddesc puede venir con white-space:pre-* del anfitrión.
    const notas = d.notas.map((n) => '<div class="cz-nota"><div class="cz-nota-h">' + esc(n.autor || 'Nota') + ' · ' +
      fecha(n.fecha) + '</div><div class="cz-nota-t">' + esc(n.texto) + '</div></div>').join('');
    $('cz-extra').innerHTML =
      `<div class="ddesc"><div class="ddesc-title">Descripción del evento</div><div style="white-space:pre-wrap;">${esc(d.descripcion || 'Sin descripción')}</div></div>` +
      `<div class="ddesc"><div class="ddesc-title">${cerrado ? 'Notas y cierre' : 'Notas'}</div><div>${notas ||
        '<span style="color:var(--text3);">' + (cerrado ? 'El ticket se cerró sin nota.' : 'Todavía no tiene notas.') + '</span>'}</div></div>` +
      (d.fotos.length ? '<div class="cz-fotos">' + d.fotos.map((u) =>
        `<img src="${esc(st.proxy + u)}" loading="lazy" alt="Foto del ticket" onerror="this.remove()"/>`).join('') + '</div>' : '');
  }

  /* ── Buscador por número ───────────────────────────────────── */
  async function buscarNumero() {
    const num = $('cz-bnum').value.replace(/\D/g, '');
    const out = $('cz-bres');
    if (!num) { out.innerHTML = '<div class="cz-msg">Escribí el número del ticket.</div>'; return; }
    out.innerHTML = '<div class="cz-msg"><i class="ti ti-loader-2 cz-spin"></i>Buscando #' + num + '…</div>';
    try {
      const [r, m] = await Promise.all([fetch(st.proxy + '/api/buscar-ticket?numero=' + num), cargarNombres()]);
      if (r.status === 404) { out.innerHTML = '<div class="cz-msg"><i class="ti ti-file-unknown"></i>No existe el ticket #' + num + '.</div>'; return; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      enriquecer([d.ticket], m);
      st.detalles.set(d.ticket.id, d.detalle);
      out.innerHTML = '';
      abrirDetalle(d.ticket);
    } catch (e) {
      out.innerHTML = '<div class="cz-msg"><i class="ti ti-wifi-off"></i>No se pudo buscar (' + esc(e.message) + '). Probá de nuevo.</div>';
    }
  }

  /* ── Entrada pública ───────────────────────────────────────── */
  window.Cerrados = {
    abrir(ctx) {
      if (!ctx || !ctx.proxy || !(ctx.sector_id || ctx.owner_id)) {
        alert('Primero elegí quién sos en Config para ver tus tickets cerrados.');
        return;
      }
      montar();
      st.proxy = ctx.proxy;
      const cambio = !st.ctx || st.ctx.sector_id !== ctx.sector_id || st.ctx.owner_id !== ctx.owner_id;
      st.ctx = ctx;
      if (cambio) { st.q = ''; $('cz-q').value = ''; }
      mostrar('s-cerr');
      cargar(false);
    },
    buscar(ctx) {
      montar();
      st.proxy = (ctx && ctx.proxy) || st.proxy;
      $('cz-bres').innerHTML = '';
      mostrar('s-buscar');
      setTimeout(() => { $('cz-bnum').value = ''; $('cz-bnum').focus(); }, 50);
    }
  };
})();
