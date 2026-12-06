// Versión de la app y aviso de versión nueva. Ejecuta las funciones REALES de index.html (con su
// VERSION_APP y sus constantes, y la sincronización sin señal de verdad) en un contexto `vm`, con
// dobles de fetch, de la caché, del reloj, de los temporizadores y de la cola, y comprueba que
//   1) VERSION_APP es el número de CACHE_NAME de service-worker.js, y la página sabe leerlo del
//      service-worker.js real;
//   2) el menú de la cuenta enseña la versión de ESTA página, no la de la caché del service
//      worker, que puede ir por delante;
//   3) si el servidor publica una versión más nueva, o la caché del service worker ya va por
//      delante, aparece el aviso con las dos versiones; con la misma o una anterior, no;
//   4) sin red, con errores o con respuestas que no se entienden no hay aviso ni excepción;
//   5) lo visto no se olvida, y no se pregunta más de una vez por minuto salvo que se fuerce;
//   6) el aviso son dos piezas: la píldora de la barra superior (dentro de la app) y la tarjeta
//      de la pantalla de entrada, que «✕» esconde un rato y vuelve sola;
//   7) «Recargar» pide de nuevo la página y sus archivos y recarga, también si la red falla;
//   8) «Recargar» no parte un ítem de la cola sin señal: si se está subiendo uno, espera a que
//      termine (sin dejar empezar el siguiente) y entonces recarga; si no se sube nada, recarga
//      ya; si la espera pasa del tope o entretanto se abre un formulario, NO recarga y lo dice;
//   9) el arranque es único y pregunta al cargar, cada 15 minutos, al volver a la pestaña, al
//      recuperar la red y cuando cambia el service worker;
//  10) index.html lleva las dos piezas donde toca: la píldora en el flujo de la barra superior,
//      sin posición ni z-index (cualquier modal la tapa), y la tarjeta dentro de la pantalla de
//      entrada.
// Direcciones sintéticas (zzz.test).
//
//   node version-app.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { RAIZ, RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, extraerConst, prueba, resumen, assert } = require('./lib/arnes');

const html = leer(RUTA_INDEX);
const src = scriptPrincipal(html);
const SW = leer(path.join(RAIZ, 'service-worker.js'));
const NOMBRE_CACHE = (/^const CACHE_NAME = '([^']+)';/m.exec(SW) || [])[1];
const CONSTANTES = ['VERSION_APP', 'VERSION_CADA_MS', 'VERSION_SEPARACION_MS', 'VERSION_ESPERA_RECARGA_MS', 'VERSION_ESPERA_SYNC_MS', '_version',
                    '_sincronizandoOffline', '_paginaPorRecargar'];
const FUNCIONES = ['toggleMenuUsuario', 'versionDeServiceWorker', 'leerVersionPublicada', 'leerVersionDeLaCache', 'comprobarVersionNueva',
                   'pintarAvisoVersion', 'posponerAvisoVersion', 'esperarFinDeSincronizacion', 'hayModalAbierto', 'recargarParaActualizar',
                   'mostrarVersionApp', 'iniciarAvisoDeVersion', 'sincronizarRegistrosOffline'];
const FUENTES = [...CONSTANTES.map(c => extraerConst(src, c)), ...FUNCIONES.map(f => extraerFuncion(src, f))].join('\n');

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }
const pausa = () => new Promise(r => setImmediate(r));
// Espera una promesa del código que se prueba, pero no para siempre: si no llega, la prueba falla.
const aTiempo = (promesa, que) => {
  let tope;
  return Promise.race([promesa, new Promise((_, rechazar) => { tope = setTimeout(() => rechazar(new Error(que + ': no terminó')), 2000); })]).finally(() => clearTimeout(tope));
};
// Si aun así una prueba se quedara esperando algo que nunca llega, Node terminaría sin error y sin
// resumen: que eso cuente como fallo.
let terminada = false;
process.on('exit', () => { if(!terminada){ console.log('\n✗ la batería terminó sin llegar al final: alguna prueba se quedó esperando'); process.exitCode = 1; } });
// El service-worker.js real, como lo serviría el servidor si la versión publicada fuera `n`.
const textoSW = n => SW.replace(/^const CACHE_NAME = 'hidivo-v\d+';/m, "const CACHE_NAME = 'hidivo-v" + n + "';");
// Un ítem de la cola sin señal (una observación guardada sin red)
const obs = id => ({ idLocal: id, tipo: 'observacion', creadoOffline: '2026-12-10T10:00:0' + id.charCodeAt(0) % 10 + 'Z', titulo: 'ZZZ ' + id });

