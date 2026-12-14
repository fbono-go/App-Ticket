/* ═══════════════════════════════════════════════════════════
   GO Mantenimiento · Filtros de columna estilo Excel
   Convierte los encabezados de una <table> en botones: cada uno abre un menú
   con ordenar A→Z / Z→A, un buscador y casillas con los valores de la columna.

   Uso:  FiltroTabla.activar(tablaElement, 'clave')
   - La clave guarda los filtros en memoria: si la tabla se vuelve a dibujar
     (refresco, cambio de pestaña) los filtros se mantienen.
   - <th data-nofiltro> deja esa columna sin menú (p. ej. botones de acción).
   - En una celda, data-v es el valor que se usa para filtrar (si no, el texto)
     y data-s el que se usa para ordenar (si no, data-v). Sirve para que
     "Vence en 3 d." se filtre como "Vence en 7 días" y se ordene por días.
   Trabaja sobre el DOM ya dibujado: no sabe nada de tickets ni de equipos.
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const estado = {};          // clave -> { filtros: {col: Set}, orden: {col, dir} | null }
  let menu = null;            // menú abierto (uno solo a la vez)

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const VACIO = '(vacías)';

  const valor = (tr, i) => {
    const td = tr.cells[i];
    if (!td) return VACIO;
    const v = td.dataset.v != null ? td.dataset.v : td.textContent.trim();
    return v === '' || v === '—' ? VACIO : v;
  };
  const clave = (tr, i) => {
    const td = tr.cells[i];
    return td && td.dataset.s != null ? td.dataset.s : valor(tr, i);
  };
  const comparar = (a, b) => {
    const na = Number(a), nb = Number(b);
    if (a !== '' && b !== '' && !isNaN(na) && !isNaN(nb)) return na - nb;
    return String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' });
  };
  const filas = (tabla) => [...tabla.tBodies[0].rows].filter((r) => !r.classList.contains('ft-vacio'));

  function activar(tabla, k) {
    if (!tabla || !tabla.tHead || !tabla.tBodies[0]) return;
    cerrar();
    const st = estado[k] || (estado[k] = { filtros: {}, orden: null });
    tabla.dataset.ftClave = k;
    [...tabla.tHead.rows[0].cells].forEach((th, i) => {
      if (th.hasAttribute('data-nofiltro')) return;
      const txt = th.textContent.trim();
      th.innerHTML = `<button type="button" class="ft-btn" aria-haspopup="true"
        aria-label="Filtrar u ordenar por ${esc(txt)}"><span>${esc(txt)}</span>
        <i class="ti ti-chevron-down ft-ic"></i></button>`;
      th.firstChild.onclick = (e) => { e.stopPropagation(); abrir(tabla, i, th); };
    });
    // Un filtro sobre una columna que ya no existe (otra tabla con la misma clave) se descarta.
    const nCols = tabla.tHead.rows[0].cells.length;
    Object.keys(st.filtros).forEach((c) => { if (+c >= nCols) delete st.filtros[c]; });
    aplicar(tabla);
  }

  function aplicar(tabla) {
    const st = estado[tabla.dataset.ftClave];
    const body = tabla.tBodies[0];
    const rs = filas(tabla);
    const cols = Object.keys(st.filtros);
    let visibles = 0;
    rs.forEach((tr) => {
      const ok = cols.every((c) => st.filtros[c].has(valor(tr, +c)));
      tr.style.display = ok ? '' : 'none';
      if (ok) visibles++;
    });
    if (st.orden) {
      const { col, dir } = st.orden;
      rs.slice().sort((a, b) => comparar(clave(a, col), clave(b, col)) * dir)
        .forEach((r) => body.appendChild(r));
    }
    let vacio = body.querySelector('.ft-vacio');
    if (!visibles && rs.length) {
      if (!vacio) {
        vacio = document.createElement('tr');
        vacio.className = 'ft-vacio';
        vacio.innerHTML = `<td colspan="${tabla.tHead.rows[0].cells.length}">
          Ninguna fila con estos filtros. <button type="button" class="ft-link">Quitar filtros</button></td>`;
        vacio.querySelector('button').onclick = () => { st.filtros = {}; aplicar(tabla); };
      }
      body.appendChild(vacio);
    } else if (vacio) vacio.remove();
    [...tabla.tHead.rows[0].cells].forEach((th, i) => {
      th.classList.toggle('ft-on', !!st.filtros[i]);
      const ic = th.querySelector('.ft-ic');
      if (!ic) return;
      const ord = st.orden && st.orden.col === i ? st.orden.dir : 0;
      ic.className = 'ti ft-ic ' + (st.filtros[i] ? 'ti-filter-filled' :
        ord === 1 ? 'ti-sort-ascending' : ord === -1 ? 'ti-sort-descending' : 'ti-chevron-down');
    });
  }

  function abrir(tabla, col, th) {
    const yaAbierto = menu && menu._col === col && menu._tabla === tabla;
    cerrar();
    if (yaAbierto) return;
    const st = estado[tabla.dataset.ftClave];

    // Como en Excel: las opciones salen de las filas que dejan pasar los OTROS filtros.
    const otros = Object.keys(st.filtros).filter((c) => +c !== col);
    const cuenta = new Map();
    filas(tabla).forEach((tr) => {
      if (!otros.every((c) => st.filtros[c].has(valor(tr, +c)))) return;
      const v = valor(tr, col);
      cuenta.set(v, (cuenta.get(v) || 0) + 1);
    });
    const valores = [...cuenta.keys()].sort(comparar);
    const marcados = new Set(st.filtros[col] ? valores.filter((v) => st.filtros[col].has(v)) : valores);

    menu = document.createElement('div');
    menu.className = 'ft-menu';
    menu._col = col; menu._tabla = tabla;
    menu.setAttribute('role', 'dialog');
    menu.innerHTML = `
      <button type="button" class="ft-op" data-o="1"><i class="ti ti-sort-ascending"></i> Ordenar de A a Z</button>
      <button type="button" class="ft-op" data-o="-1"><i class="ti ti-sort-descending"></i> Ordenar de Z a A</button>
      <div class="ft-sep"></div>
      <input type="text" class="ft-buscar" placeholder="Buscar…" aria-label="Buscar valor">
      <label class="ft-it ft-todos"><input type="checkbox"> <span>(Seleccionar todo)</span></label>
      <div class="ft-lista">${valores.map((v, i) => `
        <label class="ft-it" data-txt="${esc(v.toLowerCase())}"><input type="checkbox" data-i="${i}"
          ${marcados.has(v) ? 'checked' : ''}> <span>${esc(v)}</span><em>${cuenta.get(v)}</em></label>`).join('')}
      </div>
      <div class="ft-pie">
        <button type="button" class="ft-limpiar">Quitar filtro</button>
        <button type="button" class="ft-ok">Aceptar</button>
      </div>`;
    document.body.appendChild(menu);

    const r = th.getBoundingClientRect();
    const w = 260;
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    menu.style.top = Math.min(r.bottom + 4, window.innerHeight - 120) + 'px';
    menu.style.maxHeight = (window.innerHeight - Math.min(r.bottom + 4, window.innerHeight - 120) - 12) + 'px';

    const checks = [...menu.querySelectorAll('.ft-lista input')];
    const todos = menu.querySelector('.ft-todos input');
    const visiblesChecks = () => checks.filter((c) => c.closest('.ft-it').style.display !== 'none');
    const syncTodos = () => {
      const vs = visiblesChecks();
      const n = vs.filter((c) => c.checked).length;
      todos.checked = vs.length > 0 && n === vs.length;
      todos.indeterminate = n > 0 && n < vs.length;
    };
    syncTodos();
    todos.onchange = () => { visiblesChecks().forEach((c) => { c.checked = todos.checked; }); };
    checks.forEach((c) => { c.onchange = syncTodos; });

    const buscar = menu.querySelector('.ft-buscar');
    buscar.oninput = () => {
      const q = buscar.value.trim().toLowerCase();
      checks.forEach((c) => {
        const it = c.closest('.ft-it');
        const ve = !q || it.dataset.txt.includes(q);
        it.style.display = ve ? '' : 'none';
        // Igual que Excel: al buscar, quedan marcados solo los que coinciden.
        if (q) c.checked = ve;
      });
      syncTodos();
    };
    buscar.onkeydown = (e) => { if (e.key === 'Enter') aceptar(); };

    const aceptar = () => {
      const elegidos = checks.filter((c) => c.checked).map((c) => valores[+c.dataset.i]);
      if (elegidos.length === valores.length) delete st.filtros[col];
      else st.filtros[col] = new Set(elegidos);
      cerrar();
      aplicar(tabla);
    };
    menu.querySelector('.ft-ok').onclick = aceptar;
    menu.querySelector('.ft-limpiar').onclick = () => { delete st.filtros[col]; cerrar(); aplicar(tabla); };
    menu.querySelectorAll('.ft-op').forEach((b) => {
      b.onclick = () => { st.orden = { col, dir: +b.dataset.o }; cerrar(); aplicar(tabla); };
    });
    menu.onclick = (e) => e.stopPropagation();
    menu.onkeydown = (e) => { if (e.key === 'Escape') cerrar(); };
    buscar.focus();
  }

  function cerrar() {
    if (menu) { menu.remove(); menu = null; }
  }
  document.addEventListener('click', cerrar);
  window.addEventListener('resize', cerrar);
  document.addEventListener('scroll', cerrar, true);

  const st = document.createElement('style');
  st.textContent = `
    .ft-btn{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:4px;width:100%;cursor:pointer;
      font:inherit;text-transform:inherit;letter-spacing:inherit;color:inherit;border-radius:6px;padding:4px 6px;margin:-4px -6px;}
    .ft-btn:hover{background:rgba(0,0,0,0.05);}
    .ft-btn:focus-visible{outline:2px solid var(--ft-acc,#0F6E56);}
    .ft-ic{font-size:13px;opacity:.55;margin-left:auto;}
    th.ft-on .ft-btn{color:var(--ft-acc,#0F6E56);}
    th.ft-on .ft-ic{opacity:1;}
    .ft-menu{position:fixed;z-index:600;width:260px;background:#fff;border:1px solid rgba(0,0,0,0.12);
      border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,0.16);padding:6px;display:flex;flex-direction:column;
      font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;color:#1d1d1f;overflow:hidden;}
    .ft-op{all:unset;display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;cursor:pointer;}
    .ft-op:hover{background:#f2f2f7;}
    .ft-sep{height:1px;background:rgba(0,0,0,0.08);margin:4px 0 6px;}
    .ft-buscar{box-sizing:border-box;width:100%;font:inherit;padding:8px 10px;border:1px solid rgba(0,0,0,0.14);
      border-radius:7px;margin-bottom:4px;outline:none;}
    .ft-buscar:focus{border-color:var(--ft-acc,#0F6E56);}
    .ft-lista{overflow-y:auto;min-height:40px;max-height:230px;flex:1 1 auto;}
    .ft-it{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;}
    .ft-it:hover{background:#f7f7f9;}
    .ft-it input{margin:0;accent-color:var(--ft-acc,#0F6E56);width:15px;height:15px;flex-shrink:0;}
    .ft-it span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
    .ft-it em{font-style:normal;font-size:11px;color:#6e6e73;}
    .ft-todos{font-weight:600;}
    .ft-pie{display:flex;gap:6px;justify-content:flex-end;border-top:1px solid rgba(0,0,0,0.08);padding-top:6px;margin-top:4px;}
    .ft-pie button{font:inherit;font-size:12px;font-weight:600;border-radius:7px;padding:8px 12px;cursor:pointer;}
    .ft-limpiar{background:#fff;border:1px solid rgba(0,0,0,0.14);color:#1d1d1f;}
    .ft-ok{background:var(--ft-acc,#0F6E56);border:1px solid var(--ft-acc,#0F6E56);color:#fff;}
    tr.ft-vacio td{text-align:center;color:#6e6e73;padding:18px 12px !important;cursor:default;}
    .ft-link{all:unset;color:var(--ft-acc,#0F6E56);font-weight:600;cursor:pointer;margin-left:6px;}
  `;
  document.head.appendChild(st);

  window.FiltroTabla = { activar, cerrar };
})();
