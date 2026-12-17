// Quién puede crear observaciones, y la ventana del resumen ejecutivo del reporte.
// Ejecuta las funciones REALES de index.html (puedeCrearObservaciones, renderFiscalizacionShell,
// activarPinModo, abrirModalObservacion, abrirModalDictadoObs y guardarObservacionNueva) en un
// contexto `vm`, con un DOM mínimo, y comprueba que:
//   1) solo la fiscalización (admin y fiscalizador del proyecto) puede crear observaciones;
//   2) el residente no ve «Nueva observación» ni «Por voz» en la pestaña Observaciones, y sigue
//      viendo los filtros y la pestaña; admin y fiscalizador ven los dos botones;
//   3) el «Pin» de los planos solo se pinta para quien puede crear;
//   4) aunque un residente llame a mano a las funciones (consola, página vieja), ninguna abre el
//      formulario ni guarda: avisan y no tocan la base ni la cola sin señal;
//   5) la ventana «Resumen ejecutivo — revisar y aprobar» queda por encima de las demás ventanas.
//
//   node observaciones-rol.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { RAIZ, RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, extraerConst, prueba, resumen, assert } = require('./lib/arnes');

const html = leer(RUTA_INDEX).replace(/\r\n/g, '\n');
const src = scriptPrincipal(html);
const css = leer(path.join(RAIZ, 'styles.css'));
const FUNCIONES = ['puedeCrearObservaciones', 'renderFiscalizacionShell', 'estadoObsLabel', 'activarPinModo', 'abrirModalObservacion', 'abrirModalDictadoObs', 'guardarObservacionNueva'];
const FUENTES = [extraerConst(src, 'fiscalTab'), extraerConst(src, 'obsFiltrando'), extraerConst(src, '_fiscalRender'), ...FUNCIONES.map(f => extraerFuncion(src, f))].join('\n');

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }
const ROLES = ['admin', 'fiscalizador', 'residente', 'visualizador', 'cliente', 'tecnico_sst', null];
const PUEDEN = ['admin', 'fiscalizador'];

// Una página con el rol efectivo dado. Cualquier acceso a la base o a la cola queda anotado.
function montar(rol, { tab = 'observaciones' } = {}){
  const toasts = [], abiertos = [], tocado = [];
  const elementos = {};
  const el = id => (elementos[id] = elementos[id] || { id, value: 'ZZZ título', innerHTML: '', textContent: '', disabled: false, style: {}, files: [],
    classList: { add: c => abiertos.push(id + ':' + c), remove(){} } });
  const proxyBase = new Proxy({}, { get: (_, k) => (...a) => { tocado.push('sb.' + String(k)); return proxyBase; } });
  const ctx = {
    console, Promise, JSON, Object, Array, String, Number, Date, Math,
    currentPerfil: rol === undefined ? null : { rol }, currentProyecto: 'zzz-proyecto', currentUser: { id: 'zzz-u' },
    navigator: { onLine: true },
    document: { getElementById: el, querySelector: () => null },
    toast: (msg, tipo) => toasts.push([String(msg), tipo || 'info']),
    sb: proxyBase,
    bloquearSiCerrado: () => false,
    guardarObservacionOffline: async () => { tocado.push('cola sin señal'); },
    escribirObsConPin: async () => { tocado.push('escribirObsConPin'); return { data: null, error: { message: 'zzz' } }; },
    nuevoUuid: () => 'zzz-uuid', esErrorDeRed: () => false,
    planoActivo: { id: 'zzz-plano' }, pinModo: false,
    detenerDictadoObs(){}, cargarPlanosSelectObs(){}, pintarUbicacionObs(){}, actualizarUIDictado(){}, obsFotosPendientes: [],
  };
  vm.createContext(ctx);
  ctx.window = ctx;
  vm.runInContext(FUENTES, ctx, { filename: 'observaciones-rol.js' });
  vm.runInContext(`fiscalTab = ${JSON.stringify(tab)};`, ctx);
  return { ctx, toasts, abiertos, tocado, el, pinModo: () => vm.runInContext('pinModo', ctx) };
}