// La página. `publicada`: versión que sirve el servidor (por defecto, el service-worker.js real);
// `respuesta`: función que responde al fetch en su lugar; `caches`: lista de nombres de caché, una
// función que la devuelve (o lanza) o undefined (sin API de caché); `nodos`: lo que devuelve
// document.querySelectorAll (los scripts y hojas de estilo de la página); `cola`: los ítems de la
// cola sin señal, que la sincronización real sube con un doble que se resuelve a mano (enVuelo).
function montar({ publicada, respuesta, caches, enLinea = true, visible = true, conAviso = true, conBarra = true, conEtiqueta = true, menuAbierto = false, sinServiceWorker = false, nodos = [], busqueda = '', cola = [] } = {}){
  const reloj = { t: 1000000 };
  const clases = new Set();
  const el = { versionApp: { textContent: 'ZZZ texto anterior' }, menuUsuario: { style: { display: menuAbierto ? 'block' : 'none' } },
               avisoVersion: { style: { display: 'none' } }, avisoVersionDetalle: { textContent: '' },
               avisoVersionBarra: { style: { display: 'none' }, title: 'ZZZ', parentElement: { classList: { toggle: (c, poner) => { if(poner) clases.add(c); else clases.delete(c); } } } } };
  const pedidos = [], banderasAlPedir = [], temporizadores = [], recargas = [], selectores = [], selectoresUno = [], toasts = [], lecturasCache = { n: 0 };
  const lecturasCola = { n: 0 }, subidas = [], borrados = [], indicador = [], enVuelo = {}, modal = { abierto: false };
  const oyentes = { document: {}, window: {}, sw: {} };
  const apuntar = donde => (tipo, fn) => { (oyentes[donde][tipo] = oyentes[donde][tipo] || []).push(fn); };
  const temporizador = tipo => (fn, ms) => { const t = { tipo, fn, ms, activo: true, hecho: false, vence: reloj.t + ms }; temporizadores.push(t); return t; };
  const parar = t => { if(t) t.activo = false; };
  const documento = {
    visibilityState: visible ? 'visible' : 'hidden',
    getElementById: id => (id === 'versionApp' && !conEtiqueta) || (id === 'avisoVersionBarra' && !conBarra) || ((id === 'avisoVersion' || id === 'avisoVersionDetalle') && !conAviso) ? null : (el[id] || null),
    addEventListener: apuntar('document'),
    querySelectorAll: selector => { selectores.push(selector); return nodos; },
    querySelector: selector => { selectoresUno.push(selector); return selector === '.modal-overlay.show' && modal.abierto ? { id: 'zzzModal' } : null; }
  };
  const subir = item => { subidas.push(item.idLocal); return new Promise((res, rej) => { enVuelo[item.idLocal] = { res, rej }; }); };
  const avisosConsola = [];
  const ctx = {
    console: { ...console, warn: (...a) => { avisosConsola.push(a.map(x => String((x && x.message) || x)).join(' ')); } },
    Promise, Math, Number, RegExp, String, Set, Array,
    Date: { now: () => reloj.t },
    document: documento,
    window: { addEventListener: apuntar('window'), _offlineYaEnServidor: new Set() },
    navigator: sinServiceWorker ? { onLine: enLinea } : { onLine: enLinea, serviceWorker: { addEventListener: apuntar('sw') } },
    location: { origin: 'https://zzz.test', pathname: '/HidivoGdP/', search: busqueda, reload: () => { recargas.push(reloj.t); } },
    setInterval: temporizador('intervalo'), setTimeout: temporizador('espera'), clearInterval: parar, clearTimeout: parar,
    fetch: async (url, opciones) => {
      pedidos.push({ url: String(url), opciones });
      banderasAlPedir.push(vm.runInContext('_paginaPorRecargar', ctx));
      return respuesta ? respuesta(url, opciones) : { ok: true, status: 200, text: async () => (publicada === undefined ? SW : textoSW(publicada)) };
    },
    toast: (msg, tipo) => { toasts.push({ msg: String(msg), tipo: tipo || 'info' }); },
    // Lo que usa la sincronización sin señal (sincronizarRegistrosOffline): la cola y sus subidas
    idbTodos: async () => { lecturasCola.n++; return cola.map(i => ({ ...i })); },
    idbBorrar: async id => { const k = cola.findIndex(i => i.idLocal === id); if(k >= 0) cola.splice(k, 1); borrados.push(id); },
    subirObservacionOffline: subir, subirSolicitudOffline: subir,
    actualizarIndicadorOffline: texto => { indicador.push(texto || ''); },
    esErrorDeRed: e => /fetch|network/i.test(String((e && e.message) || e)),
    toastConAdjuntos: msg => { toasts.push({ msg: String(msg), tipo: 'sincronizado' }); },
    invalidarCacheProyectos(){}, cargarRubrosConReferenciaLibro: async () => {}, refrescarFiscalizacion(){}, cargarSolicitudes(){}, cargarNotificacionesGlobales(){}, cargarLibroObra(){},
    currentPage: 'dashboard'
  };
  if(caches !== undefined) ctx.caches = { keys: async () => { lecturasCache.n++; return typeof caches === 'function' ? caches() : caches; } };
  vm.createContext(ctx);
  vm.runInContext(FUENTES, ctx, { filename: 'version-app.js' });
  const leerVar = nombre => vm.runInContext(nombre, ctx);
  return { ctx, el, clases, reloj, pedidos, banderasAlPedir, temporizadores, recargas, selectores, selectoresUno, toasts, lecturasCache, oyentes, documento,
           cola, lecturasCola, subidas, borrados, indicador, enVuelo, modal, avisosConsola,
           estado: () => leerVar('_version'), sincronizando: () => leerVar('_sincronizandoOffline'), bandera: () => leerVar('_paginaPorRecargar') };
}

// Hace pasar `ms` de reloj disparando, en su orden, las esperas (setTimeout) que vencen por el camino.
async function pasar(t, ms){
  const fin = t.reloj.t + ms;
  for(;;){
    const proxima = t.temporizadores.filter(x => x.tipo === 'espera' && x.activo && !x.hecho && x.vence <= fin).sort((a, b) => a.vence - b.vence)[0];
    if(!proxima) break;
    t.reloj.t = Math.max(t.reloj.t, proxima.vence);
    proxima.hecho = true;
    proxima.fn();
    await pausa();
  }
  t.reloj.t = fin;
  await pausa();
}

const constante = nombre => vm.runInContext(nombre, montar().ctx);
const V = constante('VERSION_APP'), CADA = constante('VERSION_CADA_MS'), SEPARACION = constante('VERSION_SEPARACION_MS'), ESPERA_RECARGA = constante('VERSION_ESPERA_RECARGA_MS'), ESPERA_SYNC = constante('VERSION_ESPERA_SYNC_MS');
const NO_STORE = [['/HidivoGdP/service-worker.js', { cache: 'no-store' }]];
const versiones = nueva => 'Tienes abierta la v' + V + ' y ya está publicada la v' + nueva + '.';
// Lo que se ve del aviso: [píldora de la barra superior, tarjeta de la pantalla de entrada]
const aLaVista = t => [t.el.avisoVersionBarra.style.display, t.el.avisoVersion.style.display];
const VISTO = ['inline-flex', 'flex'], OCULTO = ['none', 'none'];
// Un botón como el de la tarjeta (el texto es el del botón) y otro como la píldora (el texto es su etiqueta)
const botonTarjeta = () => ({ disabled: false, textContent: 'Recargar' });
const botonPildora = () => { const etiqueta = { textContent: 'Recargar' }; return { disabled: false, textContent: 'ZZZ no se toca', etiqueta, querySelector: s => s === '[data-etiqueta]' ? etiqueta : null }; };

