/* ═══════════════════════════════════════════════════════════════════════
   GO Mantenimiento · Preventivo QR — bandeja del referente
   ───────────────────────────────────────────────────────────────────────
   Se enchufa en index.html sin tocar su código: inyecta su propia pantalla,
   su botón en la barra inferior y su CSS.

   INSTALACIÓN (dos líneas antes de </body>):

       <script src="./bandeja-ui.js"></script>

   El ticket se crea con ticket-correctivo.js (cargarlo antes que este
   archivo): es el mismo código que usa el Panel de control.
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  if (window.__BANDEJA_CARGADA) return;
  window.__BANDEJA_CARGADA = true;

  var BUILD = 'BAN-v7';

  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  function cfg() {
    try { return JSON.parse(localStorage.getItem('area51_config') || '{}'); }
    catch (e) { return {}; }
  }
  var PROXY = function () {
    var c = cfg();
    return (c.proxy && c.proxy.indexOf('gored-proxy.onrender') === -1)
      ? c.proxy : 'https://gored-proxy-ov5y.onrender.com';
  };
  var API = function () { return PROXY() + '/api/preventivo'; };
  var EMAIL = function () { return (cfg().mi_email || '').trim(); };
  var PASS = function () { return cfg().portal_pass || ''; };
  var QUIEN = function () {
    var c = cfg();
    var s = (window.sectorInfo && c.sector_id) ? window.sectorInfo(c.sector_id) : null;
    return (s && s.ref) || c.mi_email || 'referente';
  };

  /** Instituciones (ids) del sector elegido; null si la app no trae el mapa. */
  function idsSector() {
    var mapa = null;
    try { mapa = (typeof FACILITY_SECTOR !== 'undefined') ? FACILITY_SECTOR : null; } catch (e) {}
    if (!mapa) return null;
    var sector = null;
    try { sector = (typeof SECTOR_ID !== 'undefined') ? SECTOR_ID : null; } catch (e) {}
    sector = Number(sector || cfg().sector_id || 2);
    return Object.keys(mapa).filter(function (k) { return Number(mapa[k]) === sector; }).map(Number);
  }

  /**
   * Solo lo del sector que está configurado en Config. Se calcula cada vez que
   * se consulta, así un cambio de sector se nota sin recargar. Un sector sin
   * instituciones asignadas no muestra nada.
   */
  function alcance(ruta) {
    var ids = idsSector();
    if (!ids) return ruta;
    return ruta + (ruta.indexOf('?') === -1 ? '?' : '&') + 'instituciones=' + (ids.length ? ids.join(',') : '0');
  }

  var PENDIENTES = [];
  var CAMBIOS = [];
  var cargando = false;

  function aviso(m) {
    if (typeof window.toast === 'function') return window.toast(m);
    var el = $('ban-toast');
    if (!el) return;
    el.textContent = m;
    el.classList.add('on');
    clearTimeout(aviso._t);
    aviso._t = setTimeout(function () { el.classList.remove('on'); }, 3200);
  }

  function pedir(ruta, opciones) {
    var o = Object.assign({ headers: {} }, opciones || {});
    if (o.body && typeof o.body !== 'string') {
      o.body = JSON.stringify(o.body);
      o.headers['Content-Type'] = 'application/json';
    }
    return fetch(API() + ruta, o).then(function (r) {
      return r.text().then(function (txt) {
        var j = null;
        try { j = JSON.parse(txt); } catch (e) {}
        if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
        return j;
      });
    });
  }

  /* ── carga ──────────────────────────────────────────────────────── */
  function cargar() {
    if (cargando) return;
    cargando = true;
    var c = $('ban-cuerpo');
    if (c) c.innerHTML = '<div class="ban-cargando">Buscando correctivos pendientes…</div>';

    Promise.all([
      pedir(alcance('/bandeja')),
      // las correcciones que pidieron los técnicos se revisan en el mismo lugar
      pedir(alcance('/cambios?estado=pendiente')).catch(function () { return { cambios: [] }; }),
    ]).then(function (rs) {
      PENDIENTES = rs[0].pendientes || [];
      CAMBIOS = rs[1].cambios || [];
      pintar();
      pintarBadge();
    }).catch(function (e) {
      if (c) {
        c.innerHTML = '<div class="ban-card ban-mal"><b>No se pudo consultar</b>' +
          '<p>' + esc(e.message) + '</p>' +
          '<p>Si el servidor estuvo dormido puede tardar hasta un minuto. ' +
          'Probá de nuevo.</p>' +
          '<button class="ban-btn" onclick="BANDEJA.cargar()">Reintentar</button></div>';
      }
    }).then(function () { cargando = false; });
  }

  function pintarBadge() {
    var b = $('ban-badge');
    if (!b) return;
    var total = PENDIENTES.length + CAMBIOS.length;
    b.textContent = total;
    b.style.display = total ? 'inline-block' : 'none';
  }

  function fechaCorta(iso) {
    var s = String(iso || '');
    if (!s) return '';
    var d = new Date(s);
    if (isNaN(d)) return s.slice(0, 16).replace('T', ' ');
    return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' }) + ' ' +
           d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
  }

  function pintar() {
    var c = $('ban-cuerpo');
    if (!c) return;

    if (!EMAIL() || !PASS()) {
      c.innerHTML = '<div class="ban-card ban-ojo"><b>Falta tu acceso al portal</b>' +
        '<p>Para crear los tickets desde acá hacen falta tu email y contraseña del ' +
        'portal, los mismos que usás para crear un ticket a mano.</p>' +
        '<p>Cargalos en <b>Config</b> y volvé.</p></div>';
      return;
    }

    if (!PENDIENTES.length && !CAMBIOS.length) {
      c.innerHTML = '<div class="ban-vacio">Nada esperando revisión.<br>' +
        'Todos los preventivos registrados salieron conformes.</div>';
      return;
    }

    c.innerHTML = pintarCambios() + PENDIENTES.map(function (x) {
      var desvios = (x.desvios || []).map(function (d) {
        return '<div class="ban-desvio"><b>' + esc(d.etiqueta || d.campo) + '</b>: ' +
          esc(d.regla || d.valor) + '</div>';
      }).join('');
      var alcance = x.afecta_ambientes
        ? '<div class="ban-alcance">De este equipo dependen ' + x.afecta_ambientes +
          ' ambiente' + (x.afecta_ambientes > 1 ? 's' : '') + '</div>'
        : '';
      return '<div class="ban-caso" data-id="' + esc(x.correctivo_id) + '">' +
        '<div class="ban-cab"><span class="ban-id">' + esc(x.equipo_id) + '</span>' +
        '<span class="ban-fecha">' + esc(fechaCorta(x.fecha_deteccion)) + '</span></div>' +
        lugarExacto(x) +
        '<div class="ban-ubi">' + esc(x.referencia) + '</div>' +
        '<div class="ban-quien">Lo detectó ' + esc(x.detectado_por || 'sin identificar') + '</div>' +
        alcance + desvios +
        '<div class="ban-acc">' +
        '<button class="ban-btn ban-ok" data-acc="confirmado">' +
          '<i class="ti ti-ticket"></i> Crear ticket</button>' +
        '<button class="ban-btn ban-no" data-acc="descartado">Descartar</button>' +
        '</div><div class="ban-msg" data-msg></div></div>';
    }).join('');
  }

  /**
   * Las peticiones de los técnicos sobre un equipo, separadas en dos clases.
   *
   * Un pedido de baja no es "cambió la marca": es una decisión de otro peso.
   * Va primero, con otro color y otro verbo, para que nunca se confunda con
   * una corrección de dato entre muchas.
   */
  /**
   * Dónde está exactamente el equipo ("Habitación 5"). La referencia solo dice
   * institución, lugar y piso, y con eso no se sabe de cuál de los equipos del
   * piso se trata.
   */
  function lugarExacto(x) {
    return x.ubicacion_detalle
      ? '<div class="ban-lugar"><i class="ti ti-map-pin"></i> ' + esc(x.ubicacion_detalle) + '</div>'
      : '<div class="ban-lugar ban-lugar-falta"><i class="ti ti-map-pin"></i> Sin ubicación cargada en el equipo</div>';
  }

  function esBaja(c) { return c.campo === 'estado_equipo' && c.valor_nuevo === 'fuera_servicio'; }

  function pintarCambios() {
    if (!CAMBIOS.length) return '';
    var bajas = CAMBIOS.filter(esBaja);
    var datos = CAMBIOS.filter(function (c) { return !esBaja(c); });

    return pintarBajas(bajas) + pintarCorrecciones(datos);
  }

  function pintarBajas(lista) {
    if (!lista.length) return '';
    return '<div class="ban-tit" style="font-size:15px;margin:4px 0 8px;color:#c0392b">' +
      '⚠ Piden dar de baja estos equipos</div>' +
      lista.map(function (c) {
        return '<div class="ban-caso ban-cambio ban-baja" data-cambio="' + esc(c.cambio_id) + '">' +
          '<div class="ban-cab"><span class="ban-id">' + esc(c.equipo_id) + '</span>' +
          '<span class="ban-fecha">' + esc(fechaCorta(c.fecha)) + '</span></div>' +
          lugarExacto(c) +
          '<div class="ban-ubi">' + esc(c.referencia) + '</div>' +
          '<div class="ban-quien">Lo pidió ' + esc(c.solicitado_por) + '</div>' +
          '<div class="ban-desvio" style="background:#fdecea;color:#8b291f">' +
            '<b>' + (/^Reemplazo:/.test(c.motivo || '') ? 'Piden reemplazarlo'
              : 'Piden darlo de baja') + '</b><br>' +
            esc((c.motivo || 'sin detalle').replace(/^(Reemplazo|Baja):\s*/, '')) + '</div>' +
          '<div class="ban-acc">' +
          '<button class="ban-btn" style="background:#c0392b;color:#fff" ' +
            'data-cacc="aprobado">Dar de baja</button>' +
          '<button class="ban-btn ban-no" data-cacc="rechazado">Mantener en servicio</button>' +
          '</div><div class="ban-msg" data-msg></div></div>';
      }).join('');
  }

  function pintarCorrecciones(lista) {
    if (!lista.length) return '';
    return '<div class="ban-tit" style="font-size:15px;margin:4px 0 8px">' +
      'Correcciones pedidas</div>' +
      lista.map(function (c) {
        return '<div class="ban-caso ban-cambio" data-cambio="' + esc(c.cambio_id) + '">' +
          '<div class="ban-cab"><span class="ban-id">' + esc(c.equipo_id) + '</span>' +
          '<span class="ban-fecha">' + esc(fechaCorta(c.fecha)) + '</span></div>' +
          lugarExacto(c) +
          '<div class="ban-ubi">' + esc(c.referencia) + '</div>' +
          '<div class="ban-quien">Lo pidió ' + esc(c.solicitado_por) + '</div>' +
          '<div class="ban-desvio" style="background:#eef3fb">' +
            '<b>' + esc(c.campo.replace(/_/g, ' ')) + '</b>: ' +
            esc(c.valor_anterior || '(vacío)') + ' → <b>' + esc(c.valor_nuevo) + '</b></div>' +
          (c.motivo ? '<div class="ban-ubi">' + esc(c.motivo) + '</div>' : '') +
          '<div class="ban-acc">' +
          '<button class="ban-btn ban-ok" data-cacc="aprobado">Aprobar</button>' +
          '<button class="ban-btn ban-no" data-cacc="rechazado">Rechazar</button>' +
          '</div><div class="ban-msg" data-msg></div></div>';
      }).join('');
  }

  document.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[data-cacc]') : null;
    if (!b) return;
    var caso = b.closest('.ban-cambio');
    if (!caso) return;

    var id = caso.getAttribute('data-cambio');
    var acc = b.getAttribute('data-cacc');
    var msg = caso.querySelector('[data-msg]');

    var motivo = '';
    if (acc === 'rechazado') {
      motivo = prompt('¿Por qué se rechaza? Queda registrado.');
      if (motivo === null || !motivo.trim()) return;
    }

    caso.querySelectorAll('button').forEach(function (x) { x.disabled = true; });
    if (msg) { msg.textContent = 'Guardando…'; msg.className = 'ban-msg on'; }

    pedir('/cambio/' + encodeURIComponent(id), {
      method: 'POST',
      body: { accion: acc, decidido_por: QUIEN(), motivo_decision: (motivo || '').trim() },
    }).then(function () {
      CAMBIOS = CAMBIOS.filter(function (x) { return x.cambio_id !== id; });
      if (caso.parentNode) caso.parentNode.removeChild(caso);
      pintarBadge();
      if (!PENDIENTES.length && !CAMBIOS.length) pintar();
      aviso(acc === 'aprobado' ? 'Cambio aplicado' : 'Cambio rechazado');
      setTimeout(cargar, 600);
    }).catch(function (err) {
      caso.querySelectorAll('button').forEach(function (x) { x.disabled = false; });
      if (msg) { msg.textContent = 'Error: ' + err.message; msg.className = 'ban-msg on mal'; }
    });
  });

  /* ── acciones ───────────────────────────────────────────────────── */
  document.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[data-acc]') : null;
    if (!b || !b.closest('.ban-caso')) return;

    var caso = b.closest('.ban-caso');
    var id = caso.getAttribute('data-id');
    var acc = b.getAttribute('data-acc');
    var dato = PENDIENTES.filter(function (x) { return x.correctivo_id === id; })[0];
    if (!dato) return;

    if (acc === 'descartado') return descartar(caso, dato);
    confirmar(caso, dato);
  });

  function bloquear(caso, texto) {
    var bs = caso.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) bs[i].disabled = true;
    var m = caso.querySelector('[data-msg]');
    if (m) { m.textContent = texto; m.className = 'ban-msg on'; }
  }
  function desbloquear(caso, texto, mal) {
    var bs = caso.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) bs[i].disabled = false;
    var m = caso.querySelector('[data-msg]');
    if (m) { m.textContent = texto; m.className = 'ban-msg on' + (mal ? ' mal' : ''); }
  }

  function descartar(caso, dato) {
    // Descartar es la decisión que después nadie recuerda por qué se tomó.
    var motivo = prompt('¿Por qué se descarta? Queda registrado.');
    if (motivo === null || !motivo.trim()) return;

    bloquear(caso, 'Guardando…');
    pedir('/correctivo/' + encodeURIComponent(dato.correctivo_id), {
      method: 'POST',
      body: { accion: 'descartado', decidido_por: QUIEN(), motivo: motivo.trim() },
    }).then(function () {
      sacar(caso, dato, 'Descartado');
    }).catch(function (e) {
      desbloquear(caso, 'Error: ' + e.message, true);
    });
  }

  /**
   * Crear el ticket y recién después marcar el correctivo: eso lo resuelve
   * ticket-correctivo.js, que comparte con el Panel de control.
   */
  function confirmar(caso, dato) {
    if (!window.TicketCorrectivo) {
      desbloquear(caso, 'No se creó: falta cargar ticket-correctivo.js', true);
      return;
    }

    var m = caso.querySelector('[data-msg]');
    bloquear(caso, '');

    window.TicketCorrectivo.confirmar(dato, function () {
      return pedir('/correctivo/' + encodeURIComponent(dato.correctivo_id), {
        method: 'POST',
        body: { accion: 'confirmado', decidido_por: QUIEN() },
      });
    }, function (texto) {
      if (m) m.textContent = texto;
    }).then(function () {
      sacar(caso, dato, 'Ticket creado');
      if (typeof window.refrescar === 'function') {
        try { window.refrescar(false); } catch (e) {}
      }
    }).catch(function (e) {
      if (e.ticketCreado) {
        // los botones quedan bloqueados: confirmar de nuevo duplicaría el ticket
        if (m) {
          m.textContent = 'El ticket SÍ se creó, pero no se pudo guardar la decisión (' +
            e.message + '). No lo confirmes otra vez: actualizá y descartalo ' +
            'indicando que ya tiene ticket.';
          m.className = 'ban-msg on mal';
        }
        return;
      }
      desbloquear(caso, 'No se creó: ' + e.message, true);
    });
  }

  /**
   * Saca el caso de la lista.
   *
   * Se quita del DOM en el acto y además se vuelve a consultar el servidor.
   * Antes se esperaban dos segundos para removerlo y se confiaba en el estado
   * en memoria: si el usuario cambiaba de pestaña en el medio, o si algo del
   * encadenado fallaba, el caso quedaba visible aunque ya estuviera decidido.
   */
  function sacar(caso, dato, texto) {
    PENDIENTES = PENDIENTES.filter(function (x) {
      return x.correctivo_id !== dato.correctivo_id;
    });
    if (caso.parentNode) caso.parentNode.removeChild(caso);
    pintarBadge();
    if (!PENDIENTES.length) pintar();
    aviso(texto + ' · ' + dato.equipo_id);

    // el servidor es la verdad: se refresca por si hubo otra decisión en paralelo
    setTimeout(cargar, 600);
  }

  /* ── estado de preventivos y auditorías del sector ──────────────── */
  var TURNO = 0;            // descarta respuestas viejas (p. ej. tras cambiar de sector)
  var DIAS_RECIENTE = 30;
  var MAX_FILAS = 40;

  var simple = function (s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  };
  var plural = function (n, uno, varios) { return n + ' ' + (n === 1 ? uno : varios); };
  var diaMes = function (iso) {
    var p = String(iso || '').slice(0, 10).split('-');
    return p.length === 3 ? p[2] + '/' + p[1] : '';
  };
  function reciente(iso) {
    var t = Date.parse(String(iso || '').slice(0, 10) + 'T00:00:00');
    return !isNaN(t) && Date.now() - t <= (DIAS_RECIENTE + 1) * 864e5;
  }
  function textoDias(d) {
    if (d === null || d === undefined) return 'sin fecha';
    if (d < 0) return 'venció hace ' + Math.abs(d) + ' d';
    return d === 0 ? 'vence hoy' : 'vence en ' + d + ' d';
  }
  function caja(n, texto, color) {
    return '<div class="ban-num"><b style="color:' + color + '">' + n + '</b><span>' + texto + '</span></div>';
  }
  function fila(titulo, derecha, detalle) {
    return '<div class="ban-fila"><div class="ban-cab"><span class="ban-id">' + esc(titulo) + '</span>' +
      '<span class="ban-fecha">' + esc(derecha) + '</span></div>' +
      (detalle ? '<div class="ban-ubi">' + esc(detalle) + '</div>' : '') + '</div>';
  }
  function lista(titulo, items, pintarUno) {
    if (!items.length) return '';
    var resto = items.length - MAX_FILAS;
    return '<details class="ban-det"><summary>' + titulo + ' (' + items.length + ')</summary>' +
      items.slice(0, MAX_FILAS).map(pintarUno).join('') +
      (resto > 0 ? '<div class="ban-ubi">y ' + resto + ' más: verlos en el Panel de control</div>' : '') +
      '</details>';
  }
  function lugarDe(x) {
    return [x.institucion, x.lugar, x.piso, x.ubicacion_detalle].filter(Boolean).join(' · ');
  }

  function cargarEstado() {
    var turno = ++TURNO;
    var est = $('ban-estado'), aud = $('ban-aud'), ofi = $('ban-ofi');
    if (!est || !aud || !ofi) return;
    var ids = idsSector() || [];
    // tras cambiar de sector no se muestran los datos del anterior mientras carga
    if (est.getAttribute('data-sector') !== ids.join()) {
      est.setAttribute('data-sector', ids.join());
      est.innerHTML = aud.innerHTML = ofi.innerHTML = '';
    }
    if (!ids.length) {
      est.innerHTML = '<div class="ban-vacio">Este sector no tiene instituciones asignadas.</div>';
      return;
    }
    if (!est.innerHTML) est.innerHTML = '<div class="ban-cargando">Cargando estado…</div>';

    var fallo = function (que) {
      return function (e) {
        return { error: '<div class="ban-card ban-mal"><b>No se pudo consultar ' + que + '</b><p>' +
          esc(e.message) + '</p></div>' };
      };
    };

    // al_dia=1: además de lo que requiere atención, los que están al día
    var equipos = pedir('/semaforo?responsable=oficial&al_dia=1').then(function (r) {
      return { items: (r.atencion || []).concat(r.al_dia || []).filter(function (x) {
        return ids.indexOf(Number(x.institucion_id)) !== -1;
      }) };
    }).catch(fallo('los preventivos'));

    // el resumen de auditorías se pide de a una institución
    var auditorias = Promise.all(ids.map(function (id) {
      return pedir('/auditoria/resumen?institucion=' + id);
    })).then(function (rs) {
      var t = { habilitada: false, pendientes: [], recientes: [], enCola: 0, liberadas: 0, hechas: 0, revisar: 0 };
      rs.forEach(function (r) {
        if (!r || !r.habilitada) return;
        t.habilitada = true;
        t.enCola += r.en_cola || 0;
        t.liberadas += (r.semana && r.semana.liberadas) || 0;
        t.hechas += (r.semana && r.semana.hechas) || 0;
        t.revisar += (r.para_revisar || []).length;
        t.pendientes = t.pendientes.concat((r.activas || []).filter(function (a) { return a.estado === 'pendiente'; }));
        t.recientes = t.recientes.concat(r.recientes || []);
      });
      return t;
    }).catch(fallo('las auditorías'));

    equipos.then(function (r) {
      if (turno !== TURNO) return;
      est.innerHTML = r.error || pintarEstado(r.items);
    });
    auditorias.then(function (r) {
      if (turno !== TURNO) return;
      aud.innerHTML = r.error || pintarAuditorias(r);
    });
    Promise.all([equipos, auditorias]).then(function (rs) {
      if (turno !== TURNO) return;
      ofi.innerHTML = pintarOficiales(rs[0].items || [], rs[1].recientes || []);
    });
  }

  function pintarEstado(items) {
    var por = { rojo: [], amarillo: [], gris: [], verde: [] };
    items.forEach(function (x) { (por[x.semaforo] || por.rojo).push(x); });
    var uno = function (x) {
      var cuando = x.semaforo === 'gris' ? 'sin 1er preventivo' : textoDias(x.dias_restantes);
      var ultimo = x.ultimo_preventivo
        ? ' · Último ' + diaMes(x.ultimo_preventivo) + (x.ultimo_usuario ? ' por ' + x.ultimo_usuario : '')
        : '';
      return fila(x.equipo_id, cuando, lugarDe(x) + ultimo);
    };
    return '<div class="ban-tit2">Preventivos de los oficiales</div>' +
      (items.length
        ? '<div class="ban-nums">' +
            caja(por.rojo.length, 'Vencidos', '#c0392b') +
            caja(por.amarillo.length, 'Por vencer', '#B8791A') +
            caja(por.verde.length, 'Al día', '#166F45') +
            caja(por.gris.length, 'Sin 1º', '#8a93a0') +
          '</div>' +
          lista('Vencidos', por.rojo, uno) +
          lista('Por vencer', por.amarillo, uno) +
          lista('Sin primer preventivo', por.gris, uno)
        : '<div class="ban-vacio">No hay equipos a cargo de oficiales en este sector.</div>');
  }

  function pintarAuditorias(t) {
    if (!t.habilitada) return '';
    var vencidas = t.pendientes.filter(function (a) { return a.dias !== null && a.dias < 0; }).length;
    var orden = t.pendientes.slice().sort(function (a, b) {
      return (a.dias === null ? 999 : a.dias) - (b.dias === null ? 999 : b.dias);
    });
    var hechas = t.recientes.slice().sort(function (a, b) {
      return String(b.fecha_auditoria).localeCompare(String(a.fecha_auditoria));
    }).filter(function (a) { return reciente(a.fecha_auditoria); });

    return '<div class="ban-tit2">Auditorías</div>' +
      '<div class="ban-nums">' +
        caja(t.pendientes.length, 'Pendientes', '#0060D6') +
        caja(vencidas, 'Vencidas', '#c0392b') +
        caja(t.hechas + '/' + t.liberadas, 'Hechas semana', '#166F45') +
        caja(t.enCola, 'En cola', '#8a93a0') +
      '</div>' +
      (t.revisar ? '<div class="ban-alcance">' + plural(t.revisar, 'observación', 'observaciones') +
        ' sin revisar (se revisan en el Panel de control)</div>' : '') +
      lista('Pendientes', orden, function (a) {
        return fila(a.equipo_id, textoDias(a.dias),
          [a.equipo_referencia, a.proveedor].filter(Boolean).join(' · '));
      }) +
      lista('Hechas en ' + DIAS_RECIENTE + ' días', hechas, function (a) {
        return fila(a.equipo_id, diaMes(a.fecha_auditoria),
          [String(a.resultado || '').replace(/_/g, ' '), a.auditor, a.proveedor].filter(Boolean).join(' · '));
      });
  }

  /**
   * Los preventivos no se asignan a una persona: acá se cuenta quién hizo el
   * último de cada equipo y quién hizo cada auditoría.
   */
  function pintarOficiales(items, auditadas) {
    var oficiales = [];
    try { oficiales = window.misOficiales ? window.misOficiales() : []; } catch (e) {}
    var filas = oficiales.map(function (o) {
      return { nombre: o.nombre, clave: simple(o.nombre), prev: 0, aud: 0, ultimo: '' };
    });
    var otros = {};

    function de(firma) {
      var f = simple(firma);
      if (!f) return null;
      for (var i = 0; i < filas.length; i++) {
        if (filas[i].clave && f.indexOf(filas[i].clave) !== -1) return filas[i];
      }
      return otros[f] || (otros[f] = { nombre: firma, prev: 0, aud: 0, ultimo: '' });
    }
    function anotar(firma, fecha, campo) {
      var p = de(firma);
      if (!p || !reciente(fecha)) return;
      p[campo]++;
      var dia = String(fecha).slice(0, 10);
      if (dia > p.ultimo) p.ultimo = dia;
    }

    items.forEach(function (x) { anotar(x.ultimo_usuario, x.ultimo_preventivo, 'prev'); });
    auditadas.forEach(function (a) { anotar(a.auditor, a.fecha_auditoria, 'aud'); });

    var extra = Object.keys(otros).map(function (k) { return otros[k]; })
      .filter(function (p) { return p.prev || p.aud; });
    var todas = filas.concat(extra);
    if (!todas.length) return '';

    return '<div class="ban-tit2">Por oficial · últimos ' + DIAS_RECIENTE + ' días</div>' +
      '<div class="ban-card">' + todas.map(function (p) {
        return fila(p.nombre, p.ultimo ? 'último ' + diaMes(p.ultimo) : 'sin actividad',
          plural(p.prev, 'equipo con preventivo', 'equipos con preventivo') + ' · ' +
          plural(p.aud, 'auditoría', 'auditorías'));
      }).join('') + '</div>';
  }

  /* ── montaje ────────────────────────────────────────────────────── */
  var CSS = '' +
  '#s-bandeja{padding:14px 14px 90px;}' +
  '.ban-tit{font-size:19px;font-weight:800;letter-spacing:-.02em;margin:0 0 4px;}' +
  '.ban-sub{font-size:13px;color:#5a6472;margin:0 0 16px;line-height:1.5;}' +
  '.ban-tit2{font-size:15px;font-weight:800;margin:4px 0 8px;}' +
  '.ban-nums{display:flex;gap:6px;margin-bottom:8px;}' +
  '.ban-num{flex:1;background:#fff;border:1px solid #e3e8ef;border-radius:10px;padding:9px 4px;text-align:center;}' +
  '.ban-num b{display:block;font-size:20px;}' +
  '.ban-num span{font-size:11px;color:#5a6472;}' +
  '.ban-det{background:#fff;border:1px solid #e3e8ef;border-radius:10px;padding:0 12px;margin-bottom:8px;}' +
  '.ban-det summary{padding:11px 0;font-size:13.5px;font-weight:700;cursor:pointer;}' +
  '.ban-fila{border-top:1px solid #eef1f5;padding:8px 0;}' +
  '.ban-card .ban-fila:first-child{border-top:0;padding-top:0;}' +
  '#ban-ofi .ban-id{font-family:inherit;font-size:14px;}' +
  '#ban-estado,#ban-aud,#ban-ofi{margin-bottom:16px;}' +
  '.ban-card{background:#fff;border:1px solid #e3e8ef;border-radius:12px;padding:14px;margin-bottom:12px;}' +
  '.ban-card b{display:block;margin-bottom:4px;font-size:14px;}' +
  '.ban-card p{margin:4px 0;font-size:13px;color:#5a6472;line-height:1.45;}' +
  '.ban-ojo{border-color:#f5c96b;background:#fffaf0;}' +
  '.ban-mal{border-color:#eebbb4;background:#fbe6e3;}' +
  '.ban-vacio{background:#fff;border:1px dashed #d7dee7;border-radius:12px;padding:32px 18px;' +
    'text-align:center;color:#8a93a0;font-size:14px;line-height:1.6;}' +
  '.ban-cargando{color:#8a93a0;font-size:13px;padding:20px 0;text-align:center;}' +
  '.ban-cambio{border-left-color:#0060D6!important;}' +
  '.ban-baja{border-left-color:#c0392b!important;background:#fffaf9;}' +
  '.ban-caso{background:#fff;border:1px solid #e3e8ef;border-left:4px solid #B8791A;' +
    'border-radius:12px;padding:14px;margin-bottom:12px;transition:opacity .4s;}' +
  '.ban-cab{display:flex;justify-content:space-between;align-items:baseline;gap:10px;}' +
  '.ban-id{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:16px;font-weight:700;}' +
  '.ban-fecha{font-size:12px;color:#8a93a0;white-space:nowrap;}' +
  '.ban-ubi{font-size:13px;color:#48545f;margin-top:3px;}' +
  '.ban-lugar{font-size:16px;font-weight:700;color:#10161d;margin-top:6px;display:flex;align-items:center;gap:5px;}' +
  '.ban-lugar i{color:#0060d6;font-size:17px;}' +
  '.ban-lugar-falta{font-size:13px;font-weight:600;color:#8a5a0f;}' +
  '.ban-quien{font-size:12px;color:#8a93a0;margin-top:2px;}' +
  '.ban-alcance{font-size:12.5px;font-weight:700;color:#B8791A;margin-top:7px;}' +
  '.ban-desvio{background:#fbe6e3;border-radius:8px;padding:8px 11px;margin-top:9px;font-size:13px;}' +
  '.ban-desvio b{font-family:ui-monospace,Menlo,Consolas,monospace;}' +
  '.ban-acc{display:flex;gap:8px;margin-top:13px;}' +
  '.ban-btn{flex:1;padding:12px;border:0;border-radius:9px;font-size:14px;font-weight:700;' +
    'font-family:inherit;cursor:pointer;background:#eef3fb;color:#0060D6;}' +
  '.ban-btn.ban-ok{background:#166F45;color:#fff;}' +
  '.ban-btn.ban-no{flex:0 0 40%;background:#eef1f5;color:#5a6472;}' +
  '.ban-btn:disabled{opacity:.5;}' +
  '.ban-btn i{margin-right:5px;}' +
  '.ban-msg{display:none;font-size:12.5px;margin-top:9px;color:#5a6472;}' +
  '.ban-msg.on{display:block;}' +
  '.ban-msg.mal{color:#c0392b;font-weight:600;}' +
  '.ban-msg.ok{color:#166F45;font-weight:600;}' +
  '#ban-badge{display:none;min-width:16px;height:16px;border-radius:8px;' +
    'background:#c0392b;color:#fff;font-size:10px;font-weight:700;line-height:16px;' +
    'text-align:center;padding:0 4px;margin-left:4px;}' +
  '#ban-toast{position:fixed;left:50%;bottom:84px;transform:translateX(-50%) translateY(20px);' +
    'background:#1a2733;color:#fff;padding:11px 16px;border-radius:10px;font-size:13px;' +
    'opacity:0;transition:.2s;pointer-events:none;z-index:9999;max-width:88%;text-align:center;}' +
  '#ban-toast.on{opacity:1;transform:translateX(-50%) translateY(0);}';

  function montar() {
    var st = document.createElement('style');
    st.textContent = CSS;
    document.head.appendChild(st);

    var alguna = document.querySelector('.screen');
    var cont = alguna ? alguna.parentNode : document.body;
    var div = document.createElement('div');
    div.className = 'screen';
    div.id = 's-bandeja';
    div.innerHTML =
      '<div id="ban-estado"></div>' +
      '<div id="ban-aud"></div>' +
      '<div id="ban-ofi"></div>' +
      '<div class="ban-tit">Correctivos para revisar</div>' +
      '<p class="ban-sub">Los detectó el preventivo. No se abre ningún ticket solo: ' +
      'vos decidís cuál va a trabajo.</p>' +
      '<div id="ban-cuerpo"></div>' +
      '<button class="ban-btn" style="margin-top:6px" onclick="BANDEJA.cargar();BANDEJA.estado()">Actualizar</button>';
    cont.appendChild(div);

    if (!$('ban-toast')) {
      var tt = document.createElement('div');
      tt.id = 'ban-toast';
      document.body.appendChild(tt);
    }

    var nav = document.querySelector('.bnav');
    if (nav) {
      var b = document.createElement('button');
      b.className = 'bn';
      b.id = 'bn-bandeja';
      b.innerHTML = '<i class="ti ti-clipboard-check"></i>Preventivo<span id="ban-badge"></span>';
      b.onclick = abrir;
      var cfgBtn = $('bn-config');
      if (cfgBtn) nav.insertBefore(b, cfgBtn); else nav.appendChild(b);

      // La barra del anfitrión es un grid. Fijar las columnas con un número
      // calculado al montar se rompe: el botón "Crear" aparece y desaparece
      // según el modo premium, y la barra queda con una columna de más o de
      // menos. Con flujo automático por columnas se acomoda sola, y los
      // botones ocultos no ocupan lugar.
      if (getComputedStyle(nav).display === 'grid') {
        nav.style.gridTemplateColumns = 'none';
        nav.style.gridAutoFlow = 'column';
        nav.style.gridAutoColumns = '1fr';
      }
    }
    console.log('[bandeja] build:', BUILD);
  }

  function abrir() {
    if (typeof window.navTo === 'function') window.navTo('s-bandeja', 'bn-bandeja');
    else {
      var ss = document.querySelectorAll('.screen');
      for (var i = 0; i < ss.length; i++) ss[i].classList.remove('active');
      $('s-bandeja').classList.add('active');
    }
    cargar();
    cargarEstado();
  }

  window.BANDEJA = { abrir: abrir, cargar: cargar, estado: cargarEstado, build: BUILD };

  function arrancar() {
    montar();
    // se consulta al arrancar solo para marcar el badge: tiene que contar las
    // dos cosas que esperan revisión, no solo los correctivos
    Promise.all([
      pedir(alcance('/bandeja')).catch(function () { return { pendientes: [] }; }),
      pedir(alcance('/cambios?estado=pendiente')).catch(function () { return { cambios: [] }; }),
    ]).then(function (rs) {
      PENDIENTES = rs[0].pendientes || [];
      CAMBIOS = rs[1].cambios || [];
      pintarBadge();
    }).catch(function () {});
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && $('s-bandeja') &&
        $('s-bandeja').classList.contains('active')) { cargar(); cargarEstado(); }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', arrancar);
  } else {
    arrancar();
  }
})();