(async () => {
  console.log('observaciones-rol.test.js');

  await prueba('solo admin y fiscalizador pueden crear observaciones; el residente y los demás roles, no', () => {
    for(const rol of ROLES) igual(montar(rol).ctx.puedeCrearObservaciones(), PUEDEN.includes(rol), 'rol ' + rol);
    igual(montar(undefined).ctx.puedeCrearObservaciones(), false, 'sin perfil cargado');
  });

  await prueba('pestaña Observaciones: el residente no ve «Nueva observación» ni «Por voz»; admin y fiscalizador sí; los filtros siguen para todos', () => {
    for(const rol of ROLES){
      const p = montar(rol);
      p.ctx.renderFiscalizacionShell();
      const h = p.el('fiscalizacionContent').innerHTML;
      const ve = [h.includes('abrirModalObservacion()'), h.includes('Nueva observación'), h.includes('abrirModalDictadoObs()'), h.includes('🎤 Por voz')];
      igual(ve, Array(4).fill(PUEDEN.includes(rol)), 'botones para ' + rol);
      assert(h.includes("switchFiscalTab('observaciones')") && h.includes("filtrarObs('abierta')") && h.includes("filtrarObs('resuelta')"), rol + ': conserva pestañas y filtros');
      assert(!/undefined|\[object/.test(h), rol + ': el HTML no trae restos: ' + h.slice(0, 200));
    }
  });

  await prueba('planos: el botón «Pin» solo se pinta para quien puede crear', () => {
    assert(/\$\{puedeCrearObservaciones\(\) \? `<button class="btn btn-pin" data-plano-id="\$\{p\.id\}"[^`]*📍 Pin<\/button>` : ''\}/.test(src), 'el «Pin» va condicionado a puedeCrearObservaciones()');
    igual((src.match(/class="btn btn-pin"/g) || []).length, 1, 'no hay otro botón «Pin» sin condición');
    // Y quien no puede crear tampoco activa el modo pin llamando a la función
    const r = montar('residente', { tab: 'planos' });
    r.ctx.activarPinModo('zzz-plano');
    igual([r.pinModo(), r.toasts], [false, [['Solo fiscalización puede crear observaciones', 'error']]], 'residente');
  });

  await prueba('un residente que llame a mano a las funciones no abre el formulario ni guarda nada', async () => {
    for(const rol of ['residente', 'visualizador', 'cliente', 'tecnico_sst', null]){
      const p = montar(rol);
      p.ctx.abrirModalObservacion();
      p.ctx.abrirModalObservacion('zzz-plano', 0.5, 0.5, 1);
      p.ctx.abrirModalDictadoObs();
      await p.ctx.guardarObservacionNueva();
      igual(p.abiertos, [], rol + ': no se abre ninguna ventana');
      igual(p.tocado, [], rol + ': no se toca la base ni la cola sin señal');
      igual(p.toasts, Array(4).fill(['Solo fiscalización puede crear observaciones', 'error']), rol + ': avisa cada vez');
      igual([p.ctx._obsNuevaPlano, p.ctx._obsNuevaPin], [undefined, undefined], rol + ': ni deja preparado un pin');
    }
  });

  await prueba('admin y fiscalizador siguen abriendo el formulario y el dictado', () => {
    for(const rol of PUEDEN){
      const p = montar(rol);
      p.ctx.abrirModalObservacion('zzz-plano', 0.25, 0.75, 2);
      igual([p.ctx._obsNuevaPlano, p.ctx._obsNuevaPin], ['zzz-plano', { x: 0.25, y: 0.75, pagina: 2 }], rol + ': prepara el pin');
      assert(p.abiertos.includes('modalObsNueva:show'), rol + ': abre el formulario: ' + p.abiertos);
      p.ctx.abrirModalDictadoObs();
      assert(p.abiertos.includes('modalDictadoObs:show'), rol + ': abre el dictado: ' + p.abiertos);
      assert(!p.toasts.some(t => /Solo fiscalización/.test(t[0])), rol + ': sin aviso de rechazo');
    }
  });

  await prueba('las cuatro funciones llevan la guarda antes de cualquier otra cosa', () => {
    for(const f of ['activarPinModo', 'abrirModalObservacion', 'abrirModalDictadoObs', 'guardarObservacionNueva']){
      const lineas = extraerFuncion(src, f).replace(/\r/g, '').split('\n');
      assert(/^\s*if\(!puedeCrearObservaciones\(\)\)\{ toast\('Solo fiscalización puede crear observaciones','error'\); return; \}$/.test(lineas[1]), f + ': la primera instrucción no es la guarda: ' + lineas[1]);
    }
  });

  await prueba('la ventana del resumen ejecutivo queda por encima de las demás ventanas', () => {
    const m = /<div class="modal-overlay" id="modalResumenIA" style="z-index:(\d+)">/.exec(html);
    assert(m, 'no se encontró la ventana del resumen');
    const base = Number((/\.modal-overlay\{[^}]*z-index:(\d+)/.exec(css) || [])[1]);
    assert(base > 0 && Number(m[1]) > base, `la ventana del resumen (${m[1]}) debe ir por encima de .modal-overlay (${base})`);
    assert(Number(m[1]) < 9999, 'y por debajo del toast y del banner de instalación (9999): ' + m[1]);
    // Es la única ventana con una capa propia escrita en línea
    igual((html.match(/class="modal-overlay"[^>]*style="[^"]*z-index/g) || []).length, 1, 'ventanas con z-index en línea');
  });

  resumen();
})();