(async () => {
  console.log('version-app.test.js');

  await prueba('VERSION_APP es el número de CACHE_NAME de service-worker.js, y la página lo sabe leer del service-worker.js real', () => {
    assert(/^hidivo-v\d+$/.test(NOMBRE_CACHE || ''), 'nombre de la caché del service worker: ' + NOMBRE_CACHE);
    assert(Number.isInteger(V) && V > 0, 'VERSION_APP es un entero: ' + V);
    igual(V, Number(NOMBRE_CACHE.replace('hidivo-v', '')), 'VERSION_APP de index.html frente a CACHE_NAME de service-worker.js (se suben juntos)');
    const t = montar();
    igual(t.ctx.versionDeServiceWorker(SW), V, 'leída del service-worker.js real');
    igual(t.ctx.versionDeServiceWorker(SW.replace(/\r?\n/g, '\r\n')), V, 'también con finales CRLF');
    for(const [texto, esperado] of [
      ["const CACHE_NAME = 'hidivo-v70';\nconst ASSETS = [];", 70],
      ["// const CACHE_NAME = 'hidivo-v99';\nconst CACHE_NAME = 'hidivo-v71';", 71],
      ["const CACHE_NAME = 'hidivo-v72';\nconst CACHE_NAME = 'hidivo-v99';", 72],
      ['const CACHE_NAME = "hidivo-v73";', null],
      ["  const CACHE_NAME = 'hidivo-v74';", null],
      ["const CACHE_NAME = 'hidivo-v';", null], ["const CACHE_NAME = 'hidivo-vZZ';", null], ["const CACHE_NAME = 'hidivo-v1234567';", null], ["const CACHE_NAME = 'otra-v70';", null],
      ["const CACHE_NAME = 'hidivo-v<img src=x onerror=alert(1)>';", null],
      ['<!DOCTYPE html><title>404</title>', null], ['', null], [null, null], [undefined, null], [42, null]
    ]) igual(t.ctx.versionDeServiceWorker(texto), esperado, 'versionDeServiceWorker(' + JSON.stringify(texto) + ')');
    igual([CADA, SEPARACION], [15 * 60 * 1000, 60 * 1000], 'se pregunta cada 15 minutos y nunca más seguido que cada minuto');
  });

  await prueba('el menú de la cuenta enseña la versión de ESTA página, no la de la caché del service worker; si hay una más nueva, lo dice', async () => {
    const t = montar({ caches: ['hidivo-v' + (V + 1)], publicada: V });
    t.ctx.mostrarVersionApp();
    igual(t.el.versionApp.textContent, 'Versión v' + V, 'antes de comprobar nada: la de la página, aunque la caché vaya por delante');
    igual(t.lecturasCache.n, 0, 'para enseñarla no hace falta leer la caché');
    await t.ctx.comprobarVersionNueva(true);
    igual(t.el.versionApp.textContent, 'Versión v' + V + ' · ya está publicada la v' + (V + 1) + ': recarga', 'después de comprobar');
    // Sin la etiqueta en el menú no se lanza, y el aviso sale igual
    const sin = montar({ conEtiqueta: false, publicada: V + 1 });
    sin.ctx.mostrarVersionApp();
    await sin.ctx.comprobarVersionNueva(true);
    igual(aLaVista(sin), VISTO, 'sin etiqueta en el menú');
  });

  await prueba('el servidor publica una versión más nueva → aparece el aviso (píldora y tarjeta) con las dos versiones; con la misma o una anterior, no', async () => {
    for(const nueva of [V + 1, V + 7]){
      const t = montar({ publicada: nueva });
      igual(await t.ctx.comprobarVersionNueva(true), nueva, 'v' + nueva + ': lo que devuelve');
      igual(aLaVista(t), VISTO, 'v' + nueva + ': píldora y tarjeta a la vista (cada una solo se ve dentro de su pantalla)');
      igual(t.el.avisoVersionBarra.title, versiones(nueva) + ' Pulsa para recargar.', 'v' + nueva + ': lo que dice la píldora al pasar por encima');
      igual(t.el.avisoVersionDetalle.textContent, versiones(nueva) + ' Recarga antes de entrar.', 'v' + nueva + ': texto de la tarjeta');
      igual([...t.clases], ['con-aviso-version'], 'v' + nueva + ': la barra superior queda marcada (en móvil el título cede el sitio)');
      igual(t.pedidos.map(p => [p.url, p.opciones]), NO_STORE, 'v' + nueva + ': una petición al service-worker.js del servidor, sin la caché del navegador');
      igual(t.recargas, [], 'v' + nueva + ': no se recarga sola');
    }
    for(const otra of [V, V - 1, 1]){
      const t = montar({ publicada: otra });
      t.clases.add('con-aviso-version');
      igual(await t.ctx.comprobarVersionNueva(true), null, 'v' + otra + ': lo que devuelve');
      igual([aLaVista(t), t.el.avisoVersionBarra.title, t.el.avisoVersionDetalle.textContent, [...t.clases], t.el.versionApp.textContent], [OCULTO, '', '', [], 'Versión v' + V], 'v' + otra + ': sin aviso, y la barra queda sin marcar');
    }
    // El service-worker.js del repo, tal cual, es la versión de la página: sin aviso
    const real = montar();
    igual([await real.ctx.comprobarVersionNueva(true), aLaVista(real)], [null, OCULTO], 'con el service-worker.js real');
    // Si la página no tiene una de las dos piezas, la otra funciona igual y no se lanza
    const sinTarjeta = montar({ publicada: V + 1, conAviso: false }), sinBarra = montar({ publicada: V + 1, conBarra: false });
    igual([await sinTarjeta.ctx.comprobarVersionNueva(true), sinTarjeta.el.avisoVersionBarra.style.display], [V + 1, 'inline-flex'], 'sin la tarjeta');
    igual([await sinBarra.ctx.comprobarVersionNueva(true), sinBarra.el.avisoVersion.style.display], [V + 1, 'flex'], 'sin la píldora');
  });

  await prueba('sin red, con error del servidor o con una respuesta que no se entiende: ni aviso ni excepción; sin conexión ni se intenta', async () => {
    const casos = [
      ['404 (aunque el cuerpo traiga una versión)', () => ({ ok: false, status: 404, text: async () => textoSW(V + 1) })],
      ['500', () => ({ ok: false, status: 500, text: async () => 'ZZZ' })],
      ['una página HTML', () => ({ ok: true, text: async () => '<!DOCTYPE html><title>ZZZ</title>' })],
      ['texto vacío', () => ({ ok: true, text: async () => '' })],
      ['etiquetas donde va el número', () => ({ ok: true, text: async () => "const CACHE_NAME = 'hidivo-v<img src=x onerror=alert(1)>';" })],
      ['la red falla', () => { throw new Error('ZZZ sin red'); }],
      ['el cuerpo no llega', () => ({ ok: true, text: async () => { throw new Error('ZZZ cortado'); } })],
      ['respuesta rara', () => null]
    ];
    for(const [que, respuesta] of casos){
      const t = montar({ respuesta });
      igual(await t.ctx.comprobarVersionNueva(true), null, que + ': lo que devuelve');
      igual([aLaVista(t), t.el.avisoVersionDetalle.textContent, t.pedidos.length], [OCULTO, '', 1], que + ': se preguntó y no hay aviso');
    }
    const sinConexion = montar({ publicada: V + 1, enLinea: false });
    igual([await sinConexion.ctx.comprobarVersionNueva(true), sinConexion.pedidos.length, aLaVista(sinConexion)], [null, 0, OCULTO], 'sin conexión no se pide nada');
  });

  await prueba('la caché del service worker por delante de la página también lo delata, con el servidor atrasado o sin red', async () => {
    for(const [que, opciones, esperada] of [
      ['el servidor todavía responde la versión de la página', { publicada: V, caches: ['hidivo-v' + V, 'hidivo-v' + (V + 1)] }, V + 1],
      ['sin conexión', { enLinea: false, caches: ['hidivo-v' + (V + 2)] }, V + 2],
      ['la red falla', { respuesta: () => { throw new Error('ZZZ'); }, caches: ['otra-cache', 'hidivo-v' + (V + 1), 'workbox-zzz'] }, V + 1],
      ['el servidor va por delante de la caché', { publicada: V + 3, caches: ['hidivo-v' + (V + 1)] }, V + 3],
      ['la caché va por delante del servidor', { publicada: V + 1, caches: ['hidivo-v' + (V + 3)] }, V + 3]
    ]){
      const t = montar(opciones);
      igual(await t.ctx.comprobarVersionNueva(true), esperada, que + ': lo que devuelve');
      igual([aLaVista(t), t.el.avisoVersionBarra.title], [VISTO, versiones(esperada) + ' Pulsa para recargar.'], que + ': aviso con la v' + esperada);
    }
    for(const [que, caches] of [['caché de la misma versión', ['hidivo-v' + V]], ['caché anterior', ['hidivo-v' + (V - 1)]], ['sin cachés', []],
                               ['cachés de otros', ['otra-cache', 'hidivo-vZZ', 'hidivo-v', 'xhidivo-v' + (V + 1), 'hidivo-v' + (V + 1) + 'x']],
                               ['sin API de caché', undefined], ['lectura que falla', () => { throw new Error('ZZZ sin permiso'); }], ['respuesta rara', () => null]]){
      const t = montar({ publicada: V, caches });
      igual([await t.ctx.comprobarVersionNueva(true), aLaVista(t)], [null, OCULTO], que);
    }
  });

  await prueba('lo visto no se olvida: una comprobación posterior con una versión menor, igual o fallida no quita el aviso; una mayor lo actualiza', async () => {
    const servidor = { v: V + 2, falla: false };
    const t = montar({ respuesta: () => { if(servidor.falla) throw new Error('ZZZ'); return { ok: true, text: async () => textoSW(servidor.v) }; } });
    igual(await t.ctx.comprobarVersionNueva(true), V + 2, 'primera');
    for(const [que, cambiar] of [['el servidor responde una menor', () => { servidor.v = V + 1; }], ['responde la de la página', () => { servidor.v = V; }], ['la red falla', () => { servidor.falla = true; }]]){
      cambiar();
      igual(await t.ctx.comprobarVersionNueva(true), V + 2, que + ': sigue la mayor vista');
      igual([aLaVista(t), t.el.avisoVersionBarra.title], [VISTO, versiones(V + 2) + ' Pulsa para recargar.'], que + ': el aviso sigue igual');
    }
    servidor.falla = false; servidor.v = V + 5;
    igual(await t.ctx.comprobarVersionNueva(true), V + 5, 'una mayor');
    assert(t.el.avisoVersionDetalle.textContent.includes('publicada la v' + (V + 5) + '.') && t.el.avisoVersionBarra.title.includes('v' + (V + 5) + '.') && t.el.versionApp.textContent.includes('v' + (V + 5)), 'la tarjeta, la píldora y el menú se actualizan');
  });

  await prueba('no se pregunta más de una vez por minuto salvo que se fuerce; dos comprobaciones a la vez comparten la misma petición', async () => {
    const t = montar({ publicada: V });
    await t.ctx.comprobarVersionNueva();
    igual(t.pedidos.length, 1, 'primera');
    t.reloj.t += SEPARACION - 1; await t.ctx.comprobarVersionNueva();
    igual(t.pedidos.length, 1, 'antes del minuto no se repite');
    t.reloj.t += 1; await t.ctx.comprobarVersionNueva();
    igual(t.pedidos.length, 2, 'cumplido el minuto, sí');
    await t.ctx.comprobarVersionNueva(true);
    igual(t.pedidos.length, 3, 'forzada, aunque no haya pasado el minuto');
    // Dentro del minuto devuelve lo que ya se sabe, sin preguntar
    const con = montar({ publicada: V + 1 });
    await con.ctx.comprobarVersionNueva(true);
    igual([await con.ctx.comprobarVersionNueva(), con.pedidos.length], [V + 1, 1], 'dentro del minuto');
    // Dos (o tres) a la vez: una sola petición, y todas reciben el resultado
    let soltar = null;
    const lenta = montar({ respuesta: () => new Promise(r => { soltar = () => r({ ok: true, text: async () => textoSW(V + 1) }); }) });
    const a = lenta.ctx.comprobarVersionNueva(true), b = lenta.ctx.comprobarVersionNueva(true), c = lenta.ctx.comprobarVersionNueva();
    await pausa();
    igual(lenta.pedidos.length, 1, 'una sola petición en marcha');
    assert(lenta.estado().enCurso !== null, 'la comprobación en marcha queda apuntada');
    soltar();
    igual([await a, await b, await c], [V + 1, V + 1, V + 1], 'las tres reciben el resultado');
    igual(lenta.estado().enCurso, null, 'y al terminar no queda ninguna en marcha');
  });

  await prueba('volver a la pestaña menos de un minuto después de otra comprobación no pierde el aviso: la comprobación queda aplazada (una sola) y, al cumplirse el minuto, pregunta y el aviso sale solo', async () => {
    const aplazadas = t => t.temporizadores.filter(x => x.tipo === 'espera' && x.activo && !x.hecho);
    // Lo que pasó en la prueba con sesión del 10-dic: la página acaba de comprobar (al cargar), se
    // publica una versión nueva y se vuelve a la pestaña 20 segundos después de aquella comprobación.
    const servidor = { v: V };
    const t = montar({ respuesta: () => ({ ok: true, text: async () => textoSW(servidor.v) }) });
    t.ctx.iniciarAvisoDeVersion();
    await pausa();
    igual([t.pedidos.length, aplazadas(t).length], [1, 0], 'comprobación al cargar');
    servidor.v = V + 1; t.reloj.t += 20000;
    t.oyentes.document.visibilitychange[0]();
    await pausa();
    igual([t.pedidos.length, aLaVista(t)], [1, OCULTO], 'dentro del minuto no se pregunta todavía');
    igual(aplazadas(t).map(x => x.ms), [SEPARACION - 20000], 'pero la comprobación queda aplazada para cuando se cumpla el minuto');
    // Más disparos dentro del minuto (vuelve la red, toca el intervalo, otra vuelta a la pestaña) no acumulan aplazadas
    t.reloj.t += 5000;
    t.oyentes.window.online[0](); t.temporizadores.find(x => x.tipo === 'intervalo').fn(); t.oyentes.document.visibilitychange[0]();
    await pausa();
    igual([t.pedidos.length, aplazadas(t).length], [1, 1], 'una sola aplazada');
    // Se cumple el minuto sin tocar nada: pregunta, y el aviso sale
    await pasar(t, SEPARACION - 25000 - 1);
    igual([t.pedidos.length, aLaVista(t)], [1, OCULTO], 'un instante antes de cumplirse el minuto, todavía no');
    await pasar(t, 1);
    igual([t.pedidos.length, aLaVista(t), aplazadas(t).length, t.estado().timerAplazada], [2, VISTO, 0, null], 'cumplido el minuto pregunta y el aviso sale solo, sin volver a la pestaña ni abrir el menú');
    igual(t.pedidos.map(p => [p.url, p.opciones]).slice(1), NO_STORE, 'con la misma petición de siempre');
    // Una comprobación forzada (abrir el menú de la cuenta) pregunta ya y cancela la aplazada: no se pregunta dos veces
    const u = montar({ publicada: V });
    await u.ctx.comprobarVersionNueva(true);
    u.reloj.t += 10000;
    await u.ctx.comprobarVersionNueva();
    igual([u.pedidos.length, aplazadas(u).length], [1, 1], 'aplazada pendiente');
    await u.ctx.comprobarVersionNueva(true);
    igual([u.pedidos.length, aplazadas(u).length, u.estado().timerAplazada], [2, 0, null], 'la forzada pregunta ya y cancela la aplazada');
    await pasar(u, 2 * SEPARACION);
    igual(u.pedidos.length, 2, 'la aplazada cancelada no vuelve a preguntar');
    // Si al cumplirse el minuto la pestaña está oculta, la aplazada no pregunta; se pregunta al volver a verla
    const p = montar({ publicada: V });
    p.ctx.iniciarAvisoDeVersion();
    await pausa();
    p.reloj.t += 10000;
    p.oyentes.document.visibilitychange[0]();
    await pausa();
    p.documento.visibilityState = 'hidden';
    await pasar(p, SEPARACION);
    igual([p.pedidos.length, p.estado().timerAplazada], [1, null], 'con la pestaña oculta la aplazada no pregunta, y no queda pendiente');
    p.documento.visibilityState = 'visible';
    p.oyentes.document.visibilitychange[0]();
    await pausa();
    igual(p.pedidos.length, 2, 'al volver a verse la pestaña, pregunta');
    // Pasado el minuto no se aplaza nada: se pregunta en el acto
    const q = montar({ publicada: V });
    await q.ctx.comprobarVersionNueva(true);
    q.reloj.t += SEPARACION;
    await q.ctx.comprobarVersionNueva();
    igual([q.pedidos.length, aplazadas(q).length], [2, 0], 'pasado el minuto, en el acto y sin aplazar');
  });

  await prueba('«✕» esconde la tarjeta de la pantalla de entrada un rato y vuelve sola; la píldora de la barra superior y el menú lo siguen diciendo', async () => {
    const t = montar({ publicada: V + 1 });
    const esperas = () => t.temporizadores.filter(x => x.tipo === 'espera' && x.activo);
    await t.ctx.comprobarVersionNueva(true);
    igual(aLaVista(t), VISTO, 'a la vista');
    t.ctx.posponerAvisoVersion();
    igual(aLaVista(t), ['inline-flex', 'none'], 'la tarjeta se esconde; la píldora no tapa nada y se queda');
    igual(esperas().map(x => x.ms), [CADA + 1000], 'con una espera para volver a enseñarla');
    t.ctx.mostrarVersionApp();
    assert(t.el.versionApp.textContent.includes('ya está publicada la v' + (V + 1)), 'el menú lo sigue diciendo: ' + t.el.versionApp.textContent);
    // Una comprobación durante la espera no la saca antes de tiempo
    t.reloj.t += CADA - 1;
    await t.ctx.comprobarVersionNueva(true);
    igual(aLaVista(t), ['inline-flex', 'none'], 'una comprobación durante la espera no la saca');
    // Otro «✕» no acumula esperas: queda una sola
    t.ctx.posponerAvisoVersion();
    igual([esperas().length, t.temporizadores.filter(x => x.tipo === 'espera').length], [1, 2], 'la espera anterior se cancela');
    // Pasado el rato, la espera la vuelve a enseñar
    t.reloj.t += CADA + 1000;
    esperas()[0].fn();
    igual([aLaVista(t), t.estado().timerPospuesto], [VISTO, null], 'vuelve sola');
    // Y si la espera no llegara a dispararse, la saca la siguiente comprobación
    const u = montar({ publicada: V + 1 });
    await u.ctx.comprobarVersionNueva(true);
    u.ctx.posponerAvisoVersion();
    u.reloj.t += CADA;
    await u.ctx.comprobarVersionNueva();
    igual(aLaVista(u), VISTO, 'la saca la siguiente comprobación');
  });

  await prueba('«Recargar» sin nada subiéndose: pide de nuevo a la red la página y sus archivos propios y recarga; si la red falla o no responde, recarga igual; un segundo clic no hace nada', async () => {
    const nodos = [{ src: 'https://zzz.test/HidivoGdP/constantes.js' }, { src: 'https://cdn.zzz.test/libreria.js' }, { href: 'https://zzz.test/HidivoGdP/styles.css' },
                   { src: 'https://zzz.test/HidivoGdP/constantes.js' }, { src: '' }, { href: 'https://zzz.test.otro.zzz/HidivoGdP/x.css' }, {}];
    const t = montar({ nodos, busqueda: '?proyecto=zzz' });
    const boton = botonTarjeta();
    await t.ctx.recargarParaActualizar(boton);
    igual(t.pedidos.map(p => p.url), ['/HidivoGdP/?proyecto=zzz', 'https://zzz.test/HidivoGdP/constantes.js', 'https://zzz.test/HidivoGdP/styles.css'], 'se piden la página y sus archivos, sin repetir y sin los de otros sitios');
    assert(t.pedidos.every(p => JSON.stringify(p.opciones) === '{"cache":"reload"}'), 'saltándose la caché del navegador: ' + JSON.stringify(t.pedidos[0].opciones));
    igual(t.selectores, ['script[src], link[rel="stylesheet"][href]'], 'qué archivos busca en la página');
    igual([t.recargas.length, boton.disabled, boton.textContent], [1, true, 'Recargando…'], 'recarga una vez y el botón queda en espera');
    igual(t.toasts, [], 'sin mensajes');
    await t.ctx.recargarParaActualizar(boton);
    igual([t.recargas.length, t.pedidos.length], [1, 3], 'un segundo clic no hace nada');
    // En la píldora de la barra superior el texto que cambia es el de su etiqueta
    const p = montar({ nodos }), pildora = botonPildora();
    await p.ctx.recargarParaActualizar(pildora);
    igual([p.recargas.length, pildora.disabled, pildora.etiqueta.textContent, pildora.textContent], [1, true, 'Recargando…', 'ZZZ no se toca'], 'en la píldora');
    // La red falla en todo, o la página no deja listar sus archivos: recarga igual
    const sinRed = montar({ nodos, respuesta: () => { throw new Error('ZZZ sin red'); } });
    await sinRed.ctx.recargarParaActualizar();
    igual(sinRed.recargas.length, 1, 'sin red');
    const rota = montar({ nodos: null });
    await rota.ctx.recargarParaActualizar({});
    igual(rota.recargas.length, 1, 'si falla la búsqueda de archivos');
    // Un archivo que falla no adelanta la recarga: se espera a los demás
    const pendientes = [];
    const parcial = montar({ nodos, respuesta: url => String(url).endsWith('/constantes.js') ? Promise.reject(new Error('ZZZ no se pudo bajar')) : new Promise(r => pendientes.push(r)) });
    const enMarcha = parcial.ctx.recargarParaActualizar();
    await pausa();
    igual([parcial.pedidos.length, pendientes.length, parcial.recargas.length], [3, 2, 0], 'con un archivo fallado y dos en camino, todavía no recarga');
    pendientes.forEach(r => r({ ok: true }));
    await enMarcha;
    igual(parcial.recargas.length, 1, 'cuando llegan los demás, recarga');
    // La red no responde: espera un tope y recarga
    const colgada = montar({ nodos, respuesta: () => new Promise(() => {}) });
    const q = colgada.ctx.recargarParaActualizar();
    await pausa();
    igual(colgada.recargas.length, 0, 'mientras espera a la red no recarga');
    const topes = colgada.temporizadores.filter(x => x.tipo === 'espera');
    igual([topes.map(x => x.ms), ESPERA_RECARGA], [[8000], 8000], 'con un tope de 8 segundos');
    topes[0].fn();
    await q;
    igual(colgada.recargas.length, 1, 'cumplido el tope, recarga');
  });

  await prueba('«Recargar» con cosas en la cola pero nada subiéndose (sin red, o la pasada no arrancó): recarga enseguida, y desde ese momento la sincronización no empieza', async () => {
    for(const [que, opciones] of [['con red y la pasada sin arrancar', {}], ['sin red', { enLinea: false }], ['con un formulario abierto (no hay espera, así que no se mira)', { conModal: true }]]){
      const t = montar({ cola: [obs('a'), obs('b')], ...opciones });
      t.modal.abierto = !!opciones.conModal;
      // Un botón que apunta cada texto que se le pone
      const textos = [], boton = { disabled: false, get textContent(){ return textos.length ? textos[textos.length - 1] : 'Recargar'; }, set textContent(v){ textos.push(v); } };
      igual(t.sincronizando(), false, que + ': no se está subiendo nada');
      await aTiempo(t.ctx.recargarParaActualizar(boton), que + ': la recarga');
      igual([t.recargas.length, textos, boton.disabled, t.toasts], [1, ['Recargando…'], true, []], que + ': recarga sin esperar (el botón nunca dice «Sincronizando…»)');
      igual([t.temporizadores.filter(x => x.ms === 250).length, t.selectoresUno], [0, []], que + ': ni espera ni mira si hay formularios abiertos');
      igual([t.lecturasCola.n, t.cola.length], [0, 2], que + ': ni mira la cola, que sigue entera para después de recargar');
      assert(t.banderasAlPedir.length >= 1 && t.banderasAlPedir.every(b => b === true), que + ': el paso a la sincronización se cierra ANTES de pedir nada a la red: ' + JSON.stringify(t.banderasAlPedir));
      // Si justo ahora salta la sincronización (vuelve la red, o toca el intervalo), no arranca
      await aTiempo(t.ctx.sincronizarRegistrosOffline(), que + ': la sincronización que salta durante la recarga');
      igual([t.lecturasCola.n, t.subidas, t.sincronizando()], [0, [], false], que + ': una sincronización que salte durante la recarga no empieza');
    }
  });

  await prueba('«Recargar» con un ítem de la cola subiéndose: dice «Sincronizando…», no admite otro clic, espera a que ese ítem termine sin dejar empezar el siguiente, y entonces recarga', async () => {
    for(const hacerBoton of [botonPildora, botonTarjeta]){
      const t = montar({ cola: [obs('a'), obs('b')] });
      const pasada = t.ctx.sincronizarRegistrosOffline();
      await pausa();
      igual([t.subidas, t.sincronizando()], [['a'], true], 'la pasada está subiendo el primer ítem');
      const boton = hacerBoton(), texto = () => (boton.etiqueta || boton).textContent;
      const recarga = t.ctx.recargarParaActualizar(boton);
      await pausa();
      igual([texto(), boton.disabled, t.recargas.length, t.pedidos.length, t.bandera()], ['Sincronizando…', true, 0, 0, true], 'espera: ni pide archivos ni recarga, y cierra el paso al ítem siguiente');
      // Otro clic, y medio minuto de espera: sigue igual
      t.ctx.recargarParaActualizar(boton);
      await pasar(t, 30000);
      igual([texto(), t.recargas.length, t.subidas, t.toasts], ['Sincronizando…', 0, ['a'], []], 'un segundo clic no hace nada, y sigue esperando');
      // El primer ítem termina de subir
      t.enVuelo.a.res();
      await pasar(t, 500);
      igual(t.subidas, ['a'], 'el segundo ítem no llega a empezar');
      await aTiempo(recarga, 'la recarga'); await aTiempo(pasada, 'la pasada');
      igual(t.subidas, ['a'], 'el segundo ítem no llegó a empezar');
      igual([t.borrados, t.cola.map(i => i.idLocal)], [['a'], ['b']], 'el primero salió de la cola al terminar; el segundo sigue en ella para después de recargar');
      igual([t.recargas.length, texto(), boton.disabled, t.sincronizando()], [1, 'Recargando…', true, false], 'y entonces recarga');
      igual([t.toasts.filter(x => x.tipo === 'error'), t.selectoresUno], [[], ['.modal-overlay.show']], 'sin errores, y antes de recargar miró que no hubiera un formulario abierto');
      assert(t.pedidos.length >= 1 && t.banderasAlPedir.every(b => b === true), 'el paso sigue cerrado mientras pide los archivos');
    }
    // Si la pasada estaba todavía leyendo la cola, no llega a empezar ningún ítem
    const t = montar({ cola: [obs('a')] });
    const pasada = t.ctx.sincronizarRegistrosOffline();
    const recarga = t.ctx.recargarParaActualizar(botonTarjeta());
    await pasar(t, 500);
    await aTiempo(recarga, 'la recarga con la pasada recién arrancada'); await aTiempo(pasada, 'la pasada recién arrancada');
    igual([t.subidas, t.cola.length, t.recargas.length], [[], 1, 1], 'pasada recién arrancada: no sube nada y recarga');
  });

  await prueba('«Recargar» no espera para siempre: si lo que se sube no termina en 2 minutos NO recarga, el botón vuelve a «Recargar», lo dice y la sincronización sigue; después se puede volver a pulsar', async () => {
    igual(ESPERA_SYNC, 2 * 60 * 1000, 'el tope de espera es de dos minutos');
    const t = montar({ cola: [obs('a'), obs('b')] });
    const pasada = t.ctx.sincronizarRegistrosOffline();
    await pausa();
    const boton = botonPildora();
    const recarga = t.ctx.recargarParaActualizar(boton);
    await pasar(t, ESPERA_SYNC - 1000);
    igual([boton.etiqueta.textContent, boton.disabled, t.recargas.length, t.toasts.length], ['Sincronizando…', true, 0, 0], 'a un segundo del tope sigue esperando');
    await pasar(t, 2000);
    await aTiempo(recarga, 'la recarga, vencido el tope');
    igual([t.recargas.length, t.pedidos.length, boton.etiqueta.textContent, boton.disabled, t.estado().recargando, t.bandera()], [0, 0, 'Recargar', false, false, false], 'vencido el tope: no recarga, el botón vuelve a estar como antes y la sincronización queda libre');
    igual(t.toasts, [{ msg: 'No recargué: la sincronización todavía no termina. Pulsa «Recargar» cuando acabe.', tipo: 'error' }], 'y lo dice');
    igual([t.lecturasCola.n, t.subidas], [1, ['a']], 'no arranca una segunda pasada encima de la que sigue en marcha');
    // La pasada sigue su curso: al terminar el primero sube el segundo, y vacía la cola
    t.enVuelo.a.res();
    await pausa();
    igual(t.subidas, ['a', 'b'], 'la sincronización sigue con el ítem siguiente');
    t.enVuelo.b.res();
    await aTiempo(pasada, 'la pasada');
    igual([t.cola.length, t.sincronizando()], [0, false], 'y termina la cola');
    // Y ahora sí: un clic recarga
    await aTiempo(t.ctx.recargarParaActualizar(boton), 'la recarga posterior');
    igual([t.recargas.length, boton.etiqueta.textContent], [1, 'Recargando…'], 'un clic posterior recarga');
  });

  await prueba('si mientras «Recargar» esperaba se abrió un formulario, NO recarga: lo dice, el botón vuelve y la sincronización reanuda lo que quedó en la cola', async () => {
    const t = montar({ cola: [obs('a'), obs('b')] });
    t.ctx.sincronizarRegistrosOffline();
    await pausa();
    const boton = botonTarjeta();
    const recarga = t.ctx.recargarParaActualizar(boton);
    await pausa();
    t.modal.abierto = true;   // quien pulsó sigue trabajando y abre un formulario
    t.enVuelo.a.res();
    await pasar(t, 500);
    await aTiempo(recarga, 'la recarga con un formulario abierto');
    await pausa();
    igual([t.recargas.length, t.pedidos.length, boton.textContent, boton.disabled, t.estado().recargando, t.bandera()], [0, 0, 'Recargar', false, false, false], 'no recarga y todo vuelve a su sitio');
    igual(t.toasts.filter(x => x.tipo === 'error'), [{ msg: 'No recargué: abriste un formulario mientras esperaba. Pulsa «Recargar» cuando termines.', tipo: 'error' }], 'lo dice');
    igual([t.subidas, t.lecturasCola.n], [['a', 'b'], 2], 'la sincronización reanuda con lo que quedó en la cola');
    // Sin formulario abierto, el mismo recorrido recarga (es el formulario lo que lo frena)
    const u = montar({ cola: [obs('a'), obs('b')] });
    u.ctx.sincronizarRegistrosOffline();
    await pausa();
    const otra = u.ctx.recargarParaActualizar(botonTarjeta());
    await pausa();
    u.enVuelo.a.res();
    await pasar(u, 500);
    await aTiempo(otra, 'la recarga sin formulario abierto');
    igual(u.recargas.length, 1, 'sin formulario abierto, recarga');
  });

  await prueba('la sincronización sin señal de verdad: sin recarga pendiente sube toda la cola en orden; con la página por recargar no empieza una pasada; sin red, tampoco', async () => {
    const t = montar({ cola: [obs('a'), obs('b')] });
    const pasada = t.ctx.sincronizarRegistrosOffline();
    await pausa();
    igual([t.subidas, t.sincronizando(), t.indicador], [['a'], true, ['Sincronizando...']], 'sube el primero y lo indica');
    // Una segunda llamada mientras tanto no arranca otra pasada
    await aTiempo(t.ctx.sincronizarRegistrosOffline(), 'la segunda llamada');
    igual([t.lecturasCola.n, t.subidas], [1, ['a']], 'no hay dos pasadas a la vez');
    t.enVuelo.a.res(); await pausa();
    igual([t.subidas, t.borrados], [['a', 'b'], ['a']], 'al terminar el primero lo quita de la cola y sube el segundo');
    t.enVuelo.b.res(); await aTiempo(pasada, 'la pasada');
    igual([t.cola.length, t.borrados, t.sincronizando()], [0, ['a', 'b'], false], 'cola vacía y pasada terminada');
    assert(t.toasts.some(x => x.msg === '✓ 2 registro(s) de campo sincronizado(s)'), 'avisa de lo sincronizado: ' + JSON.stringify(t.toasts));
    // Un ítem que falla se queda en la cola, y la pasada sigue con el siguiente
    const f = montar({ cola: [obs('a'), obs('b')] });
    const conFallo = f.ctx.sincronizarRegistrosOffline();
    await pausa();
    f.enVuelo.a.rej(new Error('ZZZ la base lo rechazó')); await pausa();
    f.enVuelo.b.res(); await aTiempo(conFallo, 'la pasada con un fallo');
    igual([f.subidas, f.cola.map(i => i.idLocal), f.sincronizando()], [['a', 'b'], ['a'], false], 'el que falló sigue en la cola');
    igual(f.avisosConsola, ['Sincronización offline: ZZZ la base lo rechazó'], 'y el fallo queda en la consola');
    // Con la página por recargar no empieza una pasada; sin red, tampoco
    const r = montar({ cola: [obs('a')] });
    vm.runInContext('_paginaPorRecargar = true', r.ctx);
    await aTiempo(r.ctx.sincronizarRegistrosOffline(), 'la pasada con la página por recargar');
    igual([r.lecturasCola.n, r.subidas, r.sincronizando()], [0, [], false], 'con la página por recargar');
    const s = montar({ cola: [obs('a')], enLinea: false });
    await aTiempo(s.ctx.sincronizarRegistrosOffline(), 'la pasada sin red');
    igual([s.lecturasCola.n, s.subidas], [0, []], 'sin red');
  });

  await prueba('arranque único: pregunta al cargar, cada 15 minutos con la pestaña a la vista, al volver a ella, al recuperar la red y cuando cambia el service worker', async () => {
    const servidor = { v: V };
    const t = montar({ respuesta: () => ({ ok: true, text: async () => textoSW(servidor.v) }) });
    t.ctx.iniciarAvisoDeVersion(); t.ctx.iniciarAvisoDeVersion();
    await pausa();
    const intervalos = t.temporizadores.filter(x => x.tipo === 'intervalo');
    igual(intervalos.map(x => x.ms), [CADA], 'un solo intervalo, aunque se arranque dos veces');
    igual([t.oyentes.document, t.oyentes.window, t.oyentes.sw].map(o => Object.keys(o).map(k => k + ' ×' + o[k].length)), [['visibilitychange ×1'], ['online ×1'], ['controllerchange ×1']], 'un oyente de cada');
    igual(t.pedidos.length, 1, 'pregunta al cargar');
    const tras = async (que, hacer, esperados) => { hacer(); await pausa(); igual(t.pedidos.length, esperados, que); };
    // Dentro del minuto solo fuerza otra pregunta el cambio de service worker
    await tras('intervalo dentro del minuto', () => intervalos[0].fn(), 1);
    await tras('cambia el service worker', () => t.oyentes.sw.controllerchange[0](), 2);
    t.reloj.t += CADA;
    await tras('intervalo con la pestaña a la vista', () => intervalos[0].fn(), 3);
    t.reloj.t += CADA; t.documento.visibilityState = 'hidden';
    await tras('intervalo con la pestaña oculta', () => intervalos[0].fn(), 3);
    await tras('la pestaña pasa a oculta', () => t.oyentes.document.visibilitychange[0](), 3);
    t.documento.visibilityState = 'visible';
    await tras('la pestaña vuelve a verse', () => t.oyentes.document.visibilitychange[0](), 4);
    t.reloj.t += SEPARACION;
    await tras('vuelve la red', () => t.oyentes.window.online[0](), 5);
    igual(aLaVista(t), OCULTO, 'mientras no se publique otra versión no hay aviso');
    // Se publica una versión nueva con la pestaña abierta: el siguiente intervalo saca el aviso solo
    servidor.v = V + 1; t.reloj.t += CADA;
    await tras('intervalo tras la publicación', () => intervalos[0].fn(), 6);
    igual([aLaVista(t), t.recargas], [VISTO, []], 'aviso a la vista, sin recargar sola');
    // Sin service worker en el navegador no se lanza, y el aviso funciona igual
    const sin = montar({ publicada: V + 1, sinServiceWorker: true });
    sin.ctx.iniciarAvisoDeVersion();
    await pausa();
    igual([aLaVista(sin), Object.keys(sin.oyentes.sw)], [VISTO, []], 'sin service worker');
  });

  await prueba('abrir el menú de la cuenta enseña la versión y fuerza una comprobación; cerrarlo, no', async () => {
    const t = montar({ publicada: V + 1 });
    t.ctx.toggleMenuUsuario({ stopPropagation(){} });
    igual([t.el.menuUsuario.style.display, t.el.versionApp.textContent], ['block', 'Versión v' + V], 'al abrir: la versión de la página, sin esperar a la red');
    await pausa();
    igual([t.pedidos.length, t.el.versionApp.textContent, aLaVista(t)], [1, 'Versión v' + V + ' · ya está publicada la v' + (V + 1) + ': recarga', VISTO], 'y en cuanto responde la red, lo dice');
    t.ctx.toggleMenuUsuario();
    await pausa();
    igual([t.el.menuUsuario.style.display, t.pedidos.length], ['none', 1], 'al cerrar no se pregunta');
    t.ctx.toggleMenuUsuario();
    await pausa();
    igual(t.pedidos.length, 2, 'al abrir otra vez se fuerza, aunque no haya pasado un minuto');
    // Abrir el menú no depende de que la comprobación salga bien
    const roto = montar({ respuesta: () => { throw new Error('ZZZ'); }, caches: () => { throw new Error('ZZZ'); } });
    roto.ctx.toggleMenuUsuario();
    await pausa();
    igual([roto.el.menuUsuario.style.display, roto.el.versionApp.textContent], ['block', 'Versión v' + V], 'menú abierto aunque falle la comprobación');
  });

  await prueba('index.html: la píldora va en el flujo de la barra superior, junto a la de sincronización y sin posición ni z-index (cualquier modal la tapa); la tarjeta vive dentro de la pantalla de entrada', () => {
    const css = leer(path.join(RAIZ, 'styles.css'));
    // Todo lo que styles.css declara para un selector (también dentro de las reglas de móvil), junto
    const regla = selector => [...css.matchAll(new RegExp('(?:^|[}\\s])' + selector.replace(/[.#]/g, '\\$&') + '\\{([^}]*)\\}', 'gm'))].map(m => m[1]).join(';');
    const veces = (texto, trozo) => texto.split(trozo).length - 1;
    // Cada pieza, una sola vez y dentro de su pantalla
    const pantalla = (desde, hasta) => html.slice(html.indexOf(desde), html.indexOf(hasta));
    const entrada = pantalla('<div id="authScreen"', '<!-- PANTALLA DE ESPERA'), app = pantalla('<div id="appScreen"', '<!-- TOAST -->');
    assert(entrada.length > 500 && app.length > 5000, 'se encontraron la pantalla de entrada y la de la app');
    igual([veces(html, 'id="avisoVersion"'), veces(html, 'id="avisoVersionBarra"'), veces(html, 'id="avisoVersionDetalle"')], [1, 1, 1], 'cada pieza está una sola vez');
    igual([veces(entrada, 'id="avisoVersion"'), veces(entrada, 'id="avisoVersionBarra"')], [1, 0], 'la tarjeta, dentro de la pantalla de entrada');
    igual([veces(app, 'id="avisoVersionBarra"'), veces(app, 'id="avisoVersion"')], [1, 0], 'la píldora, dentro de la app');
    // La tarjeta: oculta de entrada, fija, con su detalle, «Recargar» y «✕»
    const tarjeta = /<div id="avisoVersion"[^>]*style="([^"]*)"[^>]*>([\s\S]*?)\r?\n  <\/div>/.exec(entrada);
    assert(tarjeta && /^display:none;/.test(tarjeta[1]) && /position:fixed/.test(tarjeta[1]), 'la tarjeta nace oculta y fija');
    igual(['id="avisoVersionDetalle"', 'onclick="recargarParaActualizar(this)"', 'onclick="posponerAvisoVersion()"', 'Hay una versión nueva de HIDIVO'].map(trozo => veces(tarjeta[2], trozo)), [1, 1, 1, 1], 'detalle, «Recargar», «✕» y título de la tarjeta');
    // La píldora: en la barra superior, entre el título y las acciones (pegada a la píldora de sincronización)
    const barra = /<div class="topbar">([\s\S]*?)<div class="topbar-actions">\s*<div id="offlineIndicador"/.exec(app);
    assert(barra, 'se encontró la barra superior, con la píldora de sincronización al principio de las acciones');
    const pildora = /<div class="topbar-title" id="topbarTitle">[^<]*<\/div>\s*(?:<!--[\s\S]*?-->\s*)?<button type="button" id="avisoVersionBarra" onclick="recargarParaActualizar\(this\)" style="([^"]*)">([\s\S]*?)<\/button>\s*$/.exec(barra[1]);
    assert(pildora, 'la píldora es lo último de la barra antes de las acciones, justo después del título');
    assert(/^display:none;/.test(pildora[1]), 'nace oculta: ' + pildora[1].slice(0, 40));
    assert(!/position\s*:|z-index|transform|opacity|filter|isolation|will-change/.test(pildora[1]), 'sin posición ni z-index ni nada que la saque del flujo de la página: ' + pildora[1]);
    igual([veces(pildora[2], '<span class="aviso-version-largo">Versión nueva · </span>'), veces(pildora[2], '<span data-etiqueta>Recargar</span>')], [1, 1], 'texto largo (que en móvil se quita) y etiqueta que cambia');
    // Nada por encima de ella la saca del flujo: ni la barra ni su contenedor tienen posición o z-index
    for(const selector of ['.topbar', '.main']) assert(regla(selector) && !/position\s*:|z-index|transform/.test(regla(selector)), selector + ' sin posición ni z-index en styles.css: ' + regla(selector));
    // Y todo modal es una capa fija a pantalla completa con z-index positivo, también los que lo traen escrito en línea
    assert(/position:fixed/.test(regla('.modal-overlay')) && /inset:0/.test(regla('.modal-overlay')) && Number((/z-index:(\d+)/.exec(regla('.modal-overlay')) || [])[1]) >= 1, '.modal-overlay es una capa fija a pantalla completa con z-index: ' + regla('.modal-overlay'));
    const modales = html.match(/<div class="modal-overlay"[^>]*>/g) || [];
    const enLinea = modales.map(m => /z-index:\s*(-?\d+)/.exec(m)).filter(Boolean).map(m => Number(m[1]));
    assert(modales.length >= 20 && enLinea.length >= 1 && enLinea.every(z => z >= 1), `los ${modales.length} modales tapan la barra superior, también los ${enLinea.length} con z-index propio (${enLinea.join(', ')})`);
    assert(!modales.some(m => /position\s*:\s*(?!fixed)|inset\s*:\s*(?!0)|pointer-events/.test(m)), 'ningún modal cambia en línea su posición ni deja pasar los clics');
    // Los estilos del aviso van en index.html (no dependen de una hoja de estilos vieja en caché)
    const cabecera = html.slice(0, html.indexOf('</head>'));
    const estilos = (/<style>([\s\S]*?)<\/style>/.exec(cabecera) || [])[1] || '';
    // En móvil: solo dice «Recargar», se pinta justo después de las flechas (dentro de la pantalla
    // aunque la fila de acciones ensanche la barra) y el título cede el sitio en vez de mandarla a otra fila
    const movil = (/@media\(max-width:768px\)\{([\s\S]*?)\n\}/.exec(estilos) || [])[1] || '';
    const REGLAS_MOVIL = ['#avisoVersionBarra .aviso-version-largo{display:none}', '.topbar > .btn-hamburguesa,.topbar > .btn-nav{order:-2}', '#avisoVersionBarra{order:-1}',
                          '.topbar.con-aviso-version .topbar-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'];
    igual(REGLAS_MOVIL.map(r => veces(movil, r)), [1, 1, 1, 1], 'reglas de móvil del aviso: ' + movil.trim());
    // Ese orden da por hecho que la hamburguesa y las dos flechas son lo primero de la barra, antes del título
    assert(/^\s*<button class="btn-hamburguesa"[\s\S]*?<button class="btn btn-nav" id="btnNavAtras"[\s\S]*?<button class="btn btn-nav" id="btnNavAdelante"[\s\S]*?<div class="topbar-title" id="topbarTitle">/.test(barra[1]), 'la barra empieza por la hamburguesa y las dos flechas, y después va el título');
    igual(veces(barra[1], 'class="btn btn-nav"'), 2, 'las únicas .btn-nav de la barra son las dos flechas');
    // El arranque, una vez y enganchado a la carga; la versión, definida una sola vez
    igual(veces(src, "window.addEventListener('load', iniciarAvisoDeVersion);"), 1, 'arranque enganchado a la carga');
    igual((src.match(/^const VERSION_APP = \d+;$/gm) || []).length, 1, 'VERSION_APP se define una sola vez');
    // La etiqueta de la versión sigue en el menú de la cuenta, y solo ahí
    const menu = /<div class="menu-usuario" id="menuUsuario"[^>]*>([\s\S]*?)\n\s*<\/div>\r?\n\s*<div class="user-pill"/.exec(html);
    assert(menu, 'se encontró el menú de la cuenta en index.html');
    igual([veces(menu[1], 'id="versionApp"'), veces(html, 'id="versionApp"')], [1, 1], 'una etiqueta de versión, dentro del menú');
  });

  terminada = true;
  resumen();
})();
