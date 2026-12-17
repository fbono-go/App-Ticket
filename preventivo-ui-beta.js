/* ═══════════════════════════════════════════════════════════════════════
   GO Mantenimiento · Preventivo QR — módulo de interfaz
   ───────────────────────────────────────────────────────────────────────
   Se enchufa en proveedor.html y en oficial.html sin tocar su código:
   inyecta su propia pantalla, su botón en la barra inferior y su CSS.

   INSTALACIÓN (3 líneas en el HTML anfitrión, antes de </body>):

       <script src="./jsqr.min.js"></script>
       <script>window.PREV_ROL = 'proveedor';</script>   // o 'oficial'
       <script src="./preventivo-ui.js"></script>

   El módulo NO depende de variables del anfitrión: lee la configuración
   directo de localStorage. Si el anfitrión ofrece toast() o navTo(), los
   usa; si no, tiene los suyos.

   OFFLINE: el inventario y los checklists se guardan en IndexedDB. Los
   registros que no se pueden mandar quedan en una cola y se reintentan
   solos. Nada se pierde por quedarse sin señal en un subsuelo.
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  if (window.__PREV_CARGADO) return;      // evita doble carga
  window.__PREV_CARGADO = true;

  /* ── Configuración ──────────────────────────────────────────────────── */
  const ROL = window.PREV_ROL === 'oficial' ? 'oficial' : 'proveedor';
  const CFG_HOST = ROL === 'oficial' ? 'gored_oficial_cfg' : 'gored_proveedor_cfg';
  const CFG_PROP = 'gored_prev_cfg';
  const DB_NOMBRE = 'gored_prev';
  const DB_VER = 1;
  // Lo guardado se usa al instante y, pasado este lapso, se revalida por detrás.
  // Antes era un día entero: un equipo que dio de alta un compañero a la mañana
  // no estaba en los otros celulares, y sin señal aparecía como "Equipo nuevo".
  const TTL_INVENTARIO = 10 * 60 * 1000;
  const FOTO_MAX_LADO = 1024;
  const FOTO_MAX_BYTES = 150 * 1024;
  const FOTOS_MAX = 3;
  const DATA_URL = './data.json';

  const leerJson = (k, def) => {
    try { return JSON.parse(localStorage.getItem(k) || 'null') || def; } catch (e) { return def; }
  };
  const guardarJson = (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  };

  const cfgHost = leerJson(CFG_HOST, {});
  let cfg = leerJson(CFG_PROP, {});

  const PROXY = () => cfgHost.proxy || 'https://gored-proxy-ov5y.onrender.com';
  const API = () => PROXY() + '/api/preventivo';

  // Quién firma. La empresa viene de la config del anfitrión; la persona la
  // carga el técnico una vez. Sin la persona, tres técnicos de Texon firman
  // igual y el registro no sirve para auditar nada.
  const EMPRESA = () => (cfgHost.mi_nombre || '').trim();
  const TECNICO = () => (cfg.tecnico || '').trim();
  const FIRMA = () => [EMPRESA(), TECNICO()].filter(Boolean).join(' · ') || 'sin identificar';

  /**
   * Son DOS cosas distintas y confundirlas rompía el alta de equipos.
   *
   * POLITICA es lo que se guarda en el equipo: 'oficial' o 'externo'. Nunca el
   * nombre de una empresa ni de una persona, porque el contrato cambia y el
   * inventario no se puede tener que reescribir entero.
   *
   * PROVEEDOR es el nombre de la empresa. Sirve para dos cosas: filtrar el
   * inventario (un proveedor ve solo lo suyo) y quedar congelado en el
   * histórico como quién hizo ese trabajo.
   */
  const POLITICA = () => (ROL === 'oficial' ? 'oficial' : 'externo');
  const PROVEEDOR = () => (ROL === 'oficial' ? '' : EMPRESA().toLowerCase());
  // Sin empresa elegida no hay filtro posible: antes caía a "externo" y el
  // técnico veía los equipos de TODOS los proveedores. Ahora no ve ninguno.
  const FILTRO = () => (ROL === 'oficial' ? 'oficial' : PROVEEDOR());
  const SIN_EMPRESA = () => ROL !== 'oficial' && !PROVEEDOR();
  /** Igual que en el servidor: sin acentos, minúsculas, espacios simples. */
  const claveEmpresa = (x) => String(x || '').trim().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
  /**
   * ¿Es de otra empresa? Un técnico de un proveedor puede consultar cualquier
   * equipo, pero solo trabaja sobre los suyos. Si el dato no vino (inventario
   * guardado antes de esta versión), decide el servidor.
   */
  const esAjeno = (eq) => ROL !== 'oficial' && eq && eq.empresa_clave !== undefined &&
    eq.empresa_clave !== claveEmpresa(PROVEEDOR());
  const avisoSinEmpresa = () => `<div class="prev-card prev-warn"><b>Falta elegir tu empresa</b>
    <p>Entrá a Config y elegí tu empresa. Sin eso la app no sabe qué equipos te corresponden.</p></div>`;
  /** Proveedores de Zammad, para elegir quién mantiene un equipo. */
  const proveedoresZammad = () => ((DATA && DATA.usuarios_derivables) || [])
    .filter((u) => u.tipo === 'Proveedor' && u.nombre)
    .map((u) => String(u.nombre).trim())
    .sort((a, b) => a.localeCompare(b));

  /* ── Estado en memoria ──────────────────────────────────────────────── */
  let DATA = null;            // data.json (instituciones, lugares, pisos)
  let TIPOS = [];             // catálogo de checklists
  let INVENTARIO = [];        // equipos de la institución activa
  let COLA = [];              // registros pendientes de subir
  let VERIF = [];             // altas enviadas que la planilla todavía no confirmó
  let equipoActual = null;
  /** Valor de referencia del equipo para una regla: un dato fijo o «dato_<pregunta del alta>». */
  function refDeEquipo(ref) {
    if (!equipoActual) return '';
    const v = String(ref).startsWith('dato_')
      ? (equipoActual.datos || {})[String(ref).slice(5)]
      : equipoActual[ref];
    return v == null ? '' : v;
  }
  let checklistActual = [];
  let AUD = null;             // auditoría en curso (solo oficiales): { id }
  let AUDS = [];              // auditorías pendientes de la institución activa
  let TAREAS = { prev: 0, aud: 0 };   // lo que el oficial tiene para hacer: es lo que cuenta el globito rojo
  let respuestas = {};
  let fotos = [];
  let enviarCorrectivo = true;    // la app recomienda; el técnico puede desactivarlo
  let motivoNoCorrectivo = '';
  let gps = null;
  let scanner = null;

  /* ── IndexedDB ──────────────────────────────────────────────────────── */
  function abrirDB() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB_NOMBRE, DB_VER);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('cola')) db.createObjectStore('cola', { keyPath: 'uuid' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }

  async function dbGet(store, clave) {
    const db = await abrirDB();
    return new Promise((res) => {
      const t = db.transaction(store, 'readonly').objectStore(store);
      const q = clave === undefined ? t.getAll() : t.get(clave);
      q.onsuccess = () => res(q.result);
      q.onerror = () => res(undefined);
    });
  }

  async function dbSet(store, valor, clave) {
    const db = await abrirDB();
    return new Promise((res) => {
      const t = db.transaction(store, 'readwrite');
      const o = t.objectStore(store);
      clave === undefined ? o.put(valor) : o.put(valor, clave);
      t.oncomplete = () => res(true);
      t.onerror = () => res(false);
    });
  }

  async function dbDel(store, clave) {
    const db = await abrirDB();
    return new Promise((res) => {
      const t = db.transaction(store, 'readwrite');
      t.objectStore(store).delete(clave);
      t.oncomplete = () => res(true);
      t.onerror = () => res(false);
    });
  }

  /* ── Utilidades ─────────────────────────────────────────────────────── */
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  function aviso(msg) {
    if (typeof window.toast === 'function') return window.toast(msg);
    const el = $('prev-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(aviso._t);
    aviso._t = setTimeout(() => el.classList.remove('on'), 2600);
  }

  /**
   * Resultado de un guardado, en grande y en el centro.
   *
   * Antes era un aviso de 2,6 s que se iba solo: el técnico seguía con el
   * próximo equipo sin enterarse de que algo había fallado, y después "lo cargué
   * y no aparece". Regla: verde se cierra solo (hay que seguir trabajando);
   * ámbar (quedó en el celular) y rojo (no se guardó) NO se van hasta que el
   * técnico toca, y vibran distinto para que se note sin mirar la pantalla.
   */
  function resultado(tipo, titulo, texto, opts) {
    const o = opts || {};
    let el = $('prev-res');
    if (!el) {
      el = document.createElement('div');
      el.id = 'prev-res';
      document.body.appendChild(el);
    }
    clearTimeout(resultado._t);
    const icono = { ok: 'ti-circle-check', cola: 'ti-cloud-off', error: 'ti-alert-triangle' }[tipo];
    el.className = 'on ' + tipo;
    el.innerHTML = `<div class="prev-res-caja" role="alertdialog" aria-live="assertive">
        <i class="ti ${icono}"></i>
        <b>${esc(titulo)}</b>
        ${texto ? `<p>${esc(texto)}</p>` : ''}
        ${o.reintentar ? '<button class="prev-btn" id="prev-res-re" type="button">Reintentar</button>' : ''}
        <button class="prev-btn${o.reintentar ? ' prev-sec' : ''}" id="prev-res-ok" type="button">${tipo === 'ok' ? 'Seguir' : 'Entendido'}</button>
      </div>`;
    const cerrar = (fn) => {
      clearTimeout(resultado._t);
      el.className = '';
      el.innerHTML = '';
      if (fn) fn();
    };
    $('prev-res-ok').onclick = () => cerrar(o.alCerrar);
    if (o.reintentar) $('prev-res-re').onclick = () => cerrar(o.reintentar);
    vibrar(tipo === 'ok' ? 30 : tipo === 'cola' ? [80, 60, 80] : [250, 100, 250]);
    if (tipo === 'ok') resultado._t = setTimeout(() => cerrar(o.alCerrar), o.ms || 1800);
  }

  const fechaCorta = (f) => {
    const m = String(f || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? m[3] + '/' + m[2] + '/' + m[1] : '';
  };
  const COLA_TXT = 'Quedó guardado SOLO en este celular y se envía solo cuando haya internet. ' +
    'Hasta entonces no figura en el sistema: no borres la app ni sus datos.';

  function vibrar(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms || 40); } catch (e) {}
  }

  function uuid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  /**
   * Fecha y hora local con el desfasaje explícito: 2026-08-24T16:40:12-03:00
   *
   * toISOString() devuelve UTC. Un preventivo hecho a las 21:30 quedaba fechado
   * al día siguiente y corría el vencimiento un día entero.
   */
  function ahoraLocal(fecha) {
    const d = fecha instanceof Date ? fecha : new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const min = -d.getTimezoneOffset();
    const signo = min >= 0 ? '+' : '-';
    const abs = Math.abs(min);
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` +
           `T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` +
           `${signo}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`;
  }

  const hoy = () => ahoraLocal().slice(0, 10);

  function diasA(iso) {
    if (!iso) return null;
    const a = new Date(hoy() + 'T12:00:00Z');
    const b = new Date(String(iso).slice(0, 10) + 'T12:00:00Z');
    if (isNaN(b)) return null;
    return Math.round((b - a) / 86400000);
  }

  async function api(ruta, opciones) {
    const o = Object.assign({ headers: {} }, opciones || {});
    if (o.body && typeof o.body !== 'string') {
      o.body = JSON.stringify(o.body);
      o.headers['Content-Type'] = 'application/json';
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), o.timeout || 45000);
    o.signal = ctrl.signal;
    try {
      let r;
      try {
        r = await fetch(API() + ruta, o);
      } catch (e) {
        // "signal is aborted without reason" o "Failed to fetch" no le dicen nada al técnico
        throw new Error(e && e.name === 'AbortError'
          ? 'El servidor tardó demasiado en responder'
          : 'No hay conexión con el servidor');
      }
      const txt = await r.text();
      let j = null;
      try { j = JSON.parse(txt); } catch (e) {}
      if (!r.ok) throw Object.assign(new Error((j && j.error) || ('HTTP ' + r.status)), { status: r.status, datos: j });
      return j;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ── data.json (instituciones, lugares, pisos) ──────────────────────── */
  async function cargarData() {
    if (DATA) return DATA;
    const guardado = await dbGet('kv', 'data');
    try {
      const r = await fetch(DATA_URL, { cache: 'no-cache' });
      DATA = await r.json();
      await dbSet('kv', DATA, 'data');
    } catch (e) {
      DATA = guardado || null;      // sin señal: se usa lo último que se bajó
    }
    return DATA;
  }

  const instituciones = () => (DATA && DATA.instituciones) || [];
  const lugaresDe = (instId) =>
    (DATA && DATA.lugares_por_institucion && DATA.lugares_por_institucion[String(instId)]) || [];
  const pisos = () => (DATA && DATA.floors) || [];
  const nombreInst = (id) => (instituciones().find((x) => String(x.v) === String(id)) || {}).t || '';
  const nombreLugar = (instId, id) =>
    (lugaresDe(instId).find((x) => String(x.v) === String(id)) || {}).t || '';
  const nombrePiso = (id) => (pisos().find((x) => String(x.v) === String(id)) || {}).t || '';

  // Código con el que arranca la etiqueta (SP-AA-0017 → SP). Misma regla que los
  // generadores de etiquetas (etiquetas.html) y que el servidor (preventivo.js).
  const CODIGOS_INST = { 13: 'ICR', 12: 'SP', 15: 'SDN', 14: 'DMO', 33: 'GO', 132: 'ME', 138: 'GG' };
  const codigoInst = (i) => CODIGOS_INST[i.v] ||
    String(i.t).trim().split(/\s+/).map((p) => p[0]).join('').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  const instDeEtiqueta = (id) => {
    const cod = String(id).split('-')[0].toUpperCase();
    return instituciones().find((i) => codigoInst(i) === cod) || null;
  };

  /* ── Inventario y tipos ─────────────────────────────────────────────── */
  /**
   * Los checklists se usan de inmediato desde lo guardado, pero SIEMPRE se
   * revalidan contra el servidor en segundo plano.
   *
   * Antes se cacheaban 24 horas: cuando se agregaba un tipo nuevo a la planilla,
   * los celulares seguían sin conocerlo por un día entero. Un equipo dado de
   * alta en ese lapso quedaba con el tipo equivocado, y corregirlo después es a
   * mano. Es un catálogo chico: revalidarlo cuesta nada.
   */
  async function cargarTipos(forzar) {
    const guardado = await dbGet('kv', 'tipos');
    if (guardado && guardado.tipos && !forzar) TIPOS = guardado.tipos;

    try {
      const r = await api('/tipos', { timeout: 20000 });
      if (r && r.tipos && r.tipos.length) {
        TIPOS = r.tipos;
        await dbSet('kv', { time: Date.now(), tipos: TIPOS }, 'tipos');
      }
    } catch (e) {
      if (!TIPOS.length) TIPOS = (guardado && guardado.tipos) || [];
    }
    return TIPOS;
  }

  const claveInventario = (instId) => 'inv_' + instId + '_' + claveEmpresa(FILTRO());

  async function cargarInventario(instId, forzar) {
    // sin empresa no se baja nada: el servidor devolvería todos los equipos
    if (SIN_EMPRESA()) { INVENTARIO = []; return INVENTARIO; }
    // la clave incluye a quién pertenece: un inventario guardado con otro
    // filtro (o con el de antes, que traía todo) no se reutiliza
    const clave = claveInventario(instId);
    const guardado = await dbGet('kv', clave);
    if (!forzar && guardado) {
      INVENTARIO = guardado.equipos;
      if (navigator.onLine && Date.now() - guardado.time >= TTL_INVENTARIO) {
        bajarInventario(instId).catch(() => {});      // por detrás: nadie espera
      }
      return INVENTARIO;
    }
    try {
      INVENTARIO = await bajarInventario(instId);
    } catch (e) {
      INVENTARIO = (guardado && guardado.equipos) || [];
      if (!guardado) throw e;
    }
    return INVENTARIO;
  }

  /** Baja el inventario y lo guarda. Una sola descarga a la vez por institución y empresa. */
  let bajando = null;
  function bajarInventario(instId) {
    const clave = claveInventario(instId);
    if (bajando && bajando.clave === clave) return bajando.promesa;
    const promesa = (async () => {
      const r = await api('/inventario?institucion=' + encodeURIComponent(instId) +
                          '&responsable=' + encodeURIComponent(FILTRO()));
      const equipos = r.equipos || [];
      // las altas que todavía no subieron no vienen del servidor: se conservan
      COLA.filter((x) => x._tipo === 'alta' && String(x.cuerpo.institucion_id) === String(instId) &&
          !equipos.some((e) => e.equipo_id === x.equipo_id))
        .forEach((x) => equipos.push(Object.assign({}, x.cuerpo, { semaforo: 'gris', _altaPendiente: true })));
      await dbSet('kv', { time: Date.now(), equipos }, clave);
      // si mientras bajaba se cambió de institución o de empresa, la memoria no se pisa
      if (claveInventario(cfg.institucion) === clave) INVENTARIO = equipos;
      return equipos;
    })();
    bajando = { clave, promesa };
    promesa.catch(() => {}).finally(() => { if (bajando && bajando.promesa === promesa) bajando = null; });
    return promesa;
  }

  /**
   * Un equipo que encontró el servidor queda guardado en el celular: así la
   * próxima vez se lo encuentra aunque no haya señal. Solo si es de quien lo
   * escanea y de la institución elegida (lo mismo que trae el inventario).
   */
  async function recordarEquipo(eq) {
    if (!eq || buscarLocal(eq.equipo_id) || esAjeno(eq)) return;
    if (eq.estado_equipo === 'fuera_servicio') return;
    if (String(eq.institucion_id) !== String(cfg.institucion)) return;
    const mio = eq.niveles ? nivelesMios(eq).length > 0 : eq.responsable === POLITICA();
    if (!mio) return;
    const copia = Object.assign({}, eq);
    delete copia._checklist; delete copia._nivel; delete copia._afecta;
    INVENTARIO.push(copia);
    const clave = claveInventario(cfg.institucion);
    const g = await dbGet('kv', clave);
    // se conserva la hora de la última descarga: la revalidación sigue su curso
    await dbSet('kv', { time: g ? g.time : 0, equipos: INVENTARIO }, clave);
  }

  const buscarLocal = (id) =>
    INVENTARIO.find((e) => String(e.equipo_id).toUpperCase() === String(id).toUpperCase());

  const tipoDe = (tipoId) => TIPOS.find((t) => t.tipo_id === tipoId);

  /* ── Cola offline ───────────────────────────────────────────────────── */
  async function cargarCola() {
    COLA = (await dbGet('cola')) || [];
    pintarBadge();
    return COLA;
  }

  async function encolar(registro) {
    // el orden importa: el alta de un equipo tiene que subir antes que su preventivo
    if (!registro._creado) registro._creado = Date.now();
    await dbSet('cola', registro);
    await cargarCola();
  }

  function pintarBadge() {
    const b = $('prev-badge');
    if (!b) return;
    // El oficial ve cuántas tareas tiene (preventivos vencidos o por vencer y
    // auditorías). El proveedor, cuántos registros le faltan enviar: el aviso de
    // «sin enviar» queda igual en la pantalla de inicio para los dos.
    const n = ROL === 'oficial' ? TAREAS.prev + TAREAS.aud : COLA.length;
    b.textContent = n > 99 ? '99+' : n;
    b.style.display = n ? 'inline-block' : 'none';
    const av = $('prev-aviso-cola');
    if (av) {
      av.style.display = COLA.length || VERIF.length ? 'block' : 'none';
      if (!COLA.length) {
        av.classList.remove('prev-mal');
        av.innerHTML = VERIF.length ? `<b>Verificando ${VERIF.length === 1 ? '1 alta' : VERIF.length + ' altas'} en la planilla…</b>
          <p>Ya se enviaron. La app confirma sola que quedaron cargadas; si alguna no está, la reenvía.</p>` : '';
        return;
      }
      // rojo si alguno ya intentó subir y falló: ahí hay un motivo que leer
      const fallido = COLA.find((r) => r._intentos);
      av.classList.toggle('prev-mal', !!fallido);
      av.innerHTML = `<b>${COLA.length === 1 ? '1 registro sin enviar' : COLA.length + ' registros sin enviar'}</b>
        <p>Están guardados solo en este celular y todavía no figuran en el sistema.
           No borres la app ni sus datos hasta que se envíen.</p>
        ${fallido && fallido._error ? `<p><b>Último error:</b> ${esc(fallido._error)}</p>` : ''}
        <div class="prev-cola-acc">
          <button class="prev-btn" type="button" onclick="PREV.sincronizar()">Enviar ahora</button>
          <button class="prev-btn prev-sec" type="button" onclick="PREV.verCola()">Ver detalle</button>
        </div>`;
    }
  }

  let sincronizando = false;
  async function sincronizar(silencioso) {
    if (sincronizando) return;
    await cargarCola();
    if (!COLA.length) { if (!silencioso) aviso('No hay nada pendiente'); return; }
    if (!navigator.onLine) {
      if (!silencioso) resultado('cola', 'Sin internet', 'No se puede enviar ahora. Los registros siguen guardados en este celular.');
      return;
    }

    sincronizando = true;
    let subidos = 0, fallados = 0;
    try {
      const orden = (r) => (r._tipo === 'alta' ? 0 : 1);
      const lista = COLA.slice().sort((a, b) => (orden(a) - orden(b)) || ((a._creado || 0) - (b._creado || 0)));
      const altasSinSubir = new Set();
      for (const reg of lista) {
        // sin su alta en el servidor, el preventivo daría "No existe el equipo"
        if (reg._tipo !== 'alta' && altasSinSubir.has(reg.equipo_id)) { fallados++; continue; }
        try {
          if (reg._tipo === 'alta') await subirAlta(reg);
          else if (reg._tipo === 'intervencion') await subirIntervencion(reg);
          else if (reg._tipo === 'auditoria') await subirAuditoria(reg);
          else await subirRegistro(reg);
          await dbDel('cola', reg.uuid);
          subidos++;
        } catch (e) {
          // una auditoría que ya no está pendiente (otro oficial la hizo) no se reintenta
          if (reg._tipo === 'auditoria' && e.status === 409) { await dbDel('cola', reg.uuid); continue; }
          fallados++;
          if (reg._tipo === 'alta') altasSinSubir.add(reg.equipo_id);
          // Se anota siempre el motivo: sin eso, un registro que no sube nunca
          // se queda en la cola sin que nadie sepa por qué.
          reg._error = e.message || 'sin respuesta del servidor';
          reg._intentos = (reg._intentos || 0) + 1;
          await dbSet('cola', reg);
        }
      }
    } finally {
      sincronizando = false;
      await cargarCola();
      renderCola();
      if (!silencioso) {
        const motivo = (COLA.find((r) => r._error) || {})._error;
        if (!fallados) resultado('ok', subidos > 1 ? `Se enviaron ${subidos} registros` : 'Se envió 1 registro', 'Ya figura en el sistema.');
        else resultado('error', `Quedan ${fallados} sin enviar`,
          (subidos ? `Se enviaron ${subidos}. ` : '') + (motivo ? 'Motivo: ' + motivo + '. ' : '') +
          'Siguen guardados en este celular; se reintenta solo.');
      } else if (subidos) {
        aviso(`${subidos} enviado${subidos > 1 ? 's' : ''}` + (fallados ? `, ${fallados} pendiente${fallados > 1 ? 's' : ''}` : ''));
      }
    }
  }

  /**
   * Sube el registro y después las fotos, en ese orden.
   *
   * Antes iban las fotos primero, y si una fallaba se perdía TODO el preventivo:
   * las mediciones, el checklist, el trabajo del técnico. Está al revés: el dato
   * técnico vale más que la imagen. Ahora el registro se guarda igual y las
   * fotos, si fallan, se reintentan aparte sin arrastrar nada.
   */
  /** Alta guardada en el celular. Si el equipo ya existía (otro celular), vale igual. */
  async function subirAlta(reg) {
    try {
      await api('/equipo', { method: 'POST', body: Object.assign({}, reg.cuerpo, reg.reintento ? { reintento: true } : {}) });
    } catch (e) {
      if (e.status !== 409) throw e;
    }
    await porVerificar(reg.cuerpo, reg._reenvios);
    const local = buscarLocal(reg.equipo_id);
    if (local) delete local._altaPendiente;
  }

  /* ── Doble control de altas ──────────────────────────────────────────
     Que el servidor responda "ok" no alcanza: la app pregunta hasta que una
     relectura de la planilla trae el equipo. Si no lo trae, se reenvía solo. */
  async function cargarVerif() { VERIF = (await dbGet('kv', 'verificar')) || []; return VERIF; }
  async function guardarVerif() { await dbSet('kv', VERIF, 'verificar'); pintarBadge(); }
  async function porVerificar(cuerpo, reenvios) {
    await cargarVerif();
    if (!VERIF.some((v) => v.equipo_id === cuerpo.equipo_id)) {
      VERIF.push({ equipo_id: cuerpo.equipo_id, cuerpo, t: Date.now(), reenvios: reenvios || 0 });
    }
    await guardarVerif();
    programarVerificacion();
  }
  function programarVerificacion() {
    clearTimeout(programarVerificacion._t);
    programarVerificacion._t = setTimeout(verificarAltas, 30000);
  }
  let verificando = false;
  async function verificarAltas() {
    if (verificando || !navigator.onLine) return;
    await cargarVerif();
    if (!VERIF.length) return;
    verificando = true;
    try {
      const r = await api('/verificar?ids=' + encodeURIComponent(VERIF.map((v) => v.equipo_id).join(',')),
        { timeout: 20000 });
      const est = (r && r.estados) || {};
      const faltan = VERIF.filter((v) => est[v.equipo_id] === 'falta');
      VERIF = VERIF.filter((v) => est[v.equipo_id] !== 'ok' && est[v.equipo_id] !== 'falta');
      for (const v of faltan) {
        if (altaPendiente(v.equipo_id)) continue;
        await encolar({ _tipo: 'alta', uuid: uuid(), equipo_id: v.equipo_id, fecha: ahoraLocal(), cuerpo: v.cuerpo,
          reintento: true, _reenvios: (v.reenvios || 0) + 1, _intentos: 1,
          _error: 'El alta no quedó en la planilla: se reenvía sola' });
      }
      await guardarVerif();
      if (faltan.length) {
        resultado('error', faltan.length === 1 ? faltan[0].equipo_id + ' no quedó en la planilla'
          : faltan.length + ' altas no quedaron en la planilla',
          'La app las vuelve a enviar sola. No hace falta cargarlas de nuevo; si no hay internet, quedan en el celular.');
        sincronizar(true);
      }
    } catch (e) {
      /* sin servidor: se pregunta en la próxima vuelta */
    } finally {
      verificando = false;
      if (VERIF.length) programarVerificacion();
    }
  }

  const altaPendiente = (id) => COLA.some((r) => r._tipo === 'alta' && r.equipo_id === id);

  /**
   * El alta ya no se pierde por falta de señal. Antes se exigía conexión: arriba
   * de un techo, con grúa, el técnico cargaba todo, el alta fallaba con un aviso
   * de dos segundos y los datos se iban. Ahora queda en el celular junto con su
   * preventivo, y los dos se envían solos (primero el alta) cuando hay señal.
   */
  async function altaEnCola(cuerpo, motivo) {
    await encolar({ _tipo: 'alta', uuid: uuid(), equipo_id: cuerpo.equipo_id, fecha: ahoraLocal(), cuerpo,
      _error: motivo || undefined });
    const tipoNuevo = tipoDe(cuerpo.tipo);
    const local = Object.assign({}, cuerpo, {
      funcion: (tipoNuevo && tipoNuevo.funcion) || '',
      empresa_clave: claveEmpresa(cuerpo.empresa),
      semaforo: 'gris', _altaPendiente: true,
    });
    if (String(cfg.institucion) === String(cuerpo.institucion_id) && !buscarLocal(cuerpo.equipo_id)) {
      INVENTARIO.push(local);
      const clave = claveInventario(cfg.institucion);
      const g = await dbGet('kv', clave);
      await dbSet('kv', { time: g ? g.time : 0, equipos: INVENTARIO }, clave);
    }
    resultado('cola', cuerpo.equipo_id + ': alta guardada en el celular',
      (motivo ? 'No llegó al servidor (' + motivo + '). ' : 'Sin internet. ') +
      'Hacé el preventivo igual: el alta y el preventivo se envían solos cuando haya internet. ' +
      'No borres la app ni sus datos.',
      { alCerrar: () => abrirChecklist(Object.assign({}, local, { tipo: cuerpo.tipo })) });
  }

  async function subirRegistro(reg) {
    const cuerpo = Object.assign({}, reg, { fotos: reg.fotos || [] });
    delete cuerpo.fotos_pendientes;
    delete cuerpo._error;
    delete cuerpo._intentos;
    delete cuerpo._fotosError;

    const r = await api('/registro', { method: 'POST', body: cuerpo });

    const pendientes = reg.fotos_pendientes || [];
    if (!pendientes.length) return r;

    const urls = [];
    const quedan = [];
    let fallo = null;
    for (const f of pendientes) {
      try {
        const rf = await api('/foto', {
          method: 'POST',
          body: {
            base64: f.base64, nombre: f.nombre, mime: 'image/jpeg',
            institucion: reg.institucion_id,
          },
        });
        urls.push(rf.url);
      } catch (e) {
        fallo = e;
        quedan.push(f);
      }
    }

    if (urls.length) {
      // el registro ya existe: este segundo envío solo le adjunta las fotos.
      // El uuid lo hace idempotente, así que no duplica nada.
      try {
        await api('/registro', {
          method: 'POST',
          body: Object.assign({}, cuerpo, { fotos: (reg.fotos || []).concat(urls) }),
        });
      } catch (e) { /* el registro ya está guardado; las fotos se reintentan */ }
    }

    if (quedan.length) {
      // el preventivo YA se guardó; solo quedan fotos por subir
      const soloFotos = Object.assign({}, reg, {
        fotos: (reg.fotos || []).concat(urls),
        fotos_pendientes: quedan,
        _error: 'El preventivo se guardó. Falta subir ' + quedan.length +
                ' foto(s): ' + (fallo && fallo.message ? fallo.message : 'error al subir'),
      });
      await encolar(soloFotos);
      if (r) r._fotosPend = quedan.length;
    }

    return r;
  }

  /* ── Fotos ──────────────────────────────────────────────────────────── */
  function comprimir(file) {
    return new Promise((res, rej) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let { width: w, height: h } = img;
        const escala = Math.min(1, FOTO_MAX_LADO / Math.max(w, h));
        w = Math.round(w * escala); h = Math.round(h * escala);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);

        // baja la calidad hasta entrar en el presupuesto de bytes
        let calidad = 0.7, datos = c.toDataURL('image/jpeg', calidad);
        while (datos.length * 0.75 > FOTO_MAX_BYTES && calidad > 0.3) {
          calidad -= 0.1;
          datos = c.toDataURL('image/jpeg', calidad);
        }
        res(datos.replace(/^data:[^;]+;base64,/, ''));
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('No se pudo leer la foto')); };
      img.src = url;
    });
  }

  async function agregarFotos(input) {
    const archivos = Array.from(input.files || []).slice(0, FOTOS_MAX - fotos.length);
    for (const f of archivos) {
      try {
        const b64 = await comprimir(f);
        fotos.push({ base64: b64, nombre: `${equipoActual.equipo_id}_${Date.now()}.jpg` });
      } catch (e) {
        aviso('No se pudo procesar una foto');
      }
    }
    input.value = '';
    pintarFotos();
  }

  function pintarFotos() {
    const c = $('prev-fotos');
    if (!c) return;
    c.innerHTML = fotos.map((f, i) =>
      `<div class="prev-foto"><img src="data:image/jpeg;base64,${f.base64}" alt=""/>` +
      `<button onclick="PREV.quitarFoto(${i})">&times;</button></div>`).join('') +
      (fotos.length < FOTOS_MAX
        ? `<label class="prev-foto prev-add"><i class="ti ti-camera"></i>
             <input type="file" accept="image/*" capture="environment" multiple
                    onchange="PREV.agregarFotos(this)" hidden></label>`
        : '');
  }

  /* ── GPS ────────────────────────────────────────────────────────────── */
  function pedirGps() {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (p) => { gps = { lat: p.coords.latitude, lon: p.coords.longitude }; },
      () => { gps = null; },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 }
    );
  }

  function gpsCoincide() {
    if (!gps || !equipoActual) return null;
    const coords = (DATA && DATA.lugar_coords && DATA.lugar_coords[String(equipoActual.lugar_id)]) || [];
    if (!coords.length) return null;
    // 300 m de tolerancia: alcanza para distinguir edificio, no para vigilar a nadie
    return coords.some(([la, lo]) => {
      const dx = (la - gps.lat) * 111000;
      const dy = (lo - gps.lon) * 111000 * Math.cos(la * Math.PI / 180);
      return Math.sqrt(dx * dx + dy * dy) < 300;
    });
  }

  /* ── Escáner ────────────────────────────────────────────────────────── */
  async function abrirEscaner() {
    const cont = $('prev-scan');
    const video = $('prev-video');
    mostrar('prev-pant-scan');
    try {
      scanner = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } }, audio: false,
      });
    } catch (e) {
      $('prev-scan-error').textContent =
        'No se pudo abrir la cámara. Revisá los permisos, o cargá el código a mano.';
      $('prev-scan-error').style.display = 'block';
      return;
    }
    video.srcObject = scanner;
    video.setAttribute('playsinline', '');
    await video.play().catch(() => {});
    pedirGps();
    detectarLoop(video);
  }

  function cerrarEscaner() {
    if (scanner) {
      scanner.getTracks().forEach((t) => t.stop());
      scanner = null;
    }
    const v = $('prev-video');
    if (v) v.srcObject = null;
  }

  async function detectarLoop(video) {
    // BarcodeDetector es nativo y mucho más rápido, pero Safari en iPhone no lo
    // tiene. jsQR cubre ese caso: más lento, pero funciona en todos lados.
    let detector = null;
    if (window.BarcodeDetector) {
      try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) {}
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const paso = async () => {
      if (!scanner) return;
      let texto = null;
      try {
        if (detector) {
          const r = await detector.detect(video);
          if (r && r.length) texto = r[0].rawValue;
        } else if (window.jsQR && video.videoWidth) {
          const lado = Math.min(video.videoWidth, video.videoHeight);
          canvas.width = canvas.height = Math.min(640, lado);
          ctx.drawImage(video,
            (video.videoWidth - lado) / 2, (video.videoHeight - lado) / 2, lado, lado,
            0, 0, canvas.width, canvas.height);
          const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const r = window.jsQR(d.data, d.width, d.height, { inversionAttempts: 'dontInvert' });
          if (r) texto = r.data;
        }
      } catch (e) {}

      if (texto) {
        vibrar(50);
        cerrarEscaner();
        resolverCodigo(texto);
        return;
      }
      requestAnimationFrame(paso);
    };
    requestAnimationFrame(paso);
  }

  /** Acepta el ID pelado o una URL que lo lleve como parámetro. */
  function extraerId(texto) {
    const t = String(texto || '').trim();
    const m = t.match(/[?&]e=([A-Za-z0-9-]+)/);
    if (m) return m[1].toUpperCase();
    const v = t.match(/^v\d+\|(.+)$/);
    return (v ? v[1] : t).toUpperCase();
  }

  async function resolverCodigo(texto) {
    const id = extraerId(texto);
    if (!/^[A-Z]{2,4}-[A-Z]{2}-\d{3,5}$/.test(id)) {
      aviso('Ese código no parece una etiqueta del sistema');
      mostrar('prev-pant-inicio');
      return;
    }

    let eq = buscarLocal(id);
    // Sin señal y sin el equipo en el celular no se puede saber si existe. Para
    // el preventivo se deja cargar igual (queda en el celular y, si ya existía, al
    // enviarse se usa el que está); para consultar o un trabajo, no.
    let sinServidor = !eq && !navigator.onLine;
    if (!eq && !sinServidor) {
      try {
        const r = await api('/equipo/' + encodeURIComponent(id) + '?responsable=' + encodeURIComponent(FILTRO()), { timeout: 15000 });
        eq = r.equipo;
        if (eq && r.checklist) eq._checklist = r.checklist;
        if (eq && r.nivel !== undefined) eq._nivel = r.nivel;
        if (eq && r.afecta_ambientes) eq._afecta = r.afecta_ambientes;
        recordarEquipo(eq).catch(() => {});
      } catch (e) {
        if (e.status !== 404) sinServidor = true;
      }
    }

    if (eq) {
      // un equipo dado de baja no admite preventivo ni trabajo. El lector sí
      // puede consultarlo: es información, no una acción sobre el equipo.
      if (eq.estado_equipo === 'fuera_servicio' && modoEscaneo !== 'historial') {
        return mostrarBloqueado(eq);
      }
      if (modoEscaneo !== 'historial' && esAjeno(eq)) return mostrarAjeno(eq);
      if (modoEscaneo === 'historial') return verHistorial(eq.equipo_id);
      if (modoEscaneo === 'trabajo') return elegirQueHago(eq);
      if (ROL === 'oficial') {
        if (!AUDS.length) await cargarAuditorias(cfg.institucion);
        const pend = AUDS.find((a) => a.equipo_id === eq.equipo_id);
        if (pend) return abrirAuditoria(pend.auditoria_id);
      }
      return abrirChecklist(eq);
    }
    if (sinServidor && modoEscaneo !== 'preventivo') {
      resultado('cola', 'Sin internet', 'Este equipo no está guardado en el celular. Escanealo de nuevo con internet.',
        { alCerrar: () => mostrar('prev-pant-inicio') });
      return;
    }
    if (modoEscaneo !== 'preventivo') {
      aviso('Ese equipo todavía no está en el sistema. Hacele el primer preventivo.');
      mostrar('prev-pant-inicio');
      return;
    }
    if (SIN_EMPRESA()) {
      aviso('Elegí tu empresa en Config antes de dar de alta un equipo');
      mostrar('prev-pant-inicio');
      return;
    }
    altaSinServidor = sinServidor;
    abrirAlta(id);
  }
  let altaSinServidor = false;

  /* ── Pantallas ──────────────────────────────────────────────────────── */
  /* En pantallas anchas (computadora) la lista se dibuja como tabla. */
  const ESCRITORIO = () => window.matchMedia('(min-width:1000px)').matches;

  function mostrar(id) {
    document.querySelectorAll('.prev-pant').forEach((p) => p.classList.remove('on'));
    const el = $(id);
    if (el) { el.classList.add('on'); el.scrollTop = 0; }
    if (id !== 'prev-pant-scan') cerrarEscaner();
  }

  /* ---- inicio: instituciones y zonas ---- */
  async function renderInicio() {
    mostrar('prev-pant-inicio');
    const cont = $('prev-inicio-cuerpo');

    if (!TECNICO()) {
      cont.innerHTML = `
        <div class="prev-card prev-warn">
          <b>Falta tu nombre</b>
          <p>Cada preventivo queda firmado con la empresa y con tu nombre. Cargalo
             una vez en Configuración y no hace falta volver a escribirlo.</p>
          <input id="prev-tec" class="prev-input" placeholder="Nombre y apellido"
                 value="${esc(TECNICO())}" autocomplete="name">
          <button class="prev-btn" onclick="PREV.guardarTecnico()">Guardar</button>
          <div class="prev-hint">Después lo podés cambiar en la pestaña Configuración.</div>
        </div>`;
      return;
    }

    const inst = cfg.institucion;
    const selInst = `
        <select id="prev-inst" class="prev-input" onchange="PREV.cambiarInstitucion(this.value)">
          <option value="">Elegí una…</option>
          ${instituciones().map((i) =>
            `<option value="${esc(i.v)}" ${String(i.v) === String(inst) ? 'selected' : ''}>${esc(i.t)}</option>`).join('')}
        </select>`;
    // En la computadora la institución va en la misma barra que el código del equipo.
    const barra = ESCRITORIO() && seccion === 'preventivo';
    cont.innerHTML = `
      ${barra ? '' : `<div class="prev-card">
        <label class="prev-lbl">Institución</label>${selInst}
      </div>`}
      ${seccion === 'correctivo' ? `
      <button class="prev-btn prev-grande" onclick="PREV.escanear('trabajo')" ${inst ? '' : 'disabled'}>
        <i class="ti ti-qrcode"></i> Escanear el equipo reparado
      </button>
      <div class="prev-hint">Para dejar registrado un trabajo que no es el preventivo:
        una reparación, un cambio de repuesto, una instalación. Podés vincularlo con el
        ticket que lo originó.</div>
      <div id="prev-ultimos"></div>` : seccion === 'lector' ? `
      <button class="prev-btn prev-grande" onclick="PREV.escanear('historial')" ${inst ? '' : 'disabled'}>
        <i class="ti ti-qrcode"></i> Escanear un equipo
      </button>
      <div class="prev-hint">Consultá todo lo que se le hizo a cualquier equipo:
        preventivos, reparaciones y desvíos. También podés corregir sus datos
        desde ahí si algo quedó mal cargado.</div>` : `
      ${barra ? `
      <div class="prev-esc-bar">
        <label class="prev-esc-lbl0" for="prev-inst">Institución</label>${selInst}
        <span class="prev-esc-lbl">Código del equipo</span>
        <input id="prev-cod-esc" class="prev-input" placeholder="Ej. ICR-AA-0123" ${inst ? '' : 'disabled'}
               onkeydown="if(event.key==='Enter')PREV.abrirCodigo()">
        <button class="prev-btn" onclick="PREV.abrirCodigo()" ${inst ? '' : 'disabled'}>Abrir checklist</button>
        <button class="prev-btn prev-sec" onclick="PREV.escanear()" ${inst ? '' : 'disabled'}>
          <i class="ti ti-qrcode"></i> Cámara</button>
      </div>` : `
      <button class="prev-btn prev-grande" onclick="PREV.escanear()" ${inst ? '' : 'disabled'}>
        <i class="ti ti-qrcode"></i> Escanear equipo
      </button>`}
      <div id="prev-auditorias"></div>
      <div id="prev-vence"></div>`}`;

    if (inst && seccion === 'preventivo') {
      renderAuditorias(inst);
      renderVencimientos(inst);
    }
    if (inst && seccion === 'correctivo') renderUltimos(inst);
  }

  /** Los últimos trabajos cargados: sirve para no duplicar y para ver que quedó. */
  async function renderUltimos(instId) {
    const c = $('prev-ultimos');
    if (!c) return;
    if (SIN_EMPRESA()) { c.innerHTML = avisoSinEmpresa(); return; }
    c.innerHTML = '<div class="prev-hint">Buscando los últimos trabajos…</div>';
    try {
      const r = await api('/intervenciones?institucion=' + encodeURIComponent(instId) +
                          '&limite=8' + (ROL === 'oficial' ? '' : '&empresa=' + encodeURIComponent(PROVEEDOR())));
      const lista = r.intervenciones || [];
      if (!lista.length) {
        c.innerHTML = '<div class="prev-card"><b>Todavía no hay trabajos cargados</b>' +
          '<p>Escaneá el equipo sobre el que trabajaste para registrar el primero.</p></div>';
        return;
      }
      c.innerHTML = '<div class="prev-titulo">Últimos trabajos registrados</div>' +
        lista.map((i) => `<div class="prev-hito">
          <div class="prev-hito-cab">
            <span class="prev-chip gris">${esc((i.tipo_trabajo || '').replace(/_/g, ' '))}</span>
            <span class="prev-hito-fecha">${esc(String(i.fecha).slice(0, 10))}</span>
          </div>
          <div class="prev-hito-tit">${esc(i.titulo)}</div>
          <div class="prev-hito-det">${esc(i.equipo_id)}${
            i.ticket_id ? ' · ticket ' + esc(i.ticket_id) : ''}</div>
          <div class="prev-hito-quien">${esc(i.usuario)}</div>
        </div>`).join('');
    } catch (e) {
      c.innerHTML = '<div class="prev-hint">No se pudieron cargar los últimos trabajos.</div>';
    }
  }

  /**
   * Estado de vencimiento: tres colores, los mismos que el servidor y el panel.
   * (panel-preventivo.html e index.html repiten esta regla; si cambia, cambiar en los tres.)
   *   rojo     → ya venció, o no tiene fecha
   *   amarillo → vence en 7 días o menos
   *   verde    → faltan 8 días o más
   * Gris: cargado y todavía sin su primer preventivo; lo decide el servidor.
   */
  function estadoVenc(dias) {
    if (dias === null || dias === undefined || !isFinite(dias) || dias < 0) return 'rojo';
    if (dias <= 7) return 'amarillo';
    return 'verde';
  }
  // con niveles el color lo manda el servidor: cada nivel tiene su propio aviso en amarillo
  const estadoEquipo = (e) => (e.semaforo === 'gris' || (e.niveles && ['rojo', 'amarillo', 'verde'].includes(e.semaforo))
    ? e.semaforo : estadoVenc(e.dias_restantes));
  const ORDEN_ESTADO = { rojo: 0, amarillo: 1, gris: 2, verde: 3 };
  const porPrioridad = (a, b) => (ORDEN_ESTADO[a._est] - ORDEN_ESTADO[b._est]) ||
    ((a.dias_restantes ?? -9999) - (b.dias_restantes ?? -9999));

  function textoVenc(e) {
    const base = textoVencBase(e);
    const n = e.niveles && e.niveles.length > 1 ? e.niveles.find((x) => x.nivel === e.nivel_pendiente) : null;
    return n ? n.nombre + ' · ' + base : base;
  }
  function textoVencBase(e) {
    const d = e.dias_restantes;
    if (!e.ultimo_preventivo) {
      if (d === null || d === undefined) return '1er preventivo pendiente';
      if (d < 0) return `1er preventivo · hace ${Math.abs(d)} d.`;
      return d === 0 ? '1er preventivo · hoy' : `1er preventivo · en ${d} d.`;
    }
    if (d === null || d === undefined) return 'Sin fecha de vencimiento';
    if (d < 0) return `Venció hace ${Math.abs(d)} d.`;
    if (d === 0) return 'Vence hoy';
    return `Vence en ${d} d.`;
  }
  const nombreTipo = (t) => {
    const s = String(t || '').replace(/_/g, ' ').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  };

  /* Filtros de la lista: se conservan al ir al historial y volver. */
  let VENC = null;            // { r, lista, lugares, instId }
  let filtroLugar = '';       // '' = todos los lugares
  let filtroEst = '';         // '' = todos los estados

  /**
   * Inicio del preventivo: debajo del lector, lo que tiene a cargo este
   * proveedor u oficial. Se puede filtrar por lugar (el técnico va a un
   * edificio) y dentro de cada lugar se agrupa por piso, todo por prioridad.
   */
  /* ── Auditorías a proveedores ──────────────────────────────────────────
     Solo las ve el oficial. Le llegan como una tarea más de la pestaña
     Preventivo: escanea el equipo y responde las preguntas que el servidor le
     manda (solo las auditables), sin ver lo que respondió el proveedor. El
     servidor compara después de guardar. */
  async function cargarAuditorias(instId) {
    if (ROL !== 'oficial' || !navigator.onLine) return AUDS;
    try {
      const r = await api('/auditorias/pendientes?rol=oficial&institucion=' + encodeURIComponent(instId),
        { timeout: 15000 });
      AUDS = r.auditorias || [];
    } catch (e) { /* sin señal o módulo apagado: se sigue con lo que haya */ }
    TAREAS.aud = AUDS.length;
    pintarBadge();
    return AUDS;
  }

  async function renderAuditorias(instId) {
    const c = $('prev-auditorias');
    if (!c || ROL !== 'oficial') return;
    await cargarAuditorias(instId);
    if (!$('prev-auditorias')) return;          // se cambió de pantalla mientras cargaba
    c.innerHTML = AUDS.length ? `
      <div class="prev-lugar"><i class="ti ti-clipboard-check"></i>Auditorías a proveedores
        <span class="prev-lugar-n">${AUDS.length}</span></div>
      <div class="prev-hint">Verificá en el equipo lo que hizo el proveedor. Medí vos primero:
        no vas a ver lo que él cargó.</div>
      ${AUDS.map(tarjetaAud).join('')}` : '';
  }

  function textoAud(a) {
    if (a.dias === null || a.dias === undefined) return 'Auditoría';
    if (a.dias < 0) return 'Vencida hace ' + (-a.dias) + (a.dias === -1 ? ' día' : ' días');
    return a.dias === 0 ? 'Vence hoy' : 'Vence en ' + a.dias + (a.dias === 1 ? ' día' : ' días');
  }

  function tarjetaAud(a) {
    return `
      <div class="prev-venc aud ${a.dias !== null && a.dias < 0 ? 'rojo' : ''}">
        <div class="prev-venc-cab">
          <span class="prev-venc-est">Auditoría · ${esc(textoAud(a))}</span>
          <span class="prev-venc-id">${esc(a.equipo_id)}</span>
        </div>
        <div class="prev-venc-tit">${esc([a.marca, nombreTipo(a.tipo)].filter(Boolean).join(' · ') || a.equipo_id)}</div>
        <div class="prev-venc-pie">
          <span class="prev-venc-ubi">${esc([a.lugar, a.piso ? 'piso ' + a.piso : '', a.ubicacion_detalle]
            .filter(Boolean).join(' · '))}</span>
          <button class="prev-venc-hist" onclick="PREV.abrirAuditoria('${esc(a.auditoria_id)}')">
            <i class="ti ti-clipboard-check"></i> Auditar</button>
        </div>
      </div>`;
  }

  /** Abre una auditoría: el equipo y solo las preguntas auditables, nada de lo declarado. */
  async function abrirAuditoria(id) {
    if (!navigator.onLine) { aviso('Sin conexión: la auditoría se abre con internet'); return; }
    try {
      const r = await api('/auditoria/' + encodeURIComponent(id) + '/detalle?rol=oficial', { timeout: 20000 });
      equipoActual = r.equipo;
      if (r.afecta_ambientes) equipoActual._afecta = r.afecta_ambientes;
      checklistActual = r.checklist || [];
      if (!checklistActual.length) { aviso('Esta auditoría no tiene preguntas para responder'); return; }
      AUD = { id: r.auditoria_id };
      respuestas = {};
      fotos = [];
      enviarCorrectivo = false;
      motivoNoCorrectivo = '';
      pedirGps();
      renderChecklist();
      mostrar('prev-pant-check');
    } catch (e) {
      aviso(e.status === 409 ? 'Esa auditoría ya se hizo' : (e.message || 'No se pudo abrir la auditoría'));
      renderInicio();
    }
  }

  async function renderVencimientos(instId) {
    const c = $('prev-vence');
    if (!c) return;
    if (SIN_EMPRESA()) { c.innerHTML = avisoSinEmpresa(); return; }
    c.innerHTML = '<div class="prev-hint">Buscando vencimientos…</div>';
    try {
      const r = await api('/semaforo?institucion=' + encodeURIComponent(instId) +
                          '&responsable=' + encodeURIComponent(FILTRO()));
      // `atencion` trae lo vencido, lo que no tiene fecha y lo que vence dentro
      // del horizonte (30 días). Lo que falta más viene solo contado
      // (verde_sin_detalle, en totales y en cada zona).
      const lista = (r.atencion || []).map((e) => prepVenc(e, instId)).sort(porPrioridad);

      // verde fuera del horizonte por lugar, para que el contador "Al día" respete el filtro
      const verdeLugar = {};
      (r.zonas || []).forEach((z) => {
        const k = z.lugar || nombreLugar(instId, z.lugar_id) || 'Sin lugar';
        verdeLugar[k] = (verdeLugar[k] || 0) + (z.verde_sin_detalle ?? z.verde ?? 0);
        verdeLugar['__adel__' + k] = (verdeLugar['__adel__' + k] || 0) + (z.adelantables || 0);
      });

      const porLugar = new Map();
      lista.forEach((e) => {
        if (!porLugar.has(e._lugar)) porLugar.set(e._lugar, []);
        porLugar.get(e._lugar).push(e);
      });
      Object.keys(verdeLugar).forEach((k) => {
        if (!k.startsWith('__adel__') && !porLugar.has(k)) porLugar.set(k, []);
      });
      const lugares = [...porLugar.entries()].map(([nombre, eqs]) => ({
        nombre, eqs,
        peor: eqs.length ? ORDEN_ESTADO[eqs[0]._est] : 9,     // la lista ya viene ordenada
        vencidos: eqs.filter((e) => e._est === 'rojo').length,
        verde: verdeLugar[nombre] || 0,
        adel: verdeLugar['__adel__' + nombre] || 0,
      })).sort((a, b) => (a.peor - b.peor) || (b.vencidos - a.vencidos) ||
        (b.eqs.length - a.eqs.length) || a.nombre.localeCompare(b.nombre));

      if (VENC && VENC.instId !== instId) { filtroLugar = ''; filtroEst = ''; }
      if (filtroLugar && !lugares.some((l) => l.nombre === filtroLugar)) filtroLugar = '';
      VENC = { r, lista, lugares, instId, alDia: null };
      if (filtroEst === 'verde') cargarAlDia();
      TAREAS.prev = lista.filter((e) => e._est !== 'verde').length;
      pintarBadge();
      pintarVencimientos();
    } catch (e) {
      c.innerHTML = `<div class="prev-hint">No se pudieron cargar los vencimientos${
        navigator.onLine ? '' : ' (sin conexión)'}. Podés escanear igual.</div>`;
    }
  }

  function prepVenc(e, instId) {
    return Object.assign({}, e, {
      _est: estadoEquipo(e),
      _lugar: e.lugar || nombreLugar(instId, e.lugar_id) || 'Sin lugar',
      _piso: e.piso || 'Sin piso',
    });
  }

  /** Los al día que vencen después de 30 días no vienen en la carga de inicio:
   *  se piden recién cuando se toca «Al día». */
  async function cargarAlDia() {
    const v = VENC;
    if (!v || v.alDia) return;
    v.alDia = 'cargando';
    try {
      const r = await api('/semaforo?institucion=' + encodeURIComponent(v.instId) +
                          '&responsable=' + encodeURIComponent(FILTRO()) + '&al_dia=1');
      v.alDia = (r.al_dia || []).map((e) => prepVenc(e, v.instId)).sort(porPrioridad);
    } catch (e) {
      v.alDia = null;
      aviso('No se pudo cargar la lista de equipos al día');
    }
    if (VENC === v) pintarVencimientos();
  }

  const buscandoAlDia = () => filtroEst === 'verde' && VENC && VENC.alDia === 'cargando';

  /** Redibuja con los filtros actuales, sin volver a pedir datos. */
  function pintarVencimientos() {
    const c = $('prev-vence');
    if (!c || !VENC) return;
    const { r, lista, lugares } = VENC;

    const enLugar = filtroLugar ? lista.filter((e) => e._lugar === filtroLugar) : lista;
    const cuenta = { rojo: 0, amarillo: 0, gris: 0, verde: 0 };
    enLugar.forEach((e) => { cuenta[e._est]++; });
    const tot = r.totales || {};
    cuenta.verde += filtroLugar
      ? ((lugares.find((l) => l.nombre === filtroLugar) || {}).verde || 0)
      : (tot.verde_sin_detalle ?? tot.verde ?? 0);

    const chipsLugar = lugares.length > 1 ? `
      <div class="prev-lugares">
        <button class="prev-lug ${filtroLugar ? '' : 'on'}" onclick="PREV.filtrarLugar(-1)">
          Todos <b>${lista.length}</b></button>
        ${lugares.map((l, i) => `
        <button class="prev-lug ${filtroLugar === l.nombre ? 'on' : ''} ${l.vencidos ? 'alerta' : ''}"
                onclick="PREV.filtrarLugar(${i})">${esc(l.nombre)} <b>${l.eqs.length}</b></button>`).join('')}
      </div>` : '';

    const contadores = `
      <div class="prev-cont">
        ${[['rojo', 'Vencidos'], ['amarillo', 'En 7 días'], ['gris', 'Sin 1er prev.'], ['verde', 'Al día']].map(([k, t]) => `
        <button class="prev-cont-i ${k} ${filtroEst === k ? 'on' : ''}" onclick="PREV.filtrarEstado('${k}')">
          <b>${cuenta[k]}</b><span>${t}</span></button>`).join('')}
      </div>
      ${filtroEst ? `<div class="prev-hint">Mostrando solo: ${esc(NOMBRE_EST[filtroEst])}.
        Tocá el número otra vez para ver todo.</div>` : ''}`;

    // «Al día» muestra también los que vencen más adelante (vienen aparte)
    const extra = filtroEst === 'verde' && Array.isArray(VENC.alDia)
      ? VENC.alDia.filter((e) => !filtroLugar || e._lugar === filtroLugar) : [];
    const visibles = (filtroEst ? enLugar.filter((e) => e._est === filtroEst) : enLugar).concat(extra);
    if (ESCRITORIO()) {
      c.innerHTML = vencEscritorio(chipsLugar, cuenta, visibles);
      if (window.FiltroTabla) FiltroTabla.activar(c.querySelector('.prev-tabla'), 'prev-venc');
      return;
    }
    if (!visibles.length) {
      c.innerHTML = chipsLugar + contadores + `<div class="prev-card prev-ok"><b>${
        buscandoAlDia() ? 'Buscando los equipos al día…' : filtroEst ? 'Nada en esta situación' : 'Todo al día'}</b>
        <p>${filtroEst ? 'Probá con otro filtro.' :
          'No hay equipos vencidos ni por vencer en los próximos 30 días.'}</p></div>`;
      return;
    }

    const cuerpo = lugares
      .filter((l) => !filtroLugar || l.nombre === filtroLugar)
      .map((l) => {
        const eqs = l.eqs.filter((e) => !filtroEst || e._est === filtroEst)
          .concat(extra.filter((e) => e._lugar === l.nombre));
        if (!eqs.length) return '';
        // pisos en orden de prioridad: el primero es el que tiene lo más urgente
        const pisos = new Map();
        eqs.forEach((e) => { if (!pisos.has(e._piso)) pisos.set(e._piso, []); pisos.get(e._piso).push(e); });
        return `
          <div class="prev-lugar">
            <i class="ti ti-map-pin"></i>${esc(l.nombre)}
            <span class="prev-lugar-n">${eqs.length}</span>
            ${l.adel ? `<span class="prev-lugar-adel">+${l.adel} se pueden adelantar</span>` : ''}
          </div>
          ${[...pisos.entries()].map(([piso, items]) => `
            <div class="prev-piso">${esc(/^\d+$/.test(piso) ? 'Piso ' + piso : piso)}
              <span>${items.length}</span></div>
            ${items.map(tarjetaVenc).join('')}`).join('')}`;
      }).join('');

    c.innerHTML = chipsLugar + contadores + cuerpo;
  }

  /** Versión computadora: resumen en tarjetas grandes y una sola tabla. */
  function vencEscritorio(chipsLugar, cuenta, visibles) {
    const tarjetas = `<div class="prev-esc-cont">${[['rojo', 'Vencidos o sin fecha'],
      ['amarillo', 'Vencen en 7 días'], ['gris', 'Sin 1er preventivo'], ['verde', 'Al día']].map(([k, t]) => `
      <button class="prev-esc-c ${k} ${filtroEst === k ? 'on' : ''}" onclick="PREV.filtrarEstado('${k}')">
        <span>${t}</span><b>${cuenta[k]}</b></button>`).join('')}</div>`;
    if (!visibles.length) {
      return chipsLugar + tarjetas + `<div class="prev-card prev-ok"><b>${
        buscandoAlDia() ? 'Buscando los equipos al día…' : filtroEst ? 'Nada en esta situación' : 'Todo al día'}</b></div>`;
    }
    const filas = visibles.map((e) => `
      <tr class="${e._est}">
        <td class="prev-t-id">${esc(e.equipo_id)}</td>
        <td>${esc([e.marca, nombreTipo(e.tipo)].filter(Boolean).join(' · ') || '—')}</td>
        <td>${esc(e._lugar)}</td>
        <td>${esc(/^\d+$/.test(e._piso) ? 'Piso ' + e._piso : e._piso)}</td>
        <td class="prev-t-ubi">${esc(e.ubicacion_detalle || '—')}</td>
        <td data-v="${esc(NOMBRE_EST_CORTO[e._est])}" data-s="${e.dias_restantes == null ? -99999 : e.dias_restantes}">
          <span class="prev-t-est ${e._est}">${esc(textoVenc(e))}</span></td>
        <td class="prev-t-acc"><button class="prev-t-hist" onclick="PREV.verHistorial('${esc(e.equipo_id)}')">
          <i class="ti ti-history"></i> Historial</button></td>
      </tr>`).join('');
    return chipsLugar + tarjetas + `
      <div class="prev-tabla-w"><table class="prev-tabla">
        <thead><tr><th>Código</th><th>Equipo</th><th>Lugar</th><th>Piso</th>
          <th>Ubicación</th><th>Estado</th><th data-nofiltro></th></tr></thead>
        <tbody>${filas}</tbody></table></div>
      ${filtroEst === 'verde' ? '' : `<div class="prev-hint">Se listan los vencidos, los que no tienen
        fecha y los que vencen en los próximos 30 días. Tocá «Al día» para ver todos los demás.</div>`}`;
  }

  /** Abre el checklist escribiendo el código de la etiqueta (computadora sin cámara). */
  function abrirCodigo() {
    const v = (($('prev-cod-esc') || {}).value || '').trim();
    if (!v) return;
    cerrarEscaner();
    resolverCodigo(v);
  }

  const NOMBRE_EST_CORTO = { rojo: 'Vencido o sin fecha', amarillo: 'Vence en 7 días', gris: 'Sin 1er preventivo', verde: 'Al día' };
  const NOMBRE_EST = { rojo: 'vencidos o sin fecha', amarillo: 'vencen en 7 días o menos',
    gris: 'sin primer preventivo', verde: 'al día' };

  function tarjetaVenc(e) {
    return `
      <div class="prev-venc ${e._est}">
        <div class="prev-venc-cab">
          <span class="prev-venc-est">${esc(textoVenc(e))}</span>
          <span class="prev-venc-id">${esc(e.equipo_id)}</span>
        </div>
        <div class="prev-venc-tit">${esc([e.marca, nombreTipo(e.tipo)].filter(Boolean).join(' · ') || e.equipo_id)}</div>
        <div class="prev-venc-pie">
          <span class="prev-venc-ubi">${esc(e.ubicacion_detalle || '')}</span>
          <button class="prev-venc-hist" onclick="PREV.verHistorial('${esc(e.equipo_id)}')">
            <i class="ti ti-history"></i> Ver historial</button>
        </div>
      </div>`;
  }

  function filtrarLugar(i) {
    filtroLugar = i >= 0 && VENC && VENC.lugares[i] ? VENC.lugares[i].nombre : '';
    pintarVencimientos();
  }
  function filtrarEstado(k) {
    filtroEst = filtroEst === k ? '' : k;
    if (filtroEst === 'verde') cargarAlDia();
    pintarVencimientos();
  }

  /* ---- preguntas propias del tipo ----
     Se piden una sola vez, al dar de alta (tipo de matafuego, agente, etc.).
     Las define Franco en Checklists → «Datos del alta»; acá solo se dibujan. */
  // cada pantalla lleva su propio prefijo: el alta y la corrección conviven en el
  // DOM y, con el mismo id, getElementById leería los campos de la otra
  const PREF_ALTA = 'prev-da-';
  const PREF_EDITAR = 'prev-de-';
  const idDato = (c, pref) => pref + c.campo_id;
  const altaDeTipo = (tipoId) => (tipoDe(tipoId) || {}).alta || [];
  // Marca, capacidad, compresores y referencias eran preguntas fijas. Cuando el tipo ya
  // las tiene como preguntas del alta (editables desde el creador), se piden por ahí.
  const pideEnAlta = (tipoId, id) => altaDeTipo(tipoId).some((c) => c.campo_id === id);

  /** Dibuja las preguntas; `datos` precarga las respuestas cuando se corrige. */
  function datosHtml(campos, datos, pref) {
    datos = datos || {};
    return (campos || []).map((c) => {
      const v = datos[c.campo_id];
      const rotulo = esc(c.etiqueta) + (c.unidad ? ` (${esc(c.unidad)})` : '') + (c.requerido ? ' *' : '');
      const elegir = (opts) => `<select id="${esc(idDato(c, pref))}" class="prev-input">
        <option value="">Elegí…</option>${opts}</select>`;
      let campo;
      if (c.tipo_campo === 'opciones') {
        campo = elegir(c.opciones.map((o) =>
          `<option value="${esc(o.v)}"${String(v) === o.v ? ' selected' : ''}>${esc(o.t)}</option>`).join(''));
      } else if (c.tipo_campo === 'si_no') {
        campo = elegir(`<option value="true"${String(v) === 'true' ? ' selected' : ''}>Sí</option>` +
          `<option value="false"${String(v) === 'false' ? ' selected' : ''}>No</option>`);
      } else if (c.tipo_campo === 'numero') {
        campo = `<input id="${esc(idDato(c, pref))}" class="prev-input" type="number" inputmode="decimal"
                        step="any" value="${v == null ? '' : esc(v)}">`;
      } else {
        campo = `<input id="${esc(idDato(c, pref))}" class="prev-input" maxlength="120"
                        value="${v == null ? '' : esc(v)}">`;
      }
      return `<label class="prev-lbl">${rotulo}</label>${campo}` +
        (c.ayuda ? `<div class="prev-hint">${esc(c.ayuda)}</div>` : '');
    }).join('');
  }

  /** Lo escrito en esas preguntas: { datos, faltan }. Un vacío viaja como '' (borra el dato). */
  function leerDatos(campos, pref) {
    const datos = {};
    const faltan = [];
    for (const c of campos || []) {
      const el = $(idDato(c, pref));
      const v = el ? String(el.value).trim() : '';
      datos[c.campo_id] = v;
      if (c.requerido && !v) faltan.push(c.etiqueta);
    }
    return { datos, faltan };
  }

  /** Lo cargado en el alta, legible: "Polvo ABC · 5 kg". */
  function resumenDatos(eq) {
    const datos = (eq && eq.datos) || {};
    return altaDeTipo(eq && eq.tipo).map((c) => {
      const v = datos[c.campo_id];
      if (v === undefined || v === null || v === '') return '';
      if (c.tipo_campo === 'si_no') return `${c.etiqueta}: ${String(v) === 'true' ? 'sí' : 'no'}`;
      if (c.tipo_campo === 'opciones') {
        const o = c.opciones.find((x) => x.v === String(v));
        return o ? o.t : String(v);
      }
      return c.unidad ? `${v} ${c.unidad}` : String(v);
    }).filter(Boolean).join(' · ');
  }

  /* ---- alta de equipo ---- */
  function abrirAlta(id) {
    // Los bloques de función (fn_generacion, fn_terminal, ...) son abstractos:
    // existen para heredar, no para dar de alta un equipo. Se reconocen porque
    // no tienen prefijo_qr, que es lo que hace falta para armar un equipo_id.
    const tiposAlta = TIPOS.filter((t) => t.prefijo_qr);
    equipoActual = { equipo_id: id, _alta: true };

    // El tipo lo define la etiqueta, no el técnico: ICR-AE-0003 es una
    // condensadora y no puede ser otra cosa. Dejarlo elegible fue un error que
    // ya costó equipos cargados con el tipo equivocado, invisibles para la app
    // y corregibles solo a mano en la planilla.
    const prefijo = (String(id).split('-')[1] || '').toUpperCase();
    const coincide = tiposAlta.find((t) => String(t.prefijo_qr).toUpperCase() === prefijo);

    if (!coincide) {
      // sin tipo no se puede armar el checklist: mejor frenar que cargar mal
      $('prev-alta-cuerpo').innerHTML = `
        <div class="prev-card prev-warn">
          <b>No se reconoce el código</b>
          <p>El código <b>${esc(id)}</b> usa el prefijo <b>${esc(prefijo || '—')}</b>,
             que no corresponde a ningún tipo de equipo cargado.</p>
          <p>Revisá que la etiqueta sea de este sistema. Si es un tipo nuevo, hay que
             darlo de alta en la planilla antes de poder usar sus etiquetas.</p>
        </div>`;
      mostrar('prev-pant-alta');
      return;
    }

    // La institución también la define la etiqueta, no la que está elegida en el
    // celular: una etiqueta SP solo puede cargarse en lugares de Sanatorio Parque.
    const inst = instDeEtiqueta(id);
    if (!inst) {
      $('prev-alta-cuerpo').innerHTML = `
        <div class="prev-card prev-warn">
          <b>No se reconoce la institución</b>
          <p>El código <b>${esc(id)}</b> no empieza con el código de ninguna institución.
             Revisá la etiqueta y, con internet, volvé a intentar.</p>
        </div>`;
      mostrar('prev-pant-alta');
      return;
    }
    const instId = String(inst.v);
    equipoActual._inst = instId;
    const otraInst = String(cfg.institucion) !== instId;

    const sugerido = coincide.tipo_id;

    $('prev-alta-cuerpo').innerHTML = `
      <div class="prev-card prev-warn">
        <b>Equipo nuevo</b>
        <p>El código <b>${esc(id)}</b> no está en el sistema. Se da de alta ahora,
           en el momento, y queda listo para el preventivo.</p>
      </div>
      ${altaSinServidor ? `<div class="prev-card prev-warn">
        <b>Sin internet</b>
        <p>No se pudo confirmar si este equipo ya estaba cargado. Cargalo igual: queda
           guardado en el celular y, si ya existía, al enviarse se usa el que ya está.</p>
      </div>` : ''}
      ${otraInst ? `<div class="prev-card prev-warn">
        <b>La etiqueta es de ${esc(inst.t)}</b>
        <p>Tenés elegida otra institución. Si el equipo no está en ${esc(inst.t)},
           no lo des de alta: usá una etiqueta de la institución donde está.</p>
      </div>` : ''}
      <label class="prev-lbl">Institución</label>
      <div class="prev-in-fijo">${esc(inst.t)}</div>
      <label class="prev-lbl">Tipo de equipo</label>
      <div class="prev-in-fijo">${esc(coincide.nombre || sugerido)}</div>
      <input type="hidden" id="prev-a-tipo" value="${esc(sugerido)}">
      <div class="prev-hint">Lo define el código de la etiqueta
        (<b>${esc(prefijo)}</b>). Si no corresponde, la etiqueta está mal:
        usá una del tipo correcto.</div>

      ${ROL === 'oficial' ? `
      <label class="prev-lbl">¿Quién lo mantiene?</label>
      <select id="prev-a-emp" class="prev-input">
        <option value="">Personal propio</option>
        ${proveedoresZammad().map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}
      </select>
      <div class="prev-hint">Si lo mantiene una empresa, desde el alta aparece en la app de esa empresa.</div>`
      : `<div class="prev-hint" style="margin-top:12px">Queda a nombre de <b>${esc(EMPRESA())}</b>.</div>`}
      <div id="prev-a-emp-aviso"></div>

      ${pideEnAlta(coincide.tipo_id, 'marca') ? '' : `<label class="prev-lbl">Marca</label>
      <input id="prev-a-marca" class="prev-input" maxlength="40"
             placeholder="${esc(ejemplosDe(coincide)[0])}">`}

      ${pideEnAlta(coincide.tipo_id, 'capacidad') ? '' : `<label class="prev-lbl">Capacidad</label>
      <input id="prev-a-cap-eq" class="prev-input" maxlength="30"
             placeholder="${esc(ejemplosDe(coincide)[1])}">`}

      ${datosHtml(coincide.alta, null, PREF_ALTA)}

      <label class="prev-lbl">Lugar</label>
      <select id="prev-a-lugar" class="prev-input" onchange="PREV.lugarCambio()">
        ${lugaresDe(instId).map((l) => `<option value="${esc(l.v)}">${esc(l.t)}</option>`).join('')}
      </select>

      <label class="prev-lbl">Piso</label>
      <select id="prev-a-piso" class="prev-input">
        ${pisos().map((p) => `<option value="${esc(p.v)}">${esc(p.t)}</option>`).join('')}
      </select>

      <label class="prev-lbl">Dónde está exactamente</label>
      <input id="prev-a-det" class="prev-input" placeholder="Ej: Habitación 312, pared norte">

      <label class="prev-lbl">Cada cuántos días se hace</label>
      <input id="prev-a-per" class="prev-input" type="number" inputmode="numeric" min="1" max="730">

      <label class="prev-lbl">Criticidad del ambiente</label>
      <select id="prev-a-crit" class="prev-input">
        <option value="normal">Normal</option>
        <option value="critico">Crítico (quirófano, terapia, laboratorio)</option>
      </select>
      <div class="prev-hint">Es del ambiente, no del equipo: el mismo modelo puede
        ser crítico en un quirófano y normal en una oficina.</div>

      <div id="prev-a-extra"></div>

      ${esClima(coincide.funcion) ? `
      <label class="prev-lbl" id="prev-a-vinc-lbl">¿A qué unidad exterior está conectada?</label>
      <select id="prev-a-padre" class="prev-input">
        <option value="">Ninguna / es autónomo</option>
      </select>
      <div class="prev-hint" id="prev-a-vinc-hint">Buscando equipos cercanos…</div>` : ''}

      <button class="prev-btn prev-grande" onclick="PREV.guardarAlta()">
        <i class="ti ti-check"></i> Dar de alta y seguir
      </button>`;
    altaTipoCambio();
    mostrar('prev-pant-alta');
    if (esClima(coincide.funcion)) cargarVinculosAlta(coincide);
    sugerirEmpresa();
  }

  /**
   * En un lugar puede haber equipos del mismo tipo de dos empresas, así que la
   * empresa no se adivina por el tipo: se mira quién mantiene los que ya están
   * cargados en ese lugar. Con una sola empresa se sugiere (al oficial se le
   * preelige; al técnico se le avisa si no es la suya). Con dos o más, o sin
   * vecinos, no se sugiere nada y se elige a mano, como antes.
   */
  let sugEmpresa = null;
  async function sugerirEmpresa() {
    const lugar = ($('prev-a-lugar') || {}).value;
    const tipo = ($('prev-a-tipo') || {}).value;
    const caja = $('prev-a-emp-aviso');
    sugEmpresa = null;
    if (caja) caja.innerHTML = '';
    if (!lugar || !tipo || !navigator.onLine) return;
    let r;
    try {
      r = await api('/empresa-sugerida?lugar=' + encodeURIComponent(lugar) +
        '&tipo=' + encodeURIComponent(tipo), { timeout: 15000 });
    } catch (e) { return; }                       // sin dato no se sugiere: el alta sigue igual
    // si mientras tanto cambió el lugar, esta respuesta ya no vale
    if (!r || !$('prev-a-lugar') || $('prev-a-lugar').value !== lugar) return;
    sugEmpresa = r;
    const el = $('prev-a-emp-aviso');
    const lista = (r.empresas || []).map((e) => `<b>${esc(e.nombre)}</b> (${e.equipos})`)
      .concat(r.personal_propio ? [`<b>personal propio</b> (${r.personal_propio})`] : []);
    if (!lista.length || !el) return;

    if (ROL === 'oficial') {
      const sel = $('prev-a-emp');
      if (r.unica && sel) {
        const clave = claveEmpresa(r.sugerida);
        const op = [...sel.options].find((o) => claveEmpresa(o.value) === clave);
        sel.value = op ? op.value : '';
        el.innerHTML = `<div class="prev-hint">En este lugar los equipos de este tipo los mantiene
          ${lista[0]}. Ya quedó elegida; cambiala si este es distinto.</div>`;
      } else if (!r.unica) {
        el.innerHTML = `<div class="prev-card prev-warn"><b>Hay más de una empresa en este lugar</b>
          <p>Para este tipo de equipo: ${lista.join(' y ')}. Elegí cuál mantiene este equipo.</p></div>`;
      }
      return;
    }
    // técnico de un proveedor: el equipo queda a nombre de su empresa
    if (suEmpresaEnSugerencia(r)) return;
    el.innerHTML = `<div class="prev-card prev-warn"><b>Ojo: este lugar es de otra empresa</b>
      <p>Los equipos de este tipo acá los mantiene ${lista.join(' y ')}. Si este equipo es
         de ellos, no lo des de alta vos: quedaría a nombre de ${esc(EMPRESA())} y ellos no
         podrían trabajarlo.</p></div>`;
  }
  /** ¿La empresa del técnico es una de las que ya mantienen equipos de este tipo en el lugar? */
  const suEmpresaEnSugerencia = (r) => (r.empresas || []).some((e) => e.clave === claveEmpresa(EMPRESA()));

  /**
   * Lo que es propio de la climatización (de qué unidad depende, ejemplos de
   * frigorías) no se le pregunta a un ascensor, un generador o una UPS.
   * La función la define el tipo en el catálogo.
   */
  const FUNCIONES_CLIMA = ['generacion', 'distribucion', 'terminal', 'tratamiento_aire'];
  const esClima = (funcion) => FUNCIONES_CLIMA.includes(funcion);
  const EJEMPLOS = {
    GE: ['Ej: Caterpillar, Cummins, Perkins', 'Ej: 250 kVA'],
    UP: ['Ej: APC, Eaton, Vertiv', 'Ej: 10 kVA'],
    HE: ['Ej: Gafa, Patrick, Whirlpool', 'Ej: 300 litros'],
    AS: ['Ej: Otis, Schindler, Thyssenkrupp', 'Ej: 8 personas · 600 kg'],
  };
  function ejemplosDe(tipo) {
    const t = tipo || {};
    if (esClima(t.funcion)) return ['Ej: Surrey, Carrier, BGH', 'Ej: 3000 frigorías, 12000 BTU, 5 TR'];
    return EJEMPLOS[String(t.prefijo_qr || '').toUpperCase()] ||
      ['Ej: la marca que figura en la chapa', 'Ej: potencia o tamaño que figura en la chapa'];
  }

  /**
   * Llena el selector de vínculo consultando al SERVIDOR.
   *
   * Antes se armaba con el inventario guardado en el celular, y por eso parecía
   * que solo podía vincular quien había cargado el otro equipo: si lo cargó un
   * compañero hace diez minutos, este teléfono todavía no lo tenía.
   */
  async function cargarVinculosAlta(tipo) {
    const sel = $('prev-a-padre');
    const lbl = $('prev-a-vinc-lbl');
    const hint = $('prev-a-vinc-hint');
    if (!sel) return;

    const alimenta = tipo && ['generacion', 'distribucion'].includes(tipo.funcion);
    if (lbl) {
      lbl.textContent = alimenta
        ? '¿A qué equipo alimenta? (se puede vincular después)'
        : '¿A qué unidad exterior está conectada?';
    }

    // los candidatos se buscan por el lugar elegido, que es donde van a estar
    const lugarSel = $('prev-a-lugar');
    const textoLugar = lugarSel && lugarSel.selectedOptions[0]
      ? lugarSel.selectedOptions[0].textContent.split('(')[0].trim() : '';

    try {
      const r = await api('/equipos?limite=50&q=' + encodeURIComponent(textoLugar) +
        '&responsable=' + encodeURIComponent(FILTRO()));
      const lista = (r.equipos || []).filter((x) => (alimenta
        ? ['terminal', 'tratamiento_aire'].includes(x.funcion)
        : ['generacion', 'distribucion'].includes(x.funcion)));

      sel.innerHTML = '<option value="">Ninguna / es autónomo</option>' +
        lista.map((x) => `<option value="${esc(x.equipo_id)}">${esc(x.equipo_id)} · ${
          esc(x.ubicacion_detalle || x.lugar || '')}</option>`).join('');

      if (hint) {
        hint.textContent = lista.length
          ? `${lista.length} equipo(s) cerca. Si el que buscás no está, podés vincularlo ` +
            'después desde el historial.'
          : 'No se encontró ninguno cerca. Se puede vincular después desde el historial.';
      }
    } catch (e) {
      if (hint) hint.textContent = 'No se pudo buscar. Se puede vincular después.';
    }
  }

  function altaTipoCambio() {
    const t = tipoDe($('prev-a-tipo').value);
    $('prev-a-per').value = (t && t.periodicidad_default) || 90;
    // El consumo de referencia se lee de la chapa UNA vez, en el alta.
    // Después el técnico solo mide el real y el sistema compara solo.
    const campos = (t && t.campos) || [];
    const tid = t && t.tipo_id;
    const pideRef = campos.some((c) => c.dispara && c.dispara.ref === 'ref_consumo_a') && !pideEnAlta(tid, 'ref_consumo_a');
    const pideCap = campos.some((c) => c.dispara && c.dispara.ref === 'ref_capacitor_uf') && !pideEnAlta(tid, 'ref_capacitor_uf');
    const repite = campos.some((c) => c.repetir_por === 'cant_compresores') && !pideEnAlta(tid, 'cant_compresores');

    $('prev-a-extra').innerHTML = (pideRef ? `
      ${repite ? `<label class="prev-lbl">¿Cuántos compresores tiene?</label>
      <input id="prev-a-comp" class="prev-input" type="number" inputmode="numeric"
             min="1" max="12" value="1" oninput="PREV.altaCompresores()">` : ''}
      <label class="prev-lbl" id="prev-a-ref-lbl">Consumo nominal del compresor (chapa)</label>
      <input id="prev-a-ref" class="prev-input" type="text" inputmode="decimal"
             placeholder="Amperes">
      <div class="prev-hint" id="prev-a-ref-hint">Se carga una sola vez. Después solo
        medís el consumo real y la app compara.</div>` : '') +
      (pideCap ? `
      <label class="prev-lbl">Capacidad nominal del capacitor</label>
      <input id="prev-a-cap" class="prev-input" type="number" inputmode="decimal"
             step="0.5" placeholder="µF">
      <div class="prev-hint">Está impresa en el propio capacitor. Se carga una sola vez:
        después la app avisa cuando la capacidad medida cae.</div>` : '');
  }

  /** Con varios compresores, la referencia se carga como lista "18;18;14". */
  function altaCompresores() {
    const n = Math.max(1, Number(($('prev-a-comp') || {}).value) || 1);
    const lbl = $('prev-a-ref-lbl');
    const hint = $('prev-a-ref-hint');
    if (!lbl) return;
    if (n > 1) {
      lbl.textContent = `Consumo nominal de cada compresor (${n}, separados por ;)`;
      if (hint) hint.textContent = 'Ejemplo: 18;18;14. Si son todos iguales, alcanza con uno.';
      $('prev-a-ref').placeholder = '18;18;14';
    } else {
      lbl.textContent = 'Consumo nominal del compresor (chapa)';
      if (hint) hint.textContent = 'Se carga una sola vez. Después solo medís el consumo real.';
      $('prev-a-ref').placeholder = 'Amperes';
    }
  }

  async function guardarAlta() {
    const instId = equipoActual._inst;
    const lugarId = $('prev-a-lugar').value;
    const pisoId = $('prev-a-piso').value;
    const ref = $('prev-a-ref');
    const lectura = leerDatos(altaDeTipo($('prev-a-tipo').value), PREF_ALTA);
    if (lectura.faltan.length) {
      aviso('Falta completar: ' + lectura.faltan.slice(0, 3).join(', ') + (lectura.faltan.length > 3 ? '…' : ''));
      return;
    }
    const cuerpo = {
      equipo_id: equipoActual.equipo_id,
      tipo: $('prev-a-tipo').value,
      datos: lectura.datos,
      institucion: nombreInst(instId), institucion_id: Number(instId),
      lugar: nombreLugar(instId, lugarId), lugar_id: Number(lugarId),
      piso: nombrePiso(pisoId), piso_id: Number(pisoId),
      ubicacion_detalle: $('prev-a-det').value.trim(),
      marca: ($('prev-a-marca') || {}).value ? $('prev-a-marca').value.trim() : '',
      capacidad: ($('prev-a-cap-eq') || {}).value ? $('prev-a-cap-eq').value.trim() : '',
      // el oficial elige quién lo mantiene; el proveedor siempre es su empresa
      responsable: ROL === 'oficial' ? (($('prev-a-emp') || {}).value ? 'externo' : 'oficial') : POLITICA(),
      empresa: ROL === 'oficial' ? (($('prev-a-emp') || {}).value || '') : EMPRESA(),
      periodicidad_dias: Number($('prev-a-per').value) || 90,
      criticidad: ($('prev-a-crit') || {}).value || 'normal',
      equipo_padre: ($('prev-a-padre') || {}).value || '',
      cant_compresores: Number(($('prev-a-comp') || {}).value) || null,
      // se manda tal cual: puede ser un valor o una lista "18;18;14"
      ref_consumo_a: ref ? (ref.value || '').trim() : '',
      ref_capacitor_uf: ($('prev-a-cap') || {}).value || '',
      usuario: FIRMA(),
    };

    // un técnico que da de alta en un lugar de otra empresa: se le pide confirmar,
    // porque el equipo queda a su nombre y la empresa que corresponde lo ve bloqueado
    if (ROL !== 'oficial' && sugEmpresa && (sugEmpresa.empresas.length || sugEmpresa.personal_propio) &&
        !suEmpresaEnSugerencia(sugEmpresa) &&
        !window.confirm('En este lugar los equipos de este tipo los mantiene otra empresa.\n\n' +
          '¿Seguro que este equipo es de ' + EMPRESA() + '?')) return;
    // un nivel de empresa sin empresa cargada no lo puede hacer nadie
    const planAlta = (tipoDe(cuerpo.tipo) || {}).plan || [];
    if (ROL === 'oficial' && planAlta.some((n) => n.responsable === 'externo') && !cuerpo.empresa) {
      aviso('Elegí la empresa que hace el preventivo «' + planAlta.filter((n) => n.responsable === 'externo')[0].nombre + '».');
      return;
    }
    if (!navigator.onLine || altaPendiente(cuerpo.equipo_id)) return altaEnCola(cuerpo, '');
    try {
      $('prev-pant-alta').classList.add('cargando');
      const r = await api('/equipo', { method: 'POST', body: cuerpo });
      porVerificar(cuerpo).catch(() => {});
      // con plan de niveles, el equipo recién creado se pide de nuevo: trae sus niveles
      let ficha = null;
      if (((tipoDe(cuerpo.tipo) || {}).plan || []).length) {
        try { ficha = await api('/equipo/' + encodeURIComponent(cuerpo.equipo_id) + '?responsable=' + encodeURIComponent(FILTRO()), { timeout: 15000 }); }
        catch (e) { ficha = null; }
      }
      // se guarda con su función: si no, una condensadora recién creada no
      // aparecía como opción de "equipo padre" hasta refrescar el inventario
      const tipoNuevo = tipoDe(cuerpo.tipo);
      const nuevo = Object.assign({}, cuerpo, {
        funcion: (tipoNuevo && tipoNuevo.funcion) || '',
        empresa_clave: claveEmpresa(cuerpo.empresa),
      }, ficha ? ficha.equipo : {});
      // al inventario del celular solo entra si es de quien lo carga
      const esMioNuevo = ficha && ficha.equipo.niveles ? nivelesMios(ficha.equipo).length > 0
        : cuerpo.responsable === POLITICA();
      // el inventario en memoria es el de la institución elegida: uno de otra no entra
      if (String(cfg.institucion) === instId) {
        if (esMioNuevo && !esAjeno(nuevo)) INVENTARIO.push(nuevo);
        await dbSet('kv', { time: Date.now(), equipos: INVENTARIO }, claveInventario(instId));
      }
      resultado('ok', equipoActual.equipo_id + ' dado de alta',
        'Ahora completá y guardá el preventivo. La app confirma sola que quedó en la planilla.', { ms: 2600 });
      abrirChecklist(Object.assign({}, cuerpo, ficha ? ficha.equipo : {}, { tipo: cuerpo.tipo },
        ficha ? { _checklist: ficha.checklist, _nivel: ficha.nivel } : {}));
    } catch (e) {
      // ya lo había cargado otro celular: se abre ese equipo en vez de frenar
      if (e.status === 409) {
        aviso('Ese equipo ya estaba cargado. Se abre su checklist.');
        resolverCodigo(equipoActual.equipo_id);
        return;
      }
      // un corte o un servidor que no responde no es culpa del dato: al celular
      const permanente = e.status >= 400 && e.status < 500 && e.status !== 429;
      if (!permanente) return altaEnCola(cuerpo, e.message);
      resultado('error', 'No se dio de alta', (e.message || 'Error desconocido') +
        '. El equipo NO quedó cargado. Corregí y volvé a guardar: lo que cargaste sigue en pantalla.');
    } finally {
      $('prev-pant-alta').classList.remove('cargando');
    }
  }

  /* ---- niveles de preventivo ----
     Un equipo de un tipo con plan trae `niveles` (mensual, mayor...). Cada persona ve
     solo los que le tocan: el oficial los suyos, la empresa los de empresa. Al
     registrar uno, el servidor deja cumplidos los menores. */
  let nivelActual = null;      // null = equipo sin plan de niveles
  const esMio = (n) => (ROL === 'oficial' ? n.responsable === 'oficial' : n.responsable === 'externo');
  const nivelesMios = (eq) => ((eq && eq.niveles) || []).filter(esMio);
  const planDe = (eq) => { const t = tipoDe(eq.tipo); return (t && t.plan) || []; };
  const nombreNivelDe = (eq, n) => { const x = ((eq && eq.niveles) || []).find((y) => y.nivel === n); return x ? x.nombre : 'Nivel ' + n; };

  /** Preguntas del nivel: las de ese nivel (y las menores si hereda) y las de todos. */
  function preguntasDeNivel(campos, plan, nivel) {
    const p = plan.find((x) => x.nivel === nivel);
    return campos.filter((c) => {
      if (c.nivel === undefined) return true;                  // catálogo viejo en el celular: sin filtrar
      if (c.nivel === 'todos' || c.tipo_campo === 'foto' || c.campo_id === 'observaciones') return true;
      return p && p.hereda ? Number(c.nivel) <= nivel : Number(c.nivel) === nivel;
    });
  }
  function checklistDeNivel(eq, nivel) {
    if (eq._checklist && eq._nivel === nivel) return eq._checklist;
    const t = tipoDe(eq.tipo);
    return expandir(preguntasDeNivel((t && t.campos) || [], planDe(eq), nivel), eq);
  }
  /** Qué niveles quedan cumplidos al hacer `nivel`, según el plan. */
  function cubiertosPor(eq, nivel) {
    const plan = planDe(eq);
    const p = plan.find((x) => x.nivel === nivel);
    const menores = plan.filter((x) => x.nivel < nivel).map((x) => x.nivel);
    return p && p.cubre ? menores.filter((n) => p.cubre.includes(n)) : menores;
  }
  function cambiarNivel(n) {
    if (!equipoActual || n === nivelActual) return;
    nivelActual = n;
    checklistActual = checklistDeNivel(equipoActual, n);
    renderChecklist();
  }
  /** Con lo que acaba de contestar el servidor, deja el equipo del celular al día. */
  function actualizarLocalNiveles(local, r) {
    local.niveles = r.niveles;
    const mios = nivelesMios(local);
    if (!mios.length) return;
    const orden = { rojo: 3, amarillo: 2, gris: 1, verde: 0 };
    const peor = mios.reduce((a, b) => (orden[b.semaforo] > orden[a.semaforo] ||
      (orden[b.semaforo] === orden[a.semaforo] && (b.dias_restantes ?? 1e9) < (a.dias_restantes ?? 1e9)) ? b : a));
    const pedibles = mios.filter((n) => n.semaforo === 'rojo' || n.semaforo === 'amarillo' || n.adelantable);
    local.nivel_sugerido = (pedibles.length ? pedibles.reduce((a, b) => (b.nivel > a.nivel ? b : a)) : mios[0]).nivel;
    local.nivel_pendiente = peor.nivel;
    local.proximo_venc = peor.proximo_venc;
    local.dias_restantes = peor.dias_restantes;
    local.semaforo = peor.semaforo;
    local.adelantable = !!(mios.find((n) => n.nivel === local.nivel_sugerido) || {}).adelantable;
  }

  /* ---- checklist ---- */
  function abrirChecklist(eq) {
    equipoActual = eq;
    nivelActual = null;
    AUD = null;
    respuestas = {};
    fotos = [];
    enviarCorrectivo = true;
    motivoNoCorrectivo = '';
    // Si el equipo vino del servidor, el checklist ya llega expandido. Si salió
    // del caché local (que es el caso normal, sin señal), se expande acá con la
    // misma regla.
    const t = tipoDe(eq.tipo);
    const mios = nivelesMios(eq);
    if (mios.length && !AUD) {
      // el nivel que se ofrece es el que calculó el servidor; si no es de esta persona, el primero suyo
      nivelActual = eq._nivel || (mios.some((n) => n.nivel === eq.nivel_sugerido) ? eq.nivel_sugerido : mios[0].nivel);
      checklistActual = checklistDeNivel(eq, nivelActual);
    } else {
      checklistActual = eq._checklist || expandir((t && t.campos) || [], eq);
    }
    if (!checklistActual.length) {
      aviso('No hay checklist cargado para ese tipo de equipo');
      mostrar('prev-pant-inicio');
      return;
    }
    pedirGps();
    renderChecklist();
    mostrar('prev-pant-check');
  }

  /* Repite los campos marcados con repetir_por según los datos del equipo.
     repetir_por es una columna (cant_compresores) o una respuesta del alta
     («dato_fases»). Misma regla que expandirPara en el servidor: si difieren,
     el servidor no encuentra las respuestas. */
  const REPETICIONES_MAX = 12;
  const SUFIJOS_REPETICION = { dato_fases: ['fase R', 'fase S', 'fase T'] };

  function expandir(checklist, eq) {
    const datos = (eq && eq.datos) || {};
    const salida = [];
    for (const c of checklist) {
      if (!c.repetir_por) { salida.push(c); continue; }
      const col = String(c.repetir_por);
      const crudo = col.startsWith('dato_') ? datos[col.slice(5)] : (eq && eq[col]);
      const n = Math.min(REPETICIONES_MAX, Math.max(1, Math.round(Number(crudo) || 1)));
      if (n === 1) { salida.push(Object.assign({}, c, { indice: 0, repeticiones: 1 })); continue; }
      const sufijos = SUFIJOS_REPETICION[col];
      for (let i = 0; i < n; i++) {
        salida.push(Object.assign({}, c, {
          etiqueta: c.etiqueta + ' ' + ((sufijos && sufijos[i]) || i + 1), indice: i, repeticiones: n,
        }));
      }
    }
    return salida;
  }

  /* Las fotos y las observaciones vienen en todo checklist (bloque común) pero la
     pantalla las dibuja aparte, al final. Cualquier otra pregunta de texto es una
     pregunta más (ej: el código del matafuego nuevo). Una pregunta de foto no se
     dibuja: marca que la foto es obligatoria. */
  const CAMPO_OBSERVACIONES = 'observaciones';
  const esPregunta = (c) => c.tipo_campo !== 'foto' && c.campo_id !== CAMPO_OBSERVACIONES;
  const fotoObligatoria = () => checklistActual.filter((c) => c.tipo_campo === 'foto' && c.requerido);

  function renderChecklist() {
    const eq = equipoActual;
    const dias = diasA(eq.proximo_venc);
    const campos = checklistActual.filter(esPregunta);
    const fotoReq = fotoObligatoria();
    const resumen = resumenDatos(eq);

    $('prev-check-cuerpo').innerHTML = `
      <div class="prev-ficha">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        ${resumen ? `<div class="prev-ficha-sub">${esc(resumen)}</div>` : ''}
        <div class="prev-ficha-sub">${esc([eq.lugar, eq.piso ? 'piso ' + eq.piso : '',
          eq.ubicacion_detalle].filter(Boolean).join(' · '))}</div>
        ${eq._afecta ? `<div class="prev-ficha-sub">De este equipo dependen ${
          eq._afecta} ambiente${eq._afecta > 1 ? 's' : ''}</div>` : ''}
        ${nivelActual === null ? '' : `
        <div class="prev-ficha-sub">Preventivo: <b>${esc(nombreNivelDe(eq, nivelActual))}</b>${(() => {
          const c = cubiertosPor(eq, nivelActual).map((n) => nombreNivelDe(eq, n));
          return c.length ? ' · deja cumplido: ' + esc(c.join(', ')) : '';
        })()}</div>
        ${nivelesMios(eq).length > 1 ? `<div class="prev-sw">${nivelesMios(eq).map((n) => `
          <button class="prev-op ${n.nivel === nivelActual ? 'on' : ''}" onclick="PREV.cambiarNivel(${n.nivel})">${esc(n.nombre)}</button>`).join('')}</div>` : ''}`}
        ${AUD ? `<div class="prev-ficha-sub"><b>Auditoría a proveedor</b></div>`
          : eq.ultimo_preventivo
          ? `<div class="prev-ficha-sub">Último: ${esc(eq.ultimo_preventivo)}${
              dias !== null ? ` · ${dias < 0 ? 'vencido hace ' + (-dias) + ' días'
                : 'vence en ' + dias + ' días'}` : ''}</div>`
          : '<div class="prev-ficha-sub">Sin preventivos previos</div>'}
      </div>

      ${AUD ? `
      <div class="prev-hint">Respondé mirando el equipo. No hay «todo conforme»: cada
        respuesta tiene que salir de lo que ves y medís vos.</div>` : `
      <button class="prev-btn prev-sec" onclick="PREV.todoConforme()">
        <i class="ti ti-checks"></i> Todo conforme
      </button>
      <div class="prev-hint">Precarga lo que se responde por sí o no.
        Las mediciones hay que tomarlas igual.</div>`}

      <div id="prev-campos">${campos.map(campoHtml).join('')}</div>

      <label class="prev-lbl">Fotos${fotoReq.length ? ' *' : ''}${AUD ? ' (recomendada: una del equipo)' : ''}</label>
      ${fotoReq.length ? `<div class="prev-hint">Obligatoria: ${
        esc(fotoReq.map((c) => c.etiqueta).join(' · '))}</div>` : ''}
      <div id="prev-fotos" class="prev-fotos"></div>

      <label class="prev-lbl">Observaciones</label>
      <textarea id="prev-obs" class="prev-input" rows="3"
                placeholder="Opcional"></textarea>

      <div id="prev-desvios"></div>

      <button class="prev-btn prev-grande" onclick="PREV.${AUD ? 'guardarAuditoria' : 'guardarRegistro'}()">
        <i class="ti ti-device-floppy"></i> Guardar ${AUD ? 'auditoría' : 'preventivo'}
      </button>
      <div class="prev-hint" style="text-align:center">Firma: ${esc(FIRMA())}</div>`;
    pintarFotos();
    evaluarEnVivo();
  }

  /* Un campo repetido (varios compresores) guarda su respuesta como lista
     bajo el mismo campo_id. La clave de pantalla lleva el índice para que cada
     input sea independiente. */
  function leer(c) {
    const v = respuestas[c.campo_id];
    if (c.repeticiones > 1) return Array.isArray(v) ? v[c.indice] : undefined;
    return Array.isArray(v) ? v[0] : v;
  }

  function escribir(c, valor) {
    if (c.repeticiones > 1) {
      const lista = Array.isArray(respuestas[c.campo_id])
        ? respuestas[c.campo_id].slice() : [];
      while (lista.length < c.repeticiones) lista.push(null);
      lista[c.indice] = valor;
      respuestas[c.campo_id] = lista;
      return;
    }
    respuestas[c.campo_id] = valor;
  }

  const claveDe = (c) => c.campo_id + (c.repeticiones > 1 ? '__' + c.indice : '');

  function campoHtml(c) {
    const v = leer(c);
    const k = claveDe(c);
    if (c.tipo_campo === 'calculado') {
      return `<div class="prev-campo prev-calc" id="prev-c-${esc(k)}">
        <span>${esc(c.etiqueta)}</span>
        <b id="prev-v-${esc(k)}">—</b></div>`;
    }
    if (c.tipo_campo === 'numero') {
      // type=text + inputmode=decimal: el teclado numérico del celular no trae el "−",
      // y un type=number descarta el "-" suelto. El botón ± cambia el signo (heladeras, freezers).
      return `<div class="prev-campo">
        <label class="prev-lbl">${esc(c.etiqueta)}${c.unidad ? ` (${esc(c.unidad)})` : ''}</label>
        <div class="prev-num">
          <input class="prev-input" type="text" inputmode="decimal" autocomplete="off"
                 value="${v == null ? '' : esc(v)}"
                 oninput="PREV.setNum('${esc(k)}', this.value)">
          <button type="button" class="prev-signo" aria-label="Cambiar signo (más o menos)"
                  onclick="PREV.signo(this, '${esc(k)}')">±</button>
        </div>
        <div class="prev-hint" id="prev-rg-${esc(k)}" style="display:none;color:#b3261e;font-weight:600"></div>
        ${c.ayuda ? `<div class="prev-hint">${esc(c.ayuda)}</div>` : ''}</div>`;
    }
    if (c.tipo_campo === 'si_no') {
      return `<div class="prev-campo">
        <label class="prev-lbl">${esc(c.etiqueta)}</label>
        <div class="prev-ops">
          <button class="prev-op ${v === true ? 'on' : ''}"
                  onclick="PREV.set('${esc(k)}', true)">Sí</button>
          <button class="prev-op ${v === false ? 'on mal' : ''}"
                  onclick="PREV.set('${esc(k)}', false)">No</button>
        </div></div>`;
    }
    if (c.tipo_campo === 'opciones') {
      return `<div class="prev-campo">
        <label class="prev-lbl">${esc(c.etiqueta)}</label>
        <div class="prev-ops">${c.opciones.map((o) =>
          `<button class="prev-op ${v === o.v ? 'on' : ''}"
                   onclick="PREV.set('${esc(k)}', '${esc(o.v)}')">${esc(o.t)}</button>`).join('')}
        </div></div>`;
    }
    if (c.tipo_campo === 'texto') {
      return `<div class="prev-campo">
        <label class="prev-lbl">${esc(c.etiqueta)}${c.requerido ? ' *' : ''}</label>
        <input class="prev-input" maxlength="120" autocomplete="off"
               value="${v == null ? '' : esc(v)}"
               oninput="PREV.setTxt('${esc(k)}', this.value)">
        ${c.ayuda ? `<div class="prev-hint">${esc(c.ayuda)}</div>` : ''}</div>`;
    }
    return '';
  }

  /** Texto: guarda lo escrito sin volver a dibujar, o el teclado se cierra en cada letra. */
  function setTxt(clave, texto) {
    const c = checklistActual.find((x) => claveDe(x) === clave);
    if (c) escribir(c, texto);
  }

  function set(clave, valor) {
    const c = checklistActual.find((x) => claveDe(x) === clave);
    if (c) escribir(c, valor);
    else respuestas[clave] = valor;      // por si llega una clave suelta
    renderCampos();
    evaluarEnVivo();
  }

  /**
   * Campos numéricos: guarda y recalcula, pero NO vuelve a dibujar la lista.
   *
   * Redibujar destruye el input que tiene el foco y el teclado del celular se
   * cierra. Con un dígito no se nota; al tipear "24" el teclado desaparecía
   * después del 2 y había que volver a tocar el campo. Los numéricos no
   * necesitan redibujarse: el valor ya está en el DOM, lo escribió el técnico.
   */
  function setNum(clave, texto) {
    const c = checklistActual.find((x) => claveDe(x) === clave);
    const valor = texto === '' || texto === null ? null : Number(String(texto).replace(',', '.'));
    if (c) escribir(c, Number.isFinite(valor) ? valor : null);
    if (c) {
      const el = $('prev-rg-' + clave);
      const msg = c.tipo_campo === 'numero' ? fueraDeRango(c, Number.isFinite(valor) ? valor : null) : '';
      if (el) { el.textContent = msg; el.style.display = msg ? '' : 'none'; }
    }
    evaluarEnVivo();
  }

  /**
   * Límite de tipeo de una pregunta numérica (mínimo y máximo del creador).
   * Devuelve el motivo si el valor lo rompe, o '' si está bien o no hay valor.
   * Frena el error de tipeo (360 en vez de 3,6) antes de que se guarde.
   */
  function fueraDeRango(c, v) {
    if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '';
    const u = c.unidad ? ' ' + c.unidad : '';
    const lo = c.min !== null && c.min !== undefined && c.min !== '' ? Number(c.min) : null;
    const hi = c.max !== null && c.max !== undefined && c.max !== '' ? Number(c.max) : null;
    if (hi !== null && Number(v) > hi) return `Máximo ${hi}${u}. ¿Escribiste de más?`;
    if (lo !== null && Number(v) < lo) return `Mínimo ${lo}${u}. ¿Escribiste de menos?`;
    return '';
  }

  /** Botón ±: antepone o quita el "-" del campo vecino y recalcula (no redibuja, el teclado sigue abierto). */
  function signo(btn, clave) {
    const inp = btn.parentNode.querySelector('input');
    if (!inp) return;
    const t = inp.value.trim();
    inp.value = t.startsWith('-') ? t.slice(1) : '-' + t;
    inp.focus();
    setNum(clave, inp.value);
  }

  function renderCampos() {
    const campos = checklistActual.filter(esPregunta);
    const cont = $('prev-campos');
    if (cont) cont.innerHTML = campos.map(campoHtml).join('');
  }

  /**
   * Cuál es la respuesta "conforme" de un campo: la que NO dispara.
   *
   * No se puede asumir que sea siempre "sí" o siempre la primera opción. En
   * "Drenaje escurre sin pérdidas" lo conforme es sí; en "Se detectan fugas de
   * refrigerante" lo conforme es no. Precargar true en todos hacía que el botón
   * "Todo conforme" declarara que hay fugas de gas.
   * La regla de disparo ya tiene esa información, así que se deduce de ahí y no
   * puede desincronizarse.
   */
  function valorConforme(c) {
    const r = c.dispara;
    if (c.tipo_campo === 'si_no') {
      if (r && r.op === 'igual') return !(r.valor === true || r.valor === 'true');
      return true;
    }
    if (c.tipo_campo === 'opciones' && c.opciones.length) {
      const dispara = (v) => {
        if (!r) return false;
        if (r.op === 'igual') return String(v) === String(r.valor);
        if (r.op === 'en') return (r.valores || []).map(String).includes(String(v));
        return false;
      };
      const buena = c.opciones.find((o) => !dispara(o.v));
      return buena ? buena.v : c.opciones[0].v;
    }
    return undefined;
  }

  /** Precarga solo lo autocompletable. Los numéricos NUNCA: hay que medir. */
  function todoConforme() {
    for (const c of checklistActual) {
      if (!c.autocompletable) continue;
      if (c.tipo_campo !== 'si_no' && c.tipo_campo !== 'opciones') continue;
      const v = valorConforme(c);
      if (v !== undefined) escribir(c, v);
    }
    renderCampos();
    evaluarEnVivo();
    aviso('Precargado. Corregí lo que no esté conforme.');
  }

  /* Evaluación local, solo para mostrar. El valor que queda registrado es
     siempre el que calcula el servidor. */
  function evaluarFormula(formula, vals) {
    const tk = String(formula).match(/\d+\.?\d*|[A-Za-z_][A-Za-z0-9_]*|[+\-*/()]/g);
    if (!tk) return null;
    let i = 0;
    const ver = () => tk[i], comer = () => tk[i++];
    const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
    function expr() {
      let v = term();
      while (ver() === '+' || ver() === '-') {
        const o = comer(), d = term();
        if (v === null || d === null) return null;
        v = o === '+' ? v + d : v - d;
      }
      return v;
    }
    function term() {
      let v = fac();
      while (ver() === '*' || ver() === '/') {
        const o = comer(), d = fac();
        if (v === null || d === null || (o === '/' && d === 0)) return null;
        v = o === '*' ? v * d : v / d;
      }
      return v;
    }
    function fac() {
      if (ver() === '-') { comer(); const v = fac(); return v === null ? null : -v; }
      if (ver() === '(') { comer(); const v = expr(); if (ver() === ')') comer(); return v; }
      const t = comer();
      if (t === undefined) return null;
      return /^\d/.test(t) ? Number(t) : num(vals[t]);
    }
    const r = expr();
    return Number.isFinite(r) ? Math.round(r * 100) / 100 : null;
  }

  function evaluarEnVivo() {
    // contexto plano por repetición: cada compresor evalúa con sus propios valores
    const ctxDe = (indice) => {
      const o = {};
      for (const c of checklistActual) {
        const v = respuestas[c.campo_id];
        o[c.campo_id] = c.repeticiones > 1
          ? (Array.isArray(v) ? v[indice] : undefined)
          : (Array.isArray(v) ? v[0] : v);
      }
      return o;
    };

    const calculados = {};
    for (const c of checklistActual) {
      if (c.tipo_campo !== 'calculado' || !c.formula) continue;
      const v = evaluarFormula(c.formula, ctxDe(c.indice || 0));
      calculados[claveDe(c)] = v;
      const el = $('prev-v-' + claveDe(c));
      if (el) el.textContent = v === null ? '—' : v + (c.unidad || '');
    }

    const desvios = [];
    for (const c of checklistActual) {
      const r = c.dispara;
      const v = c.tipo_campo === 'calculado' ? calculados[claveDe(c)] : leer(c);
      if (!r || v === undefined || v === null || v === '') continue;
      let d = false;
      if (r.op === 'igual') d = String(v) === String(r.valor);
      else if (r.op === 'menor') d = Number(v) < Number(r.valor);
      else if (r.op === 'mayor') d = Number(v) > Number(r.valor);
      else if (r.op === 'fuera') d = (r.min != null && v < r.min) || (r.max != null && v > r.max);
      else if (r.op === 'en') d = (r.valores || []).map(String).includes(String(v));
      else if (r.op === 'llega_ref') {
        const refL = Number(refDeEquipo(r.ref));
        if (refL > 0) d = Number(v) >= refL * (Number(r.pct) || 0) / 100;
      }
      else if (r.op === 'bajo_ref') {
        // el capacitor falla por perder capacidad, no por ganarla
        const crudoB = String(refDeEquipo(r.ref));
        const partesB = crudoB.split(';');
        const refB = Number(partesB.length > 1 ? partesB[c.indice || 0] : crudoB);
        if (refB > 0) d = Number(v) < refB * (1 - (Number(r.pct) || 0) / 100);
      }
      else if (r.op === 'sobre_ref') {
        // la referencia puede venir como lista "18;18;14", una por compresor
        const crudo = String(refDeEquipo(r.ref));
        const partes = crudo.split(';');
        const ref = Number(partes.length > 1 ? partes[c.indice || 0] : crudo);
        if (ref > 0) d = Number(v) > ref * (1 + (Number(r.pct) || 0) / 100);
      }
      if (d) desvios.push(c.etiqueta);
      const box = $('prev-c-' + claveDe(c));
      if (box) box.classList.toggle('mal', d);
    }

    const cont = $('prev-desvios');
    if (cont) {
      cont.innerHTML = desvios.length && !AUD ? `
        <div class="prev-card prev-warn">
          <b>Se detectaron desvíos</b>
          <p>${desvios.map(esc).join(', ')}.</p>
          <div class="prev-sw">
            <button class="prev-op ${enviarCorrectivo ? 'on' : ''}"
                    onclick="PREV.correctivo(true)">Enviar correctivo</button>
            <button class="prev-op ${enviarCorrectivo ? '' : 'on mal'}"
                    onclick="PREV.correctivo(false)">No enviar</button>
          </div>
          <p>${enviarCorrectivo
            ? 'Se va a preparar un correctivo, que queda esperando confirmación del referente. No se abre solo.'
            : 'El desvío queda registrado igual, pero no se va a pedir ninguna reparación.'}</p>
          ${enviarCorrectivo ? '' : `
            <label class="prev-lbl">¿Por qué no hace falta?</label>
            <input id="prev-motivo-nc" class="prev-input" value="${esc(motivoNoCorrectivo)}"
                   placeholder="Ej: se corrigió en el momento"
                   oninput="PREV.motivoNoCorrectivo(this.value)">`}
        </div>` : '';
    }
  }

  /** El técnico elige si el desvío se convierte en pedido de reparación. */
  function correctivo(si) {
    enviarCorrectivo = !!si;
    if (si) motivoNoCorrectivo = '';
    evaluarEnVivo();
  }
  function setMotivoNoCorrectivo(v) { motivoNoCorrectivo = v; }

  async function guardarRegistro() {
    const faltan = checklistActual
      .filter((c) => c.requerido && c.tipo_campo !== 'calculado')
      .filter((c) => {
        if (c.tipo_campo === 'foto') return fotos.length === 0;
        if (c.campo_id === CAMPO_OBSERVACIONES) return !(($('prev-obs') || {}).value || '').trim();
        const v = leer(c);
        return v === undefined || v === null || (typeof v === 'string' && !v.trim());
      })
      .map((c) => c.etiqueta);
    if (faltan.length) {
      aviso('Falta responder: ' + faltan.slice(0, 3).join(', ') + (faltan.length > 3 ? '…' : ''));
      return;
    }
    const pasados = checklistActual
      .filter((c) => c.tipo_campo === 'numero' && fueraDeRango(c, leer(c)))
      .map((c) => `${c.etiqueta}: ${fueraDeRango(c, leer(c)).split('.')[0].toLowerCase()}`);
    if (pasados.length) {
      aviso('Revisá el valor: ' + pasados.slice(0, 2).join(' · ') + (pasados.length > 2 ? '…' : ''));
      return;
    }

    const coincide = gpsCoincide();
    const reg = {
      uuid: uuid(),
      equipo_id: equipoActual.equipo_id,
      fecha: ahoraLocal(),
      usuario: FIRMA(),
      rol: ROL,
      proveedor: PROVEEDOR(),
      respuestas: Object.assign({}, respuestas),
      observaciones: ($('prev-obs') && $('prev-obs').value.trim()) || '',
      fotos: [],
      fotos_pendientes: fotos.slice(),
      institucion_id: equipoActual.institucion_id,
      gps_lat: gps ? gps.lat : null,
      gps_lon: gps ? gps.lon : null,
      gps_ok: coincide === null ? undefined : coincide,
      origen: navigator.onLine ? 'online' : 'cola',
      crear_correctivo: enviarCorrectivo,
      motivo_no_correctivo: motivoNoCorrectivo.trim(),
    };
    if (nivelActual !== null) reg.nivel = nivelActual;

    if (!navigator.onLine || altaPendiente(reg.equipo_id)) {
      await encolar(reg);
      resultado('cola', navigator.onLine ? 'Preventivo guardado en el celular' : 'Sin internet',
        (navigator.onLine ? 'Se envía junto con el alta del equipo. ' : '') + COLA_TXT,
        { alCerrar: () => { if (navigator.onLine) sincronizar(true); volverAEscanear(); } });
      return;
    }

    try {
      $('prev-pant-check').classList.add('cargando');
      const r = await subirRegistro(reg);
      const prox = fechaCorta(r.proximo_venc);
      resultado('ok', r.resultado !== 'desvio' ? 'Preventivo guardado' : 'Guardado con desvío',
        [reg.equipo_id + ' ya figura en el sistema.',
          r.resultado === 'desvio' ? (r.correctivo_enviado ? 'Se preparó un correctivo para revisión.'
            : 'El desvío quedó registrado, sin pedido de reparación.') : '',
          prox ? 'Próximo preventivo: ' + prox + '. Mientras esté al día aparece en «Al día».' : '',
          r._fotosPend ? 'Falta subir ' + r._fotosPend + ' foto(s): quedaron en el celular.' : '',
        ].filter(Boolean).join(' '), { alCerrar: volverAEscanear, ms: r._fotosPend ? 4000 : 2200 });
      const local = buscarLocal(reg.equipo_id);
      if (local) {
        local.ultimo_preventivo = reg.fecha.slice(0, 10);
        if (r.niveles) {
          actualizarLocalNiveles(local, r);
        } else {
          local.proximo_venc = r.proximo_venc;
          local.semaforo = 'verde';
        }
      }
    } catch (e) {
      // Un error 4xx significa que el dato está mal: reintentarlo mil veces no
      // lo va a arreglar, y encolarlo en silencio deja al técnico creyendo que
      // guardó. Se muestra el motivo y se queda en la pantalla para corregir.
      const permanente = e.status >= 400 && e.status < 500 && e.status !== 429;
      if (permanente) {
        mostrarError(e);
        return;
      }
      reg.origen = 'cola';
      reg._error = e.message || 'sin conexión';
      await encolar(reg);
      resultado('cola', 'No llegó al servidor', (e.message ? 'Motivo: ' + e.message + '. ' : '') + COLA_TXT,
        { alCerrar: volverAEscanear, reintentar: () => { sincronizar(false); volverAEscanear(); } });
    } finally {
      $('prev-pant-check').classList.remove('cargando');
    }
  }

  /**
   * Guarda una auditoría. A diferencia del preventivo, TODAS las preguntas son
   * obligatorias: el servidor compara cada una con lo declarado, y una sin
   * responder no se puede comparar.
   */
  async function guardarAuditoria() {
    if (!AUD) return;
    const faltan = checklistActual
      .filter((c) => c.tipo_campo !== 'calculado')
      .filter((c) => {
        const v = leer(c);
        return v === undefined || v === null || (typeof v === 'string' && !v.trim());
      })
      .map((c) => c.etiqueta);
    if (faltan.length) {
      aviso('Falta responder: ' + faltan.slice(0, 3).join(', ') + (faltan.length > 3 ? '…' : ''));
      return;
    }
    const pasados = checklistActual
      .filter((c) => c.tipo_campo === 'numero' && fueraDeRango(c, leer(c)))
      .map((c) => `${c.etiqueta}: ${fueraDeRango(c, leer(c)).split('.')[0].toLowerCase()}`);
    if (pasados.length) {
      aviso('Revisá el valor: ' + pasados.slice(0, 2).join(' · ') + (pasados.length > 2 ? '…' : ''));
      return;
    }

    const coincide = gpsCoincide();
    const reg = {
      _tipo: 'auditoria',
      uuid: uuid(),
      auditoria_id: AUD.id,
      equipo_id: equipoActual.equipo_id,
      fecha: ahoraLocal(),
      usuario: FIRMA(),
      rol: ROL,
      respuestas: Object.assign({}, respuestas),
      observaciones: ($('prev-obs') && $('prev-obs').value.trim()) || '',
      fotos: [],
      fotos_pendientes: fotos.slice(),
      institucion_id: equipoActual.institucion_id,
      gps_lat: gps ? gps.lat : null,
      gps_lon: gps ? gps.lon : null,
      gps_ok: coincide === null ? undefined : coincide,
      origen: navigator.onLine ? 'online' : 'cola',
    };

    const terminar = () => {
      AUD = null;
      AUDS = AUDS.filter((a) => a.auditoria_id !== reg.auditoria_id);
      inicio();
    };

    if (!navigator.onLine) {
      await encolar(reg);
      resultado('cola', 'Sin internet', COLA_TXT);
      return terminar();
    }

    try {
      $('prev-pant-check').classList.add('cargando');
      const r = await subirAuditoria(reg);
      resultado('ok', 'Auditoría guardada', r.resultado === 'conforme' ? 'Resultado: conforme.'
        : r.resultado === 'no_conforme' ? 'Resultado: no conforme. Le llega al referente.'
        : 'Con observaciones. Le llega al referente.');
      terminar();
    } catch (e) {
      const permanente = e.status >= 400 && e.status < 500 && e.status !== 429;
      if (permanente) { mostrarError(e); return; }
      reg.origen = 'cola';
      reg._error = e.message || 'sin conexión';
      await encolar(reg);
      resultado('cola', 'No llegó al servidor', (e.message ? 'Motivo: ' + e.message + '. ' : '') + COLA_TXT,
        { reintentar: () => sincronizar(false) });
      terminar();
    } finally {
      $('prev-pant-check').classList.remove('cargando');
    }
  }

  /**
   * Las fotos suben ANTES que el resultado: una vez guardada la auditoría el
   * servidor no admite cambios (el uuid la hace idempotente), así que no hay
   * un segundo envío que las adjunte. Una foto que falla no frena la auditoría.
   */
  async function subirAuditoria(reg) {
    const urls = (reg.fotos || []).slice();
    for (const f of (reg.fotos_pendientes || [])) {
      try {
        const rf = await api('/foto', { method: 'POST',
          body: { base64: f.base64, nombre: f.nombre, mime: 'image/jpeg', institucion: reg.institucion_id } });
        urls.push(rf.url);
      } catch (e) { /* se guarda igual, sin esa foto */ }
    }
    const cuerpo = Object.assign({}, reg, { fotos: urls });
    ['fotos_pendientes', '_error', '_intentos', '_fotosError', '_tipo'].forEach((k) => { delete cuerpo[k]; });
    return api('/auditoria/' + encodeURIComponent(reg.auditoria_id) + '/resultado',
      { method: 'POST', body: cuerpo });
  }

  /** Muestra el motivo real del rechazo, sin encolar. */
  function mostrarError(e) {
    const faltan = e.datos && e.datos.faltan;
    const cont = $('prev-desvios');
    if (cont) {
      cont.innerHTML = `
        <div class="prev-card prev-warn" style="border-color:#c0392b;background:#fdecea">
          <b>No se guardó</b>
          <p>${esc(e.message || 'Error desconocido')}</p>
          ${faltan && faltan.length
            ? `<p>Falta responder: ${faltan.map(esc).join(', ')}.</p>` : ''}
          <p>Corregí y volvé a guardar. El registro NO se perdió.</p>
        </div>`;
      cont.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    resultado('error', 'No se guardó', (e.message || 'Error desconocido') +
      '. Corregí y volvé a guardar: lo que cargaste sigue en pantalla.');
  }

  // Al terminar un equipo, el técnico quiere el siguiente: vuelve directo al
  // escáner, sin pantallas intermedias.
  function volverAEscanear() {
    cfg.hechos = (cfg.hechos || 0) + 1;
    guardarJson(CFG_PROP, cfg);
    const c = $('prev-contador');
    if (c) c.textContent = cfg.hechos + ' hoy';
    escanear();
  }

  /* ---- registro de un trabajo ---- */
  let equipoTrabajo = null;
  let ticketElegido = null;
  let TICKETS = [];

  /**
   * Qué se viene a hacer sobre este equipo.
   *
   * Registrar una reparación, pedir la baja o pedir el reemplazo son tres cosas
   * distintas y el técnico las decide acá, con el equipo delante. Antes el
   * escaneo iba directo al formulario de trabajo y las bajas quedaban
   * escondidas en otra pestaña.
   */
  function elegirQueHago(eq) {
    equipoTrabajo = eq;
    $('prev-quehago-cuerpo').innerHTML = `
      <div class="prev-ficha">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        <div class="prev-ficha-sub">${esc([eq.marca, eq.capacidad, resumenDatos(eq)].filter(Boolean).join(' · ')
          || eq.tipo)}</div>
        <div class="prev-ficha-sub">${esc([eq.lugar, eq.piso ? 'piso ' + eq.piso : '',
          eq.ubicacion_detalle].filter(Boolean).join(' · '))}</div>
      </div>

      <button class="prev-btn prev-grande" onclick="PREV.abrirTrabajo()">
        <i class="ti ti-tool"></i> Registrar un trabajo
      </button>
      <div class="prev-hint">Una reparación, un cambio de repuesto, una instalación.</div>

      <button class="prev-btn prev-sec prev-btn-baja" onclick="PREV.pedirBaja('${esc(eq.equipo_id)}','baja')">
        <i class="ti ti-circle-off"></i> Dar de baja el equipo
      </button>
      <div class="prev-hint">El equipo se retira y no se repone.</div>

      <button class="prev-btn prev-sec prev-btn-baja" onclick="PREV.pedirBaja('${esc(eq.equipo_id)}','reemplazo')">
        <i class="ti ti-refresh"></i> Pedir el reemplazo
      </button>
      <div class="prev-hint">Se retira y entra uno nuevo, con su propia etiqueta.</div>

      <button class="prev-btn prev-sec" onclick="PREV.verHistorial('${esc(eq.equipo_id)}')">
        <i class="ti ti-history"></i> Ver todo lo que se le hizo
      </button>`;
    mostrar('prev-pant-quehago');
  }

  function abrirTrabajo(eq) {
    eq = eq || equipoTrabajo;
    equipoTrabajo = eq;
    ticketElegido = null;
    fotos = [];
    pedirGps();
    renderTrabajo();
    mostrar('prev-pant-trabajo');
    cargarMisTickets();
  }

  /**
   * Trae los tickets abiertos del técnico.
   *
   * El trabajo casi siempre nace de un ticket que ya existe: pedirle que tipee
   * el número es pedirle que copie un dato que la app puede ir a buscar sola, y
   * que además puede copiar mal. Se reutiliza la misma consulta que usa la
   * pantalla de trabajos de la app.
   */
  async function cargarMisTickets() {
    const box = $('prev-t-tickets');
    if (!box) return;
    const miId = cfgHost.mi_id || 0;
    if (!miId) {
      box.innerHTML = '<div class="prev-hint">No hay usuario configurado, así que no se ' +
        'pueden traer tus tickets. Podés registrar el trabajo igual, sin vincularlo.</div>';
      return;
    }
    box.innerHTML = '<div class="prev-hint">Buscando tus trabajos abiertos…</div>';
    try {
      const r = await fetch(PROXY() + '/api/dashboard?owner_id=' + encodeURIComponent(miId));
      const d = await r.json();
      TICKETS = (Array.isArray(d.tickets) ? d.tickets : []).filter((t) => t.state_id !== 4);
      pintarTickets();
    } catch (e) {
      box.innerHTML = '<div class="prev-hint">No se pudieron traer tus tickets. ' +
        'Podés registrar el trabajo igual.</div>';
    }
  }

  function pintarTickets() {
    const box = $('prev-t-tickets');
    if (!box) return;
    if (!TICKETS.length) {
      box.innerHTML = '<div class="prev-hint">No tenés trabajos abiertos. ' +
        'El registro se guarda sin ticket.</div>';
      return;
    }

    // Primero los del mismo lugar que el equipo escaneado: son los candidatos
    // reales. El resto queda accesible, pero abajo.
    const lugarEq = String(equipoTrabajo.lugar || '').toLowerCase();
    const puntaje = (t) => {
      const p = String(t.place || '').toLowerCase();
      if (lugarEq && p && (p.includes(lugarEq) || lugarEq.includes(p))) return 0;
      if (String(t.facility) === String(equipoTrabajo.institucion_id)) return 1;
      return 2;
    };
    const orden = TICKETS.slice().sort((a, b) => puntaje(a) - puntaje(b));
    const cercanos = orden.filter((t) => puntaje(t) === 0).length;

    box.innerHTML =
      (cercanos ? `<div class="prev-hint">${cercanos} de tus trabajos son de este mismo
        lugar. Están primero.</div>` : '') +
      orden.map((t) => {
        const id = String(t.number || t.id);
        const elegido = ticketElegido && String(ticketElegido.numero) === id;
        return `<div class="prev-tk ${elegido ? 'on' : ''} ${puntaje(t) === 0 ? 'cerca' : ''}"
                     onclick="PREV.elegirTicket('${esc(id)}')">
          <div class="prev-tk-cab">
            <span class="prev-tk-num">#${esc(id)}</span>
            <span class="prev-chip ${t.state_id === 2 ? 'amar' : 'gris'}">${
              t.state_id === 2 ? 'en proceso' : 'sin empezar'}</span>
          </div>
          <div class="prev-tk-tit">${esc(t.title || 'Sin título')}</div>
          <div class="prev-tk-ubi">${esc([t.place, t.floor ? 'piso ' + t.floor : '']
            .filter(Boolean).join(' · '))}</div>
        </div>`;
      }).join('') +
      `<div class="prev-tk ${ticketElegido ? '' : 'on'}" onclick="PREV.elegirTicket('')">
         <div class="prev-tk-tit">Sin ticket</div>
         <div class="prev-tk-ubi">El trabajo no vino de un pedido</div>
       </div>`;
  }

  /**
   * Al elegir el ticket se completa solo lo que el ticket ya sabe: el título
   * del trabajo. El técnico solo agrega lo que hizo y los repuestos.
   */
  function elegirTicket(numero) {
    const t = TICKETS.find((x) => String(x.number || x.id) === String(numero));
    ticketElegido = t ? { numero: String(t.number || t.id), titulo: t.title || '' } : null;
    pintarTickets();

    const tit = $('prev-t-titulo');
    if (tit && ticketElegido && !tit.value.trim()) tit.value = ticketElegido.titulo;
  }

  function renderTrabajo() {
    const eq = equipoTrabajo;
    $('prev-trabajo-cuerpo').innerHTML = `
      <div class="prev-ficha">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        <div class="prev-ficha-sub">${esc([eq.lugar, eq.piso ? 'piso ' + eq.piso : '',
          eq.ubicacion_detalle].filter(Boolean).join(' · '))}</div>
      </div>

      <button class="prev-btn prev-sec" onclick="PREV.verHistorial('${esc(eq.equipo_id)}')">
        <i class="ti ti-history"></i> Ver todo lo que se le hizo
      </button>

      <label class="prev-lbl">¿A qué trabajo corresponde?</label>
      <div id="prev-t-tickets"></div>

      <label class="prev-lbl">¿Qué tipo de trabajo fue?</label>
      <div class="prev-ops" id="prev-t-tipo">
        ${[['correctivo', 'Reparación'], ['repuesto', 'Repuesto'],
           ['mejora', 'Mejora'], ['instalacion', 'Instalación']]
          .map(([v, txt], i) => `<button class="prev-op ${i === 0 ? 'on' : ''}"
            data-v="${v}" onclick="PREV.tipoTrabajo('${v}')">${txt}</button>`).join('')}
      </div>
      <div class="prev-hint">¿El equipo no tiene arreglo? Volvé atrás y usá
        <b>Dar de baja</b> o <b>Pedir reemplazo</b>: los aprueba el referente y el
        equipo queda fuera de servicio.</div>

      <label class="prev-lbl">¿Qué se hizo?</label>
      <input id="prev-t-titulo" class="prev-input" maxlength="80"
             placeholder="Ej: Cambio de capacitor">

      <label class="prev-lbl">Detalle (opcional)</label>
      <textarea id="prev-t-desc" class="prev-input" rows="3"
                placeholder="Qué se encontró y cómo se resolvió"></textarea>

      <label class="prev-lbl">Repuestos usados (opcional)</label>
      <input id="prev-t-rep" class="prev-input" placeholder="Ej: capacitor 35µF 450V">

      <label class="prev-lbl">Fotos</label>
      <div id="prev-fotos" class="prev-fotos"></div>

      <button class="prev-btn prev-grande" onclick="PREV.guardarTrabajo()">
        <i class="ti ti-device-floppy"></i> Registrar trabajo
      </button>
      <div class="prev-hint" style="text-align:center">Firma: ${esc(FIRMA())}</div>`;
    pintarFotos();
  }

  function tipoTrabajo(v) {
    document.querySelectorAll('#prev-t-tipo .prev-op').forEach((b) => {
      b.classList.toggle('on', b.getAttribute('data-v') === v);
    });
  }

  async function guardarTrabajo() {
    const titulo = ($('prev-t-titulo').value || '').trim();
    if (titulo.length < 3) { aviso('Escribí qué se hizo'); return; }

    const activo = document.querySelector('#prev-t-tipo .prev-op.on');
    const reg = {
      intervencion_id: uuid(),
      equipo_id: equipoTrabajo.equipo_id,
      fecha: ahoraLocal(),
      tipo_trabajo: activo ? activo.getAttribute('data-v') : 'correctivo',
      titulo,
      descripcion: ($('prev-t-desc').value || '').trim(),
      repuestos: ($('prev-t-rep').value || '').trim(),
      ticket_id: ticketElegido ? ticketElegido.numero : '',
      ticket_titulo: ticketElegido ? ticketElegido.titulo : '',
      usuario: FIRMA(),
      rol: ROL,
      proveedor: PROVEEDOR(),
      fotos: [],
      fotos_pendientes: fotos.slice(),
      institucion_id: equipoTrabajo.institucion_id,
      origen: navigator.onLine ? 'online' : 'cola',
      _tipo: 'intervencion',
    };

    if (!navigator.onLine) {
      await encolar(reg);
      resultado('cola', 'Sin internet', COLA_TXT);
      inicio();
      return;
    }

    try {
      $('prev-pant-trabajo').classList.add('cargando');
      await subirIntervencion(reg);
      resultado('ok', 'Trabajo guardado', reg.equipo_id ? reg.equipo_id + ' ya figura en el sistema.' : '');
      inicio();
    } catch (e) {
      const permanente = e.status >= 400 && e.status < 500 && e.status !== 429;
      if (permanente) {
        resultado('error', 'No se guardó', (e.message || 'Error desconocido') + '. Corregí y volvé a guardar.');
        return;
      }
      reg._error = e.message || 'sin conexión';
      await encolar(reg);
      resultado('cola', 'No llegó al servidor', (e.message ? 'Motivo: ' + e.message + '. ' : '') + COLA_TXT,
        { reintentar: () => sincronizar(false) });
      inicio();
    } finally {
      $('prev-pant-trabajo').classList.remove('cargando');
    }
  }

  async function subirIntervencion(reg) {
    const cuerpo = Object.assign({}, reg);
    delete cuerpo.fotos_pendientes;
    delete cuerpo._error;
    delete cuerpo._intentos;
    const r = await api('/intervencion', { method: 'POST', body: cuerpo });

    const urls = [];
    for (const f of (reg.fotos_pendientes || [])) {
      try {
        const rf = await api('/foto', {
          method: 'POST',
          body: { base64: f.base64, nombre: f.nombre, mime: 'image/jpeg',
                  institucion: reg.institucion_id },
        });
        urls.push(rf.url);
      } catch (e) { /* el trabajo ya quedó registrado */ }
    }
    if (urls.length) {
      try {
        await api('/intervencion', {
          method: 'POST', body: Object.assign({}, cuerpo, { fotos: urls }),
        });
      } catch (e) {}
    }
    return r;
  }

  /**
   * Pedir el reemplazo o la baja de un equipo.
   *
   * NO es "corregir un dato": es una decisión de otro peso, y por eso tiene su
   * propia pantalla, su propio motivo y llega al referente en una sección
   * separada de la bandeja. Mezclarlo con "cambió la marca" hacía que una baja
   * pareciera un dato más entre muchos.
   */
  let equipoBaja = null;
  let tipoBaja = 'baja';        // 'baja' o 'reemplazo'

  async function pedirBaja(equipoId, tipo) {
    tipoBaja = tipo === 'reemplazo' ? 'reemplazo' : 'baja';
    mostrar('prev-pant-baja');
    const c = $('prev-baja-cuerpo');
    c.innerHTML = '<div class="prev-hint">Cargando…</div>';
    try {
      const r = await api('/equipo/' + encodeURIComponent(equipoId));
      equipoBaja = r.equipo;
      renderBaja();
    } catch (e) {
      c.innerHTML = `<div class="prev-card prev-warn"><b>No se pudo cargar</b>
        <p>${esc(e.message)}</p></div>`;
    }
  }

  function renderBaja() {
    const eq = equipoBaja;
    const esReemplazo = tipoBaja === 'reemplazo';
    $('prev-baja-cuerpo').innerHTML = `
      <div class="prev-ficha" style="background:#c0392b">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        <div class="prev-ficha-sub">${esc([eq.marca, eq.capacidad].filter(Boolean).join(' · ')
          || eq.tipo)}</div>
        <div class="prev-ficha-sub">${esc(eq.lugar || '')}</div>
      </div>

      <div class="prev-card prev-warn">
        <b>${esReemplazo ? 'Pedido de reemplazo' : 'Pedido de baja'}</b>
        <p>Lo aprueba el referente. Hasta entonces el equipo sigue activo: no dejes
           de hacerle el preventivo mientras tanto.</p>
        <p>Una vez aprobado, este código queda anulado${esReemplazo
          ? ' y el equipo nuevo entra con su propia etiqueta.' : '.'}</p>
      </div>

      <label class="prev-lbl">${esReemplazo
        ? '¿Por qué hay que reemplazarlo?' : '¿Por qué hay que darlo de baja?'}</label>
      <textarea id="prev-baja-motivo" class="prev-input" rows="4"
                placeholder="${esReemplazo
                  ? 'Ej: el compresor perdió el 40% de capacidad y no vale la reparación'
                  : 'Ej: se retiró el equipo, el ambiente ya no se usa'}"></textarea>

      <button class="prev-btn prev-grande prev-btn-baja" onclick="PREV.guardarBaja()">
        <i class="ti ti-alert-triangle"></i> ${esReemplazo
          ? 'Enviar pedido de reemplazo' : 'Enviar pedido de baja'}
      </button>
      <div class="prev-hint" style="text-align:center">Firma: ${esc(FIRMA())}</div>`;
  }

  async function guardarBaja() {
    const motivo = ($('prev-baja-motivo').value || '').trim();
    if (motivo.length < 8) {
      aviso(tipoBaja === 'reemplazo'
        ? 'Contá brevemente por qué hay que reemplazarlo'
        : 'Contá brevemente por qué hay que darlo de baja');
      return;
    }

    try {
      $('prev-pant-baja').classList.add('cargando');
      await api('/cambio', {
        method: 'POST',
        body: {
          equipo_id: equipoBaja.equipo_id,
          solicitado_por: FIRMA(),
          rol: ROL,
          proveedor: PROVEEDOR(),
          // el prefijo permite distinguir en la bandeja sin leer todo el texto
          motivo: (tipoBaja === 'reemplazo' ? 'Reemplazo: ' : 'Baja: ') + motivo,
          campos: {
            estado_equipo: 'fuera_servicio',
            motivo_baja: (tipoBaja === 'reemplazo' ? 'Reemplazo: ' : 'Baja: ') + motivo,
          },
        },
      });
      vibrar(30);
      aviso(tipoBaja === 'reemplazo'
        ? 'Pedido de reemplazo enviado. Queda esperando al referente.'
        : 'Pedido de baja enviado. Queda esperando al referente.');
      inicio();
    } catch (e) {
      aviso('No se pudo enviar: ' + e.message);
    } finally {
      $('prev-pant-baja').classList.remove('cargando');
    }
  }

  /** Pantalla de tope: un equipo de baja no admite preventivo ni trabajo. */
  function mostrarBloqueado(eq) {
    mostrar('prev-pant-bloqueado');
    $('prev-bloqueado-cuerpo').innerHTML = `
      <div class="prev-ficha" style="background:#5a6472">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        <div class="prev-ficha-sub">${esc([eq.marca, eq.capacidad].filter(Boolean).join(' · ')
          || eq.tipo)}</div>
      </div>
      <div class="prev-card prev-warn" style="border-color:#8a93a0;background:#f2f4f6">
        <b><i class="ti ti-alert-triangle"></i> Este equipo está dado de baja</b>
        <p>No se le pueden registrar preventivos ni trabajos.</p>
        ${eq.motivo_baja ? `<p><b>Motivo:</b> ${esc(eq.motivo_baja)}</p>` : ''}
      </div>
      <button class="prev-btn prev-sec" onclick="PREV.verHistorial('${esc(eq.equipo_id)}')">
        <i class="ti ti-history"></i> Ver su historial completo
      </button>`;
  }

  /** Equipo de otra empresa: se puede consultar, no trabajar sobre él. */
  function mostrarAjeno(eq) {
    mostrar('prev-pant-bloqueado');
    $('prev-bloqueado-cuerpo').innerHTML = `
      <div class="prev-ficha" style="background:#5a6472">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        <div class="prev-ficha-sub">${esc([eq.marca, eq.capacidad].filter(Boolean).join(' · ')
          || eq.tipo)}</div>
      </div>
      <div class="prev-card prev-warn" style="border-color:#8a93a0;background:#f2f4f6">
        <b><i class="ti ti-lock"></i> ${esc(SIN_EMPRESA() ? 'Falta elegir tu empresa'
          : 'Este equipo lo mantiene ' + (eq.empresa || 'el personal propio'))}</b>
        <p>${SIN_EMPRESA() ? 'Elegila en Config para trabajar sobre tus equipos.'
          : 'Podés ver su historial, pero no cargarle un preventivo ni un trabajo.'}</p>
      </div>
      <button class="prev-btn prev-sec" onclick="PREV.verHistorial('${esc(eq.equipo_id)}')">
        <i class="ti ti-history"></i> Ver su historial
      </button>`;
  }

  /* ---- corregir los datos de un equipo ---- */
  let equipoEditar = null;
  let candidatosVinculo = [];

  async function editar(equipoId) {
    mostrar('prev-pant-editar');
    const c = $('prev-editar-cuerpo');
    c.innerHTML = '<div class="prev-hint">Cargando…</div>';

    try {
      // se pide al servidor y no al caché: así el técnico ve lo que hay de
      // verdad, aunque el equipo lo haya cargado otro hace cinco minutos
      const r = await api('/equipo/' + encodeURIComponent(equipoId));
      equipoEditar = r.equipo;
      await cargarCandidatos(equipoEditar);
      renderEditar();
    } catch (e) {
      c.innerHTML = `<div class="prev-card prev-warn"><b>No se pudo cargar</b>
        <p>${esc(e.message)}</p></div>`;
    }
  }

  /** Los equipos que pueden vincularse con este, traídos del servidor. */
  async function cargarCandidatos(eq) {
    candidatosVinculo = [];
    if (!esClima(eq.funcion)) return;           // solo la climatización tiene vínculos
    const alimenta = ['generacion', 'distribucion'].includes(eq.funcion);
    try {
      const r = await api('/equipos?limite=50&q=' +
        encodeURIComponent(String(eq.lugar || '').split('(')[0].trim()) +
        '&responsable=' + encodeURIComponent(eq.responsable === 'externo' ? (eq.empresa || 'externo') : 'oficial'));
      candidatosVinculo = (r.equipos || []).filter((x) => {
        if (x.equipo_id === eq.equipo_id) return false;
        // si este alimenta, los candidatos son terminales; si no, al revés
        return alimenta
          ? ['terminal', 'tratamiento_aire'].includes(x.funcion)
          : ['generacion', 'distribucion'].includes(x.funcion);
      });
    } catch (e) { candidatosVinculo = []; }
  }

  function renderEditar() {
    const eq = equipoEditar;
    const alimenta = ['generacion', 'distribucion'].includes(eq.funcion);

    // la pregunta cambia según qué se esté cargando: así no queda ambigua
    const vinculo = !esClima(eq.funcion) ? '' : alimenta
      ? `<label class="prev-lbl">¿Qué unidades interiores alimenta?</label>
         <div class="prev-hint">Marcá todas las que dependen de este equipo.</div>
         <div id="prev-e-hijos">${candidatosVinculo.length
           ? candidatosVinculo.map((x) => `
             <label class="prev-chk">
               <input type="checkbox" value="${esc(x.equipo_id)}"
                      ${x.equipo_padre === eq.equipo_id ? 'checked' : ''}>
               <span><b>${esc(x.equipo_id)}</b> · ${esc(x.ubicacion_detalle || x.lugar || '')}</span>
             </label>`).join('')
           : '<div class="prev-hint">No se encontraron unidades interiores cerca.</div>'}
         </div>`
      : `<label class="prev-lbl">¿A qué unidad exterior está conectada?</label>
         <select id="prev-e-padre" class="prev-input">
           <option value="">Ninguna / es autónomo</option>
           ${candidatosVinculo.map((x) => `<option value="${esc(x.equipo_id)}"
             ${x.equipo_id === eq.equipo_padre ? 'selected' : ''}>${esc(x.equipo_id)} · ${
             esc(x.ubicacion_detalle || x.lugar || '')}</option>`).join('')}
         </select>`;

    $('prev-editar-cuerpo').innerHTML = `
      <div class="prev-ficha">
        <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
        <div class="prev-ficha-sub">${esc(eq.tipo)} · ${esc(eq.lugar || '')}</div>
      </div>

      <div class="prev-card">
        <b>Se corrige en el momento</b>
        <p>Estos datos los arreglás vos y quedan registrados con tu nombre.</p>
      </div>

      ${pideEnAlta(eq.tipo, 'marca') ? '' : `<label class="prev-lbl">Marca</label>
      <input id="prev-e-marca" class="prev-input" value="${esc(eq.marca || '')}"
             placeholder="${esc(ejemplosDe(tipoDe(eq.tipo) || eq)[0])}">`}

      ${pideEnAlta(eq.tipo, 'capacidad') ? '' : `<label class="prev-lbl">Capacidad</label>
      <input id="prev-e-cap" class="prev-input" value="${esc(eq.capacidad || '')}"
             placeholder="${esc(ejemplosDe(tipoDe(eq.tipo) || eq)[1])}">`}

      ${datosHtml(altaDeTipo(eq.tipo), eq.datos, PREF_EDITAR)}

      <label class="prev-lbl">Dónde está exactamente</label>
      <input id="prev-e-det" class="prev-input" value="${esc(eq.ubicacion_detalle || '')}"
             placeholder="Ej: Habitación 312, pared norte">

      ${vinculo}

      <div class="prev-card prev-warn" style="margin-top:18px">
        <b>Esto lo aprueba el referente</b>
        <p>Cambiar quién lo mantiene, cada cuánto se hace o si es un ambiente crítico
           afecta a todo el plan, así que queda esperando confirmación.</p>
      </div>

      <label class="prev-lbl">¿Quién lo mantiene?</label>
      <select id="prev-e-emp" class="prev-input">
        <option value="">Personal propio</option>
        ${[...new Set(proveedoresZammad().concat(eq.empresa ? [eq.empresa] : []))]
          .sort((a, b) => a.localeCompare(b))
          .map((n) => `<option value="${esc(n)}" ${claveEmpresa(n) === claveEmpresa(eq.empresa) ? 'selected' : ''}>${esc(n)}</option>`)
          .join('')}
      </select>

      <label class="prev-lbl">Cada cuántos días se hace</label>
      <input id="prev-e-per" class="prev-input" type="number" inputmode="numeric"
             min="1" max="730" value="${esc(eq.periodicidad_dias || '')}">

      <label class="prev-lbl">Criticidad del ambiente</label>
      <select id="prev-e-crit" class="prev-input">
        <option value="normal" ${eq.criticidad !== 'critico' ? 'selected' : ''}>Normal</option>
        <option value="critico" ${eq.criticidad === 'critico' ? 'selected' : ''}>Crítico</option>
      </select>

      <label class="prev-lbl">¿Por qué hay que cambiarlo?</label>
      <input id="prev-e-motivo" class="prev-input"
             placeholder="Ej: está en terapia, se ensucia más rápido">

      <button class="prev-btn prev-grande" onclick="PREV.guardarEdicion()">
        <i class="ti ti-device-floppy"></i> Guardar cambios
      </button>
      <div class="prev-hint" style="text-align:center">Firma: ${esc(FIRMA())}</div>`;
  }

  async function guardarEdicion() {
    const eq = equipoEditar;
    const alimenta = ['generacion', 'distribucion'].includes(eq.funcion);

    const campos = {
      ubicacion_detalle: ($('prev-e-det').value || '').trim(),
      periodicidad_dias: ($('prev-e-per').value || '').trim(),
      criticidad: ($('prev-e-crit').value || '').trim(),
      empresa: ($('prev-e-emp') || {}).value || 'Personal propio',
    };
    if (!alimenta && $('prev-e-padre')) {
      campos.equipo_padre = $('prev-e-padre').value || '';
    }
    // si marca y capacidad son preguntas del alta, viajan con los demás datos
    if ($('prev-e-marca')) campos.marca = ($('prev-e-marca').value || '').trim();
    if ($('prev-e-cap')) campos.capacidad = ($('prev-e-cap').value || '').trim();

    // Solo viaja lo que el técnico cambió. Un inventario guardado en el celular
    // desde antes de esta versión no trae los datos del alta: mandar todo como
    // si estuviera vacío borraría lo que ya está cargado.
    const preguntas = altaDeTipo(eq.tipo);
    if (preguntas.length) {
      const antes = eq.datos || {};
      const ahora = leerDatos(preguntas, PREF_EDITAR).datos;
      const cambiados = {};
      for (const c of preguntas) {
        const previo = antes[c.campo_id] == null ? '' : String(antes[c.campo_id]);
        if (ahora[c.campo_id] !== previo) cambiados[c.campo_id] = ahora[c.campo_id];
      }
      if (Object.keys(cambiados).length) campos.datos = cambiados;
    }

    const motivo = ($('prev-e-motivo').value || '').trim();

    try {
      $('prev-pant-editar').classList.add('cargando');

      const r = await api('/cambio', {
        method: 'POST',
        body: { equipo_id: eq.equipo_id, solicitado_por: FIRMA(), rol: ROL, proveedor: PROVEEDOR(), motivo, campos },
      });

      // desde una unidad exterior se vinculan varias interiores de una vez
      if (alimenta && $('prev-e-hijos')) {
        const hijos = [...document.querySelectorAll('#prev-e-hijos input:checked')]
          .map((x) => x.value);
        if (hijos.length) {
          await api('/vincular', { method: 'POST', body: { equipo: eq.equipo_id, hijos } });
        }
      }

      vibrar(30);
      aviso(r.mensaje || 'Cambios guardados');
      verHistorial(eq.equipo_id);
    } catch (e) {
      aviso('No se pudo guardar: ' + e.message);
    } finally {
      $('prev-pant-editar').classList.remove('cargando');
    }
  }

  /* ---- historial del equipo ---- */
  async function verHistorial(equipoId) {
    mostrar('prev-pant-historial');
    const c = $('prev-hist-cuerpo');
    c.innerHTML = '<div class="prev-hint">Cargando…</div>';
    try {
      const r = await api('/historial/' + encodeURIComponent(equipoId));
      HIST = r;
      const eq = r.equipo || {};
      const res = r.resumen || {};
      c.innerHTML = `
        <div class="prev-ficha">
          <div class="prev-ficha-id">${esc(eq.equipo_id)}</div>
          <div class="prev-ficha-sub">${esc([eq.marca, eq.capacidad, resumenDatos(eq)].filter(Boolean).join(' · ')
            || eq.tipo)}</div>
          <div class="prev-ficha-sub">${esc([eq.lugar, eq.piso ? 'piso ' + eq.piso : '',
            eq.ubicacion_detalle].filter(Boolean).join(' · '))}</div>
          <div class="prev-ficha-sub">Lo mantiene: ${esc(eq.empresa || 'personal propio')}</div>
          <div class="prev-ficha-sub">${res.preventivos || 0} preventivo(s) ·
            ${res.trabajos || 0} reparación(es) · ${res.correctivos || 0} desvío(s)</div>
        </div>
        ${esAjeno(eq) ? `
        <div class="prev-hint" style="margin:10px 2px">Es de otra empresa: podés consultarlo,
          pero no corregir sus datos.</div>` : eq.estado_equipo === 'fuera_servicio' ? `
        <div class="prev-card prev-warn" style="border-color:#8a93a0;background:#f2f4f6">
          <b><i class="ti ti-alert-triangle"></i> Este equipo está dado de baja</b>
          ${eq.motivo_baja ? `<p><b>Motivo:</b> ${esc(eq.motivo_baja)}</p>` : ''}
        </div>` : `
        <button class="prev-btn prev-sec" onclick="PREV.editar('${esc(eq.equipo_id)}')">
          <i class="ti ti-edit"></i> Corregir los datos de este equipo
        </button>`}
        <button class="prev-btn prev-sec" onclick="PREV.escanear('historial')">
          <i class="ti ti-qrcode"></i> Escanear otro equipo
        </button>` +
        (r.eventos || []).map((e, i) => {
          const esPrev = e.clase === 'preventivo';
          const etiqueta = esPrev ? (e.resultado === 'desvio' ? 'preventivo con desvío' : 'preventivo')
            : e.clase === 'intervencion' ? (e.tipo_trabajo || 'trabajo').replace(/_/g, ' ')
            : e.clase === 'correctivo' ? 'desvío detectado' : 'alta';
          const chip = e.clase === 'correctivo' || (esPrev && e.resultado === 'desvio') ? 'amar'
            : esPrev ? 'verde' : 'gris';
          const abrible = esPrev && Array.isArray(e.checklist) && e.checklist.length;
          return `<div class="prev-hito ${abrible ? 'abrible' : ''}"
                       ${abrible ? `onclick="PREV.abrirPreventivo(${i})"` : ''}>
            <div class="prev-hito-cab">
              <span class="prev-chip ${chip}">${esc(etiqueta)}</span>
              <span class="prev-hito-fecha">${esc(String(e.fecha).slice(0, 10))}</span>
            </div>
            <div class="prev-hito-tit">${esc(e.titulo || '')}</div>
            ${e.detalle ? `<div class="prev-hito-det">${esc(e.detalle)}</div>` : ''}
            ${e.extra ? `<div class="prev-hito-det">${esPrev ? 'Fuera de rango' : 'Repuestos'}: ${esc(e.extra)}</div>` : ''}
            ${e.ticket_id ? `<div class="prev-hito-det">Ticket ${esc(e.ticket_id)}${
              e.ticket_titulo ? ' · ' + esc(e.ticket_titulo) : ''}</div>` : ''}
            <div class="prev-hito-quien">${esc(e.usuario || '')}</div>
            ${abrible ? `<div class="prev-hito-ver">Ver el preventivo completo <i class="ti ti-chevron-right"></i></div>` : ''}
          </div>`;
        }).join('') ||
        '<div class="prev-card"><b>Sin registros</b><p>Todavía no se le hizo nada.</p></div>';
    } catch (e) {
      c.innerHTML = `<div class="prev-card prev-warn"><b>No se pudo cargar</b>
        <p>${esc(e.message)}</p></div>`;
    }
  }

  /* ---- detalle de un preventivo del historial (pantalla propia) ---- */
  let HIST = { eventos: [], vinculados: [] };
  let scrollHistorial = 0;
  const ESTADO_PD = {
    ok:        { icono: 'ti-circle-check', txt: 'En rango' },
    desvio:    { icono: 'ti-alert-circle', txt: 'Fuera de rango' },
    sin_regla: { icono: 'ti-minus', txt: 'Sin rango definido' },
    sin_dato:  { icono: 'ti-circle-dashed', txt: 'Sin respuesta' },
  };
  const contenedorScroll = () => $('s-prev') || document.scrollingElement;

  function itemPd(it) {
    const st = ESTADO_PD[it.estado] || ESTADO_PD.sin_regla;
    const valor = it.valor === '' ? '—' : esc(it.valor) + (it.unidad ? ' ' + esc(it.unidad) : '');
    return `<div class="prev-pd-it ${it.estado}">
      <i class="ti ${st.icono}"></i>
      <div class="prev-pd-cuerpo">
        <div class="prev-pd-fila"><span class="prev-pd-et">${esc(it.etiqueta)}${it.calculado ? ' <small>(calculado)</small>' : ''}</span>
          <b class="prev-pd-val">${valor}</b></div>
        ${it.rango ? `<div class="prev-pd-sub">Óptimo: ${esc(it.rango)}</div>` : ''}
        ${it.motivo ? `<div class="prev-pd-mot">${esc(it.motivo)}</div>` : ''}
      </div></div>`;
  }

  function vinculoHtml(v) {
    const est = estadoEquipo(v);
    const baja = v.estado_equipo === 'fuera_servicio';
    const nombre = [v.tipo_nombre || nombreTipo(v.tipo), v.marca, v.capacidad].filter(Boolean).join(' · ');
    return `<div class="prev-venc ${baja ? '' : est} abrible" onclick="PREV.verHistorial('${esc(v.equipo_id)}')">
      <div class="prev-venc-cab">
        <span class="prev-venc-est">${baja ? 'Dado de baja' : esc(textoVenc(Object.assign({}, v, { _est: est })))}</span>
        <span class="prev-venc-id">${esc(v.equipo_id)}</span>
      </div>
      <div class="prev-venc-tit">${esc(nombre || v.equipo_id)}</div>
      <div class="prev-venc-pie">
        <span class="prev-venc-ubi">${esc([v.lugar, v.piso ? 'piso ' + v.piso : '', v.ubicacion_detalle].filter(Boolean).join(' · '))}</span>
        <span class="prev-venc-hist">Historial <i class="ti ti-chevron-right"></i></span>
      </div>
    </div>`;
  }

  /** Abre, en una pantalla aparte, todo lo que se completó en un preventivo. */
  function abrirPreventivo(i) {
    const e = (HIST.eventos || [])[i];
    if (!e) return;
    const eq = HIST.equipo || {};
    const items = e.checklist || [];
    const grupo = (k) => items.filter((x) => x.estado === k);
    const mal = grupo('desvio'), bien = grupo('ok');
    const resto = items.filter((x) => x.estado === 'sin_regla' || x.estado === 'sin_dato');
    const f = new Date(e.fecha);
    const fecha = isNaN(f) ? String(e.fecha).slice(0, 10)
      : f.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' · ' +
        f.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
    const vinc = HIST.vinculados || [];
    const padres = vinc.filter((v) => v.rol === 'padre'), hijos = vinc.filter((v) => v.rol === 'hijo');

    $('prev-pdet-cuerpo').innerHTML = `
      <div class="prev-ficha">
        <div class="prev-ficha-sub">Preventivo del ${esc(fecha)}</div>
        <div class="prev-ficha-id">${esc(eq.equipo_id || '')}</div>
        <div class="prev-ficha-sub">${esc([nombreTipo(eq.tipo), eq.marca].filter(Boolean).join(' · '))}</div>
        <div class="prev-ficha-sub">${esc([eq.lugar, eq.piso ? 'piso ' + eq.piso : '', eq.ubicacion_detalle].filter(Boolean).join(' · '))}</div>
        <div class="prev-ficha-sub">Hecho por ${esc(e.usuario || '—')}</div>
      </div>
      <div class="prev-pdet-res ${mal.length ? 'mal' : 'bien'}">
        <i class="ti ${mal.length ? 'ti-alert-triangle' : 'ti-circle-check'}"></i>
        <div><b>${mal.length ? mal.length + ' punto' + (mal.length > 1 ? 's' : '') + ' fuera de rango' : 'Conforme'}</b>
          <span>${bien.length} en rango · ${resto.length} sin rango o sin respuesta</span></div>
      </div>
      ${mal.length ? `<div class="prev-titulo">Fuera de rango</div>${mal.map(itemPd).join('')}` : ''}
      ${bien.length ? `<div class="prev-titulo">En rango</div>${bien.map(itemPd).join('')}` : ''}
      ${resto.length ? `<div class="prev-titulo">Sin rango definido</div>${resto.map(itemPd).join('')}` : ''}
      ${e.detalle ? `<div class="prev-titulo">Observaciones</div><div class="prev-card"><p>${esc(e.detalle)}</p></div>` : ''}
      ${(e.fotos || []).length ? `<div class="prev-titulo">Fotos</div><div class="prev-pd-fotos">${e.fotos.map((u, k) =>
        `<a href="${esc(u)}" target="_blank" rel="noopener"><i class="ti ti-photo"></i> Foto ${k + 1}</a>`).join('')}</div>` : ''}
      ${e.gps_ok ? `<div class="prev-pd-gps">${e.gps_ok === 'SI'
        ? '<i class="ti ti-map-pin-check"></i> Ubicación verificada en el lugar'
        : '<i class="ti ti-map-pin-off"></i> Sin verificación de ubicación'}</div>` : ''}
      ${padres.length ? `<div class="prev-titulo">Equipo del que depende</div>${padres.map(vinculoHtml).join('')}` : ''}
      ${hijos.length ? `<div class="prev-titulo">Equipos que dependen de este (${hijos.length})</div>${hijos.map(vinculoHtml).join('')}` : ''}`;

    scrollHistorial = contenedorScroll().scrollTop;
    mostrar('prev-pant-pdet');
    contenedorScroll().scrollTop = 0;
  }

  /** Vuelve al historial en el mismo lugar donde estaba. */
  function volverHistorial() {
    mostrar('prev-pant-historial');
    contenedorScroll().scrollTop = scrollHistorial;
  }

  /* ---- cola ---- */
  function renderCola() {
    const c = $('prev-cola-cuerpo');
    if (!c) return;
    if (!COLA.length) {
      c.innerHTML = '<div class="prev-card prev-ok"><b>Nada pendiente</b><p>Todo enviado.</p></div>';
      return;
    }
    c.innerHTML = `<div class="prev-card prev-warn">
        <b>${COLA.length} registro(s) sin enviar</b>
        <p>No borres los datos de la app ni cambies de teléfono hasta que se sincronicen.</p>
        <button class="prev-btn prev-sec" onclick="PREV.diagnostico()">
          Probar conexión con el servidor</button>
        <div id="prev-diag"></div>
      </div>` + COLA.map((r) => `
      <div class="prev-card">
        <b>${esc(r.equipo_id)} · ${r._tipo === 'auditoria' ? 'auditoría' : r._tipo === 'alta' ? 'alta del equipo'
          : r._tipo === 'intervencion' ? 'trabajo' : 'preventivo'}</b>
        <p>${esc(String(r.fecha).slice(0, 16).replace('T', ' '))}${
          r.fotos_pendientes && r.fotos_pendientes.length
            ? ` · ${r.fotos_pendientes.length} foto(s)` : ''}</p>
        ${r._error ? `<p class="prev-err">Motivo: ${esc(r._error)}</p>` : ''}
        ${r._intentos ? `<p class="prev-hint">${r._intentos} intento(s) fallido(s)</p>` : ''}
      </div>`).join('') +
      `<button class="prev-btn prev-grande" onclick="PREV.sincronizar()">
         <i class="ti ti-cloud-upload"></i> Enviar ahora</button>`;
  }

  /* ── Acciones sueltas ───────────────────────────────────────────────── */
  function guardarTecnico() {
    const v = ($('prev-tec') && $('prev-tec').value.trim()) || '';
    if (v.length < 3) { aviso('Escribí tu nombre completo'); return; }
    cfg.tecnico = v;
    guardarJson(CFG_PROP, cfg);
    const c = $('prev-cfg-tecnico');
    if (c) c.value = v;
    actualizarFirma();
    renderInicio();
  }

  async function cambiarInstitucion(v) {
    cfg.institucion = v;
    guardarJson(CFG_PROP, cfg);
    if (!v) return renderInicio();
    try {
      await cargarInventario(v, false);
      aviso(INVENTARIO.length + ' equipos disponibles sin conexión');
    } catch (e) {
      aviso('No se pudo bajar el inventario. Con internet, volvé a intentar.');
    }
    renderInicio();
  }

  // 'preventivo' (lo habitual), 'trabajo' o 'historial'. El escáner es el
  // mismo; cambia adónde va después de reconocer el equipo.
  let modoEscaneo = 'preventivo';

  async function escanear(modo) {
    if (!cfg.institucion) { aviso('Elegí primero la institución'); return; }
    modoEscaneo = ['trabajo', 'historial'].includes(modo) ? modo : 'preventivo';
    // en el lector siempre se consulta: aunque quien llame no pase el modo
    if (!TIPOS.length) await cargarTipos(false);
    abrirEscaner();
  }

  function cargarManual() {
    const v = ($('prev-manual') && $('prev-manual').value.trim()) || '';
    if (!v) return;
    cerrarEscaner();
    resolverCodigo(v);
  }

  /**
   * Diagnóstico: dice si el problema es el celular, la red o el servidor.
   * Sin esto, "quedó en la cola" es todo lo que sabe el técnico.
   */
  async function diagnostico() {
    const box = $('prev-diag');
    if (!box) return;
    box.innerHTML = '<div class="prev-hint">Probando…</div>';
    const lineas = [];

    lineas.push(`El celular dice que ${navigator.onLine ? 'hay' : 'NO hay'} conexión.`);

    const t0 = Date.now();
    try {
      const r = await api('/salud', { timeout: 60000 });
      const ms = Date.now() - t0;
      lineas.push(`El servidor respondió en ${(ms / 1000).toFixed(1)} s.`);
      lineas.push(`Tiene ${r.equipos} equipos y ${r.campos} preguntas cargadas.`);
      if (ms > 20000) {
        lineas.push('Tardó mucho: el servidor estaba dormido. ' +
          'El primer envío del día puede fallar por eso; volvé a intentar.');
      }
    } catch (e) {
      lineas.push(`No se llegó al servidor: ${e.message}`);
      lineas.push('Si el celular dice que hay conexión, puede ser la red del edificio ' +
        'o que el servidor esté caído.');
    }

    box.innerHTML = lineas.map((l) => `<p class="prev-hint">${esc(l)}</p>`).join('');
  }

  /* ── Montaje ────────────────────────────────────────────────────────── */
  const CSS = `
  .prev-pant{display:none;padding:14px 14px 90px;}
  .prev-pant.on{display:block;}
  .prev-pant.cargando{opacity:.5;pointer-events:none;}
  .prev-card{background:#fff;border:1px solid #e3e8ef;border-radius:12px;padding:14px;margin-bottom:12px;}
  .prev-card b{display:block;font-size:14px;margin-bottom:4px;}
  .prev-card p{margin:4px 0;font-size:13px;color:#5a6472;line-height:1.45;}
  .prev-warn{border-color:#f5c96b;background:#fffaf0;}
  .prev-ok{border-color:#9ad5a8;background:#f3fbf5;}
  .prev-err{color:#c0392b;font-size:12px;}
  .prev-lbl{display:block;font-size:12px;font-weight:700;color:#5a6472;margin:14px 0 6px;}
  .prev-in-fijo{width:100%;box-sizing:border-box;padding:12px;border:1px solid #d7dee7;
    border-radius:10px;font-size:16px;background:#eef1f5;color:#1a2733;font-weight:700;}
  .prev-input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #d7dee7;
    border-radius:10px;font-size:16px;font-family:inherit;background:#fff;}
  .prev-hint{font-size:12px;color:#8a93a0;margin-top:6px;line-height:1.4;}
  .prev-titulo{font-size:13px;font-weight:700;color:#5a6472;margin:18px 0 8px;}
  .prev-btn{width:100%;padding:14px;border:0;border-radius:12px;background:#0060D6;color:#fff;
    font-size:15px;font-weight:700;font-family:inherit;cursor:pointer;margin-top:12px;}
  .prev-btn:disabled{background:#c3ccd8;}
  .prev-btn.prev-sec{background:#eef3fb;color:#0060D6;}
  .prev-btn.prev-grande{padding:17px;font-size:16px;}
  .prev-btn i{margin-right:6px;}
  .prev-campo{margin-bottom:16px;}
  .prev-num{display:flex;gap:8px;}
  .prev-num .prev-input{flex:1;min-width:0;}
  .prev-signo{flex:0 0 52px;border:1px solid #d7dee7;border-radius:10px;background:#eef3fb;
    color:#0060D6;font-size:22px;font-weight:700;font-family:inherit;cursor:pointer;}
  .prev-ops{display:flex;gap:8px;flex-wrap:wrap;}
  .prev-sw{display:flex;gap:8px;margin:10px 0 4px;}
  .prev-sw .prev-op{font-weight:700;}
  .prev-op{flex:1;min-width:80px;padding:13px 8px;border:1px solid #d7dee7;border-radius:10px;
    background:#fff;font-size:14px;font-family:inherit;cursor:pointer;}
  .prev-op.on{background:#0060D6;color:#fff;border-color:#0060D6;}
  .prev-op.on.mal{background:#c0392b;border-color:#c0392b;}
  .prev-calc{display:flex;justify-content:space-between;align-items:center;background:#f4f6f8;
    border-radius:10px;padding:14px;font-size:14px;}
  .prev-calc.mal{background:#fdecea;color:#c0392b;}
  .prev-calc b{font-size:17px;}
  .prev-ficha{background:#0060D6;color:#fff;border-radius:12px;padding:14px;margin-bottom:14px;}
  .prev-ficha-id{font-size:19px;font-weight:800;letter-spacing:.5px;}
  .prev-ficha-sub{font-size:12px;opacity:.9;margin-top:3px;}
  .prev-lugares{display:flex;gap:6px;overflow-x:auto;margin:16px -14px 0;padding:0 14px 4px;
    scrollbar-width:none;}
  .prev-lugares::-webkit-scrollbar{display:none;}
  .prev-lug{flex:none;border:1px solid #d7dee7;background:#fff;color:#1a2733;border-radius:20px;
    padding:8px 13px;font-size:12.5px;font-weight:600;font-family:inherit;cursor:pointer;white-space:nowrap;}
  .prev-lug b{font-weight:700;color:#8a93a0;margin-left:3px;}
  .prev-lug.alerta{border-color:#eebbb4;}
  .prev-lug.on{background:#0060D6;border-color:#0060D6;color:#fff;}
  .prev-lug.on b{color:#cfe0f8;}
  .prev-cont{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:12px 0 4px;}
  .prev-cont-i{background:#fff;border:1px solid #e3e8ef;border-radius:10px;padding:9px 2px;
    text-align:center;font-family:inherit;cursor:pointer;}
  .prev-cont-i.on{border-color:#0060D6;box-shadow:inset 0 0 0 1px #0060D6;background:#f2f7fe;}
  .prev-cont-i b{display:block;font-size:19px;font-weight:800;line-height:1.1;color:#8a93a0;}
  .prev-cont-i span{display:block;font-size:10px;font-weight:600;color:#8a93a0;margin-top:3px;}
  .prev-cont-i.rojo b{color:#c0392b;}
  @media (min-width:1000px){
    .prev-pant{padding:14px 4px 40px;}
    .prev-esc-bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;background:#fff;
      border:1px solid #e3e8ef;border-radius:12px;padding:12px 16px;margin:0 0 14px;}
    .prev-esc-lbl{font-size:13px;font-weight:600;color:#1a2733;margin-left:auto;}
    .prev-esc-bar .prev-input{width:200px;margin:0;padding:10px 12px;}
    .prev-esc-lbl0{font-size:13px;font-weight:600;color:#1a2733;}
    .prev-esc-bar select.prev-input{width:240px;}
    .prev-esc-bar .prev-btn{width:auto;margin:0;padding:10px 16px;font-size:13px;}
    .prev-esc-cont{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:12px 0;}
    .prev-esc-c{text-align:left;border:1.5px solid transparent;border-radius:12px;padding:12px 16px;
      font-family:inherit;cursor:pointer;}
    .prev-esc-c span{display:block;font-size:12px;font-weight:600;}
    .prev-esc-c b{display:block;font-size:26px;font-weight:700;line-height:1.2;}
    .prev-esc-c.rojo{background:#FCEBEB;color:#A32D2D;} .prev-esc-c.amarillo{background:#FAEEDA;color:#854F0B;}
    .prev-esc-c.verde{background:#EAF3DE;color:#3B6D11;} .prev-esc-c.gris{background:#EEF1F5;color:#5a6472;} .prev-esc-c.on{border-color:currentColor;}
    .prev-tabla-w{background:#fff;border:1px solid #e3e8ef;border-radius:12px;overflow-x:auto;margin-bottom:8px;}
    .prev-tabla{width:100%;border-collapse:collapse;font-size:13px;color:#1a2733;}
    .prev-tabla th{text-align:left;font-size:11px;font-weight:700;color:#6e6e73;text-transform:uppercase;
      letter-spacing:.05em;padding:10px 12px;background:#fafafa;border-bottom:1px solid #e3e8ef;white-space:nowrap;}
    .prev-tabla td{padding:9px 12px;border-bottom:1px solid #eef1f5;vertical-align:middle;}
    .prev-tabla tbody tr:last-child td{border-bottom:none;}
    .prev-tabla tbody tr:hover td{background:#f7faf9;}
    .prev-t-id{font-weight:700;white-space:nowrap;}
    .prev-t-ubi{color:#5a6472;}
    .prev-t-est{font-size:12px;font-weight:600;padding:3px 9px;border-radius:20px;white-space:nowrap;}
    .prev-t-est.rojo{background:#FCEBEB;color:#A32D2D;} .prev-t-est.amarillo{background:#FAEEDA;color:#854F0B;}
    .prev-t-est.verde{background:#EAF3DE;color:#3B6D11;} .prev-t-est.gris{background:#EEF1F5;color:#5a6472;}
    .prev-t-acc{text-align:right;}
    .prev-t-hist{border:1px solid #d7dee7;background:#fff;border-radius:8px;padding:6px 10px;font:inherit;
      font-size:12px;font-weight:600;cursor:pointer;color:#1a2733;white-space:nowrap;}
    .prev-t-hist:hover{border-color:#0F6E56;color:#0F6E56;}
  }
  .prev-cont-i.amarillo b{color:#A67C00;} .prev-cont-i.verde b{color:#1f7a3a;}
  .prev-lugar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:20px 2px 4px;
    font-size:13.5px;font-weight:700;color:#0060D6;}
  .prev-lugar i{font-size:15px;margin:0;}
  .prev-lugar-n{font-size:11px;font-weight:700;color:#5a6472;background:#eef1f5;
    border-radius:10px;padding:1px 8px;}
  .prev-lugar-adel{font-size:11px;font-weight:600;color:#1f7a3a;}
  .prev-piso{font-size:11px;font-weight:700;color:#8a93a0;text-transform:uppercase;letter-spacing:.06em;
    margin:12px 2px 6px;display:flex;align-items:center;gap:6px;}
  .prev-piso span{font-weight:600;letter-spacing:0;}
  .prev-venc{background:#fff;border:1px solid #e3e8ef;border-left:3px solid #c3ccd8;
    border-radius:10px;padding:10px 13px;margin-bottom:8px;}
  .prev-venc.rojo{border-left-color:#c0392b;}
  .prev-venc.gris .prev-venc-est{color:#5a6472;} .prev-venc.amarillo{border-left-color:#E6B400;} .prev-venc.verde{border-left-color:#2E9E57;}
  .prev-venc.aud{border-left-color:#6B4FBB;} .prev-venc.aud .prev-venc-est{color:#6B4FBB;}
  .prev-venc.aud.rojo{border-left-color:#c0392b;} .prev-venc.aud.rojo .prev-venc-est{color:#c0392b;}
  .prev-venc-cab{display:flex;justify-content:space-between;align-items:center;gap:8px;}
  .prev-venc-est{font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;color:#5a6472;}
  .prev-venc.rojo .prev-venc-est{color:#c0392b;}
  .prev-venc.amarillo .prev-venc-est{color:#A67C00;} .prev-venc.verde .prev-venc-est{color:#1f7a3a;}
  .prev-venc-id{font-size:11px;color:#8a93a0;font-family:ui-monospace,Menlo,monospace;flex:none;}
  .prev-venc-tit{font-size:14px;font-weight:700;margin-top:5px;}
  .prev-venc-pie{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;}
  .prev-venc-ubi{font-size:12.5px;color:#5a6472;min-width:0;}
  .prev-venc-hist{flex:none;border:0;background:#eef3fb;color:#0060D6;border-radius:8px;
    padding:7px 11px;font-size:12.5px;font-weight:700;font-family:inherit;cursor:pointer;}
  .prev-venc-hist i{margin-right:3px;}
  .prev-chip{font-size:11px;font-weight:700;padding:4px 9px;border-radius:20px;}
  .prev-chip.amar{background:#fff6e0;color:#9a6b00;}
  .prev-chip.gris{background:#eef1f5;color:#5a6472;}
  .prev-tk{background:#fff;border:1px solid #d7dee7;border-radius:10px;padding:10px 12px;
    margin-bottom:7px;cursor:pointer;}
  .prev-tk.on{border-color:#0060D6;background:#f2f7fe;box-shadow:inset 0 0 0 1px #0060D6;}
  .prev-tk.cerca{border-left:3px solid #0060D6;}
  .prev-tk-cab{display:flex;justify-content:space-between;align-items:center;gap:8px;}
  .prev-tk-num{font-family:ui-monospace,Menlo,monospace;font-size:12px;font-weight:700;color:#5a6472;}
  .prev-tk-tit{font-size:13.5px;font-weight:700;margin-top:4px;line-height:1.3;}
  .prev-tk-ubi{font-size:11.5px;color:#8a93a0;margin-top:2px;}
  .prev-btn-baja{background:#fdecea!important;color:#c0392b!important;
    border:1px solid #eebbb4!important;}
  .prev-btn-baja.prev-grande{background:#c0392b!important;color:#fff!important;
    border:0!important;}
  .prev-chk{display:flex;align-items:center;gap:9px;background:#fff;border:1px solid #d7dee7;
    border-radius:9px;padding:10px 11px;margin-bottom:6px;font-size:13px;}
  .prev-chk input{width:19px;height:19px;flex:0 0 auto;}
  .prev-hito{background:#fff;border:1px solid #e3e8ef;border-left:3px solid #c3ccd8;
    border-radius:10px;padding:11px 13px;margin-bottom:9px;}
  .prev-hito-cab{display:flex;justify-content:space-between;align-items:center;gap:8px;}
  .prev-hito-fecha{font-size:11px;color:#8a93a0;font-family:ui-monospace,Menlo,monospace;}
  .prev-hito-tit{font-size:14px;font-weight:700;margin-top:6px;}
  .prev-hito-det{font-size:12.5px;color:#5a6472;margin-top:3px;line-height:1.4;}
  .prev-hito-quien{font-size:11.5px;color:#8a93a0;margin-top:5px;}
  .prev-hito.abrible{cursor:pointer;}
  .prev-chip.verde{background:#eaf7ee;color:#1f7a3a;}
  .prev-hito-ver{margin-top:9px;padding-top:8px;border-top:1px solid #eef1f5;font-size:12.5px;
    font-weight:700;color:#0060D6;display:flex;align-items:center;justify-content:space-between;}
  .prev-atras{border:0;background:none;color:#0060D6;font:inherit;font-size:14px;font-weight:700;
    padding:2px 0 12px;cursor:pointer;display:flex;align-items:center;gap:6px;}
  .prev-pdet-res{display:flex;gap:10px;align-items:center;border-radius:12px;padding:12px 14px;margin-bottom:4px;}
  .prev-pdet-res i{font-size:26px;}
  .prev-pdet-res b{display:block;font-size:16px;}
  .prev-pdet-res span{font-size:12.5px;opacity:.85;}
  .prev-pdet-res.bien{background:#eaf7ee;color:#1f7a3a;}
  .prev-pdet-res.mal{background:#fdecea;color:#c0392b;}
  .prev-venc.abrible{cursor:pointer;}
  .prev-pd-it{display:flex;gap:8px;align-items:flex-start;background:#f7f9fb;border-radius:8px;padding:8px 10px;}
  .prev-pd-it > i{font-size:17px;margin-top:1px;color:#aeb6c1;flex:none;}
  .prev-pd-it.ok > i{color:#1f7a3a;} .prev-pd-it.desvio{background:#fdecea;} .prev-pd-it.desvio > i{color:#c0392b;}
  .prev-pd-cuerpo{flex:1;min-width:0;}
  .prev-pd-fila{display:flex;justify-content:space-between;gap:10px;align-items:baseline;}
  .prev-pd-et{font-size:13px;color:#1a2733;}
  .prev-pd-et small{color:#8a93a0;font-size:11px;}
  .prev-pd-val{font-size:13.5px;white-space:nowrap;}
  .prev-pd-it.desvio .prev-pd-val{color:#c0392b;}
  .prev-pd-it{margin-bottom:6px;}
  .prev-pd-sub{font-size:11.5px;color:#8a93a0;margin-top:2px;}
  .prev-pd-mot{font-size:11.5px;color:#c0392b;font-weight:600;margin-top:2px;}
  .prev-pd-fotos{display:flex;flex-wrap:wrap;gap:6px;}
  .prev-pd-fotos a{font-size:12.5px;font-weight:600;color:#0060D6;background:#eef3fb;border-radius:8px;
    padding:6px 10px;text-decoration:none;}
  .prev-pd-gps{font-size:12px;color:#5a6472;}
  .prev-fotos{display:flex;gap:8px;flex-wrap:wrap;}
  .prev-foto{position:relative;width:74px;height:74px;border-radius:10px;overflow:hidden;
    border:1px solid #d7dee7;}
  .prev-foto img{width:100%;height:100%;object-fit:cover;}
  .prev-foto button{position:absolute;top:2px;right:2px;width:20px;height:20px;border:0;
    border-radius:50%;background:rgba(0,0,0,.6);color:#fff;font-size:14px;cursor:pointer;line-height:1;}
  .prev-add{display:flex;align-items:center;justify-content:center;background:#f4f6f8;
    cursor:pointer;font-size:22px;color:#8a93a0;}
  #prev-scan-wrap{position:relative;border-radius:14px;overflow:hidden;background:#000;
    aspect-ratio:1;margin-bottom:12px;}
  #prev-video{width:100%;height:100%;object-fit:cover;}
  #prev-mira{position:absolute;inset:18%;border:3px solid rgba(255,255,255,.85);border-radius:14px;}
  #prev-badge{display:none;min-width:16px;height:16px;border-radius:8px;
    background:#c0392b;color:#fff;font-size:10px;font-weight:700;line-height:16px;
    text-align:center;padding:0 4px;margin-left:4px;}
  #prev-toast{position:fixed;left:50%;bottom:82px;transform:translateX(-50%) translateY(20px);
    background:#1a2733;color:#fff;padding:11px 16px;border-radius:10px;font-size:13px;
    opacity:0;transition:.2s;pointer-events:none;z-index:9999;max-width:88%;text-align:center;}
  #prev-toast.on{opacity:1;transform:translateX(-50%) translateY(0);}
  #prev-res{display:none;position:fixed;inset:0;z-index:10000;background:rgba(10,20,30,.55);
    align-items:center;justify-content:center;padding:20px;}
  #prev-res.on{display:flex;}
  .prev-res-caja{background:#fff;border-radius:16px;padding:22px 20px 16px;max-width:420px;width:100%;
    text-align:center;border-top:8px solid #27ae60;box-shadow:0 12px 40px rgba(0,0,0,.3);}
  #prev-res.cola .prev-res-caja{border-top-color:#c0392b;}
  #prev-res.error .prev-res-caja{border-top-color:#c0392b;}
  .prev-res-caja i{font-size:52px;display:block;margin-bottom:6px;color:#27ae60;}
  #prev-res.cola .prev-res-caja i{color:#c0392b;}
  #prev-res.cola .prev-res-caja b{color:#c0392b;}
  #prev-res.error .prev-res-caja i{color:#c0392b;}
  .prev-res-caja b{display:block;font-size:19px;line-height:1.25;margin-bottom:8px;color:#1a2733;}
  .prev-res-caja p{font-size:15px;line-height:1.4;color:#34495e;margin:0 0 14px;}
  .prev-res-caja .prev-btn{width:100%;margin-top:6px;}
  #prev-aviso-cola.prev-mal{border-color:#c0392b;background:#fdecea;}
  #prev-aviso-cola .prev-cola-acc{display:flex;gap:8px;margin-top:8px;}
  #prev-aviso-cola .prev-cola-acc .prev-btn{flex:1;margin:0;}
  `;

  const HTML = `
  <div class="prev-pant" id="prev-pant-inicio">
    <div id="prev-aviso-cola" class="prev-card prev-warn" style="display:none"></div>
    <div id="prev-inicio-cuerpo"></div>
  </div>

  <div class="prev-pant" id="prev-pant-scan">
    <div id="prev-scan-wrap"><video id="prev-video" muted playsinline></video><div id="prev-mira"></div></div>
    <div class="prev-hint" style="text-align:center">
      Apuntá al código de la etiqueta. <span id="prev-contador"></span>
    </div>
    <div id="prev-scan-error" class="prev-card prev-warn" style="display:none"></div>
    <label class="prev-lbl">¿Etiqueta ilegible? Escribí el código</label>
    <input id="prev-manual" class="prev-input" placeholder="ICR-AA-0042"
           autocapitalize="characters" autocomplete="off">
    <button class="prev-btn prev-sec" onclick="PREV.cargarManual()">Buscar</button>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Volver</button>
  </div>

  <div class="prev-pant" id="prev-pant-alta"><div id="prev-alta-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Cancelar</button></div>

  <div class="prev-pant" id="prev-pant-check"><div id="prev-check-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Cancelar</button></div>

  <div class="prev-pant" id="prev-pant-trabajo"><div id="prev-trabajo-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Cancelar</button></div>

  <div class="prev-pant" id="prev-pant-quehago"><div id="prev-quehago-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Cancelar</button></div>

  <div class="prev-pant" id="prev-pant-bloqueado"><div id="prev-bloqueado-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Volver</button></div>

  <div class="prev-pant" id="prev-pant-baja"><div id="prev-baja-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Cancelar</button></div>

  <div class="prev-pant" id="prev-pant-editar"><div id="prev-editar-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Cancelar</button></div>

  <div class="prev-pant" id="prev-pant-historial"><div id="prev-hist-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Volver</button></div>

  <div class="prev-pant" id="prev-pant-pdet">
    <button class="prev-atras" onclick="PREV.volverHistorial()"><i class="ti ti-arrow-left"></i> Historial del equipo</button>
    <div id="prev-pdet-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.volverHistorial()">Volver al historial</button></div>

  <div class="prev-pant" id="prev-pant-cola"><div id="prev-cola-cuerpo"></div>
    <button class="prev-btn prev-sec" onclick="PREV.inicio()">Volver</button></div>
  `;

  function montar() {
    // CSS
    const st = document.createElement('style');
    st.textContent = CSS;
    document.head.appendChild(st);

    // pantalla propia, dentro del mismo contenedor que las del anfitrión
    const alguna = document.querySelector('.screen');
    const cont = alguna ? alguna.parentNode : document.body;
    const div = document.createElement('div');
    div.className = 'screen';
    div.id = 's-prev';
    div.innerHTML = HTML;
    cont.appendChild(div);

    if (!$('prev-toast')) {
      const tt = document.createElement('div');
      tt.id = 'prev-toast';
      document.body.appendChild(tt);
    }

    // botón en la barra inferior, antes de Config si existe
    const nav = document.querySelector('.bnav');
    if (nav) {
      const cfgBtn = $('bn-config');
      const crear = $('bn-crear');
      // antes de Crear si existe, y si no antes de Config
      const antesDe = crear || cfgBtn;

      const b = document.createElement('button');
      b.className = 'bn';
      b.id = 'bn-prev';
      b.innerHTML = '<i class="ti ti-qrcode"></i>Preventivo<span id="prev-badge"></span>';
      b.onclick = () => abrirModulo('preventivo');
      antesDe ? nav.insertBefore(b, antesDe) : nav.appendChild(b);

      const c = document.createElement('button');
      c.className = 'bn';
      c.id = 'bn-corr';
      c.innerHTML = '<i class="ti ti-tool"></i>Correctivo';
      c.onclick = () => abrirModulo('correctivo');
      antesDe ? nav.insertBefore(c, antesDe) : nav.appendChild(c);

      // El lector tenía que buscarse dentro de Correctivo, que no es donde se
      // le ocurre mirar a alguien que solo quiere consultar un equipo. Pestaña
      // propia, igual que en la app del supervisor.
      const l = document.createElement('button');
      l.className = 'bn';
      l.id = 'bn-lector';
      l.innerHTML = '<i class="ti ti-scan"></i>Lector';
      l.onclick = () => abrirModulo('lector');
      antesDe ? nav.insertBefore(l, antesDe) : nav.appendChild(l);

      // Con cinco pestañas el texto no entra en un celular angosto.
      // Se achica lo justo, sin tocar el CSS del anfitrión.
      const cuantos = nav.querySelectorAll('.bn').length;
      if (cuantos >= 5) {
        nav.querySelectorAll('.bn').forEach((x) => {
          x.style.fontSize = '9px';
          x.style.padding = '10px 2px 12px';
        });
      }

      // La barra del anfitrión es un grid con las columnas fijas por CSS. Al
      // sumar un botón, el nuevo caía a una segunda fila. Se resuelve con flujo
      // automático por columnas y no con un número calculado: hay apps donde un
      // botón aparece y desaparece según el modo, y un número fijo dejaría la
      // barra con una columna de más o de menos.
      if (getComputedStyle(nav).display === 'grid') {
        nav.style.gridTemplateColumns = 'none';
        nav.style.gridAutoFlow = 'column';
        nav.style.gridAutoColumns = '1fr';
      }
    }
  }

  /**
   * Inyecta el nombre del técnico en la pantalla de Configuración del anfitrión.
   *
   * Antes se pedía una sola vez en la pantalla de inicio del preventivo y después
   * desaparecía: si te equivocabas al escribirlo, o entraba otra persona, no
   * había forma de corregirlo. La identidad es configuración, y va donde está
   * el resto de la configuración.
   */
  function montarEnConfig() {
    const cfgPant = $('s-config');
    if (!cfgPant || $('prev-cfg-bloque')) return;

    const bloque = document.createElement('div');
    bloque.id = 'prev-cfg-bloque';
    bloque.innerHTML = `
      <div class="prev-card" style="margin-top:16px">
        <b>Preventivo · quién firma</b>
        <p>Cada preventivo queda firmado con la empresa y con tu nombre. Si lo dejás
           vacío, la app no te va a dejar registrar.</p>
        <label class="prev-lbl">Tu nombre y apellido</label>
        <input id="prev-cfg-tecnico" class="prev-input" placeholder="Ej: Juan Pérez"
               autocomplete="name" value="${esc(TECNICO())}">
        <div class="prev-hint" id="prev-cfg-firma"></div>
        <button class="prev-btn" onclick="PREV.guardarTecnicoConfig()">Guardar</button>
      </div>`;
    cfgPant.appendChild(bloque);
    actualizarFirma();
  }

  function actualizarFirma() {
    const el = $('prev-cfg-firma');
    if (el) el.textContent = 'Va a figurar como: ' + FIRMA();
  }

  function guardarTecnicoConfig() {
    const v = ($('prev-cfg-tecnico') && $('prev-cfg-tecnico').value.trim()) || '';
    if (v.length < 3) { aviso('Escribí tu nombre completo'); return; }
    cfg.tecnico = v;
    guardarJson(CFG_PROP, cfg);
    actualizarFirma();
    aviso('Guardado');
  }

  // 'preventivo' o 'correctivo'. Es la misma pantalla con distinto contenido:
  // duplicarla obligaría a mantener dos veces el selector de institución, el
  // escáner y la cola.
  let seccion = 'preventivo';

  function abrirModulo(cual) {
    seccion = ['correctivo', 'lector'].includes(cual) ? cual : 'preventivo';
    const boton = seccion === 'correctivo' ? 'bn-corr'
                 : seccion === 'lector' ? 'bn-lector' : 'bn-prev';
    if (typeof window.navTo === 'function') window.navTo('s-prev', boton);
    else {
      document.querySelectorAll('.screen').forEach((x) => x.classList.remove('active'));
      $('s-prev').classList.add('active');
    }
    inicio();
  }

  function inicio() {
    AUD = null;
    renderInicio();
  }

  /**
   * Pone al día el globito sin abrir la pestaña: al arrancar, al volver a la app y
   * cada tanto. Pide lo mismo que la pantalla de inicio (semáforo y auditorías).
   */
  async function actualizarTareas() {
    if (ROL !== 'oficial' || !cfg.institucion || !navigator.onLine) return;
    try {
      const [r] = await Promise.all([
        api('/semaforo?institucion=' + encodeURIComponent(cfg.institucion) +
            '&responsable=' + encodeURIComponent(FILTRO()), { timeout: 15000 }),
        cargarAuditorias(cfg.institucion),
      ]);
      TAREAS.prev = (r.atencion || []).filter((e) => estadoEquipo(e) !== 'verde').length;
      pintarBadge();
    } catch (e) { /* sin señal: queda el último número */ }
  }

  /* ── API pública (la usan los onclick del HTML) ─────────────────────── */
  window.matchMedia('(min-width:1000px)').addEventListener('change', () => {
    const p = $('prev-pant-inicio');
    if (p && p.classList.contains('on')) renderInicio();
  });

  window.PREV = {
    inicio, escanear, cargarManual, abrirCodigo, cambiarInstitucion, guardarTecnico,
    guardarTecnicoConfig, correctivo,
    recargarVinculos: () => cargarVinculosAlta(tipoDe(($('prev-a-tipo') || {}).value)),
    lugarCambio: () => {
      cargarVinculosAlta(tipoDe(($('prev-a-tipo') || {}).value));
      sugerirEmpresa();
    },
    tipoTrabajo, elegirTicket, guardarTrabajo, verHistorial, abrirTrabajo,
    editar, guardarEdicion, pedirBaja, guardarBaja, mostrarBloqueado,
    filtrarLugar, filtrarEstado, abrirPreventivo, volverHistorial,
    motivoNoCorrectivo: setMotivoNoCorrectivo,
    altaTipoCambio, altaCompresores, guardarAlta, cambiarNivel, todoConforme, set, setNum, setTxt, signo,
    guardarRegistro, guardarAuditoria, abrirAuditoria,
    agregarFotos, sincronizar, verificarAltas,
    quitarFoto: (i) => { fotos.splice(i, 1); pintarFotos(); },
    // solo para pruebas automatizadas: agrega una foto sin pasar por la cámara
    __test_agregarFoto: (b64) => {
      fotos.push({ base64: b64 || 'AAAA', nombre: 'prueba.jpg' });
      pintarFotos();
    },
    diagnostico,
    verCola: () => { renderCola(); mostrar('prev-pant-cola'); },
  };

  /* ── Arranque ───────────────────────────────────────────────────────── */
  async function arrancar() {
    // Sin esto el navegador puede borrar la cola (iPhone lo hace tras días sin
    // abrir la app) y con ella preventivos que nunca se enviaron.
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
    montar();
    montarEnConfig();
    await cargarData();
    await cargarCola();
    await cargarVerif();
    await cargarTipos(false);
    if (cfg.institucion) {
      try { await cargarInventario(cfg.institucion, false); } catch (e) {}
    }
    if (COLA.length) sincronizar(true);
    actualizarTareas();
    setInterval(() => { if (document.visibilityState === 'visible') actualizarTareas(); }, 5 * 60 * 1000);
    verificarAltas();
  }

  window.addEventListener('online', () => { sincronizar(true); verificarAltas(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (COLA.length) sincronizar(true);
    verificarAltas();
    // al volver a la app se trae lo que cargaron otros (respeta el TTL)
    if (cfg.institucion) cargarInventario(cfg.institucion, false).catch(() => {});
    actualizarTareas();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', arrancar);
  } else {
    arrancar();
  }
})();
