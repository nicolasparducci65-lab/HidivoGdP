// Avisos de la app a los residentes (correo y push): las dos envolturas de index.html,
// notificarPorEmail y notificarPorPush, ejecutadas de verdad. Comprueba que
//   1) mandan la clave pública en `apikey` y el token de la SESIÓN en `Authorization` (antes iba
//      la clave pública como Bearer y la función no podía saber quién avisaba);
//   2) el cuerpo lleva el proyecto, y lo demás no cambia;
//   3) sin sesión o sin proyecto no se llama a nada, y un fallo no rompe el flujo de quien avisa;
//   4) siguen funcionando contra enviar-push y notificar-observacion TAL COMO ESTÁN DESPLEGADAS
//      (el código del repo es copia exacta del desplegado): el cambio de la app es compatible.
// Datos sintéticos (ZZZ): ningún usuario, proyecto, correo ni clave es real.
//
//   node avisos-app.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');
const { RAIZ, RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, fuenteSiExiste, crearSb, prueba, resumen, assert } = require('./lib/arnes');

const CLAVE_PUBLICA = 'zzz-clave-publica';
const URL_BASE = 'https://zzz.test';

const src = scriptPrincipal(leer(RUTA_INDEX));
const FUENTE_EMAIL = extraerFuncion(src, 'notificarPorEmail');
const FUENTE_PUSH = extraerFuncion(src, 'notificarPorPush');
// La auxiliar de las cabeceras es un detalle: lo que se exige es lo que sale por fetch.
const FUENTES = [fuenteSiExiste(src, 'cabecerasAvisos'), FUENTE_EMAIL, FUENTE_PUSH].join('\n');

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

function fixture(){
  return {
    proyectos: [{ id: 'zzz-p1', nombre: 'ZZZ Obra' }, { id: 'zzz-p2', nombre: 'ZZZ Otra' }],
    proyecto_miembros: [
      { id: 'zzz-m1', proyecto_id: 'zzz-p1', usuario_id: 'zzz-fis', rol: 'fiscalizador' },
      { id: 'zzz-m2', proyecto_id: 'zzz-p1', usuario_id: 'zzz-res1', rol: 'residente' },
      { id: 'zzz-m3', proyecto_id: 'zzz-p1', usuario_id: 'zzz-res2', rol: 'residente' },
      { id: 'zzz-m4', proyecto_id: 'zzz-p2', usuario_id: 'zzz-res3', rol: 'residente' }
    ],
    perfiles: [
      { id: 'zzz-fis', email: 'fis@zzz.test', nombre: 'ZZZ Fis' },
      { id: 'zzz-res1', email: 'res1@zzz.test', nombre: 'ZZZ Uno' },
      { id: 'zzz-res2', email: 'res2@zzz.test', nombre: 'ZZZ Dos' },
      { id: 'zzz-res3', email: 'res3@zzz.test', nombre: 'ZZZ Tres' }
    ],
    push_subscripciones: [
      { id: 'zzz-s1', usuario_id: 'zzz-res1', endpoint: 'https://push.zzz.test/1', p256dh: 'zzz', auth: 'zzz' },
      { id: 'zzz-s2', usuario_id: 'zzz-res2', endpoint: 'https://push.zzz.test/2', p256dh: 'zzz', auth: 'zzz' },
      { id: 'zzz-s3', usuario_id: 'zzz-res3', endpoint: 'https://push.zzz.test/3', p256dh: 'zzz', auth: 'zzz' },
      { id: 'zzz-s4', usuario_id: 'zzz-fis', endpoint: 'https://push.zzz.test/4', p256dh: 'zzz', auth: 'zzz' }
    ]
  };
}

// La app: las envolturas reales con sus globales. `token` es el de la sesión (null = sin sesión);
// `fetch` permite enchufar la función de verdad; por defecto responde 200 y anota lo enviado.
function app({ token = 'tok-fis', usuario = 'zzz-fis', proyecto = 'zzz-p1', fx = fixture(), fetch, sesionFalla = false } = {}){
  const enviadas = [], errores = [];
  const sb = crearSb(fx, { auth: { getSession: async () => {
    if(sesionFalla) throw new Error('ZZZ sin red');
    return { data: { session: token ? { access_token: token } : null } };
  } } });
  const ctx = {
    console: { error: (...a) => errores.push(a.map(x => String(x && x.message || x)).join(' ')), log(){}, warn(){} },
    JSON, Promise, Error,
    SUPABASE_URL: URL_BASE, SUPABASE_KEY: CLAVE_PUBLICA, sb,
    currentProyecto: proyecto, currentUser: usuario ? { id: usuario } : null,
    proyectos: fx.proyectos.map(p => ({ id: p.id, nombre: p.nombre })),
    fetch: async (url, opciones) => {
      enviadas.push({ url: String(url), metodo: opciones.method, cabeceras: opciones.headers, cuerpo: JSON.parse(opciones.body) });
      if(fetch) return fetch(url, opciones);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(FUENTES, ctx, { filename: 'avisos-app.js' });
  return { ctx, enviadas, errores, sb, fx };
}

// Una función de avisos tal como está en el repo (= desplegada): los tres import se sustituyen
// por dobles y `serve` entrega el manejador. Devuelve lo que la función mandó por push y a Resend.
function funcionDesplegada(slug, fx){
  const fuente = stripTypeScriptTypes(leer(path.join(RAIZ, 'supabase', 'functions', slug, 'index.ts')).replace(/\r\n/g, '\n'));
  const codigo = fuente
    .replace(/^import \{ serve \} from [^\n]+$/m, 'const serve = h => { globalThis.__manejador = h; };')
    .replace(/^import \{ createClient \} from [^\n]+$/m, 'const createClient = () => globalThis.__sb;')
    .replace(/^import webpush from [^\n]+$/m, 'const webpush = globalThis.__webpush;');
  assert(!/^import /m.test(codigo), slug + ': queda algún import sin sustituir');
  const pushes = [], correos = [];
  const ctx = {
    console: { log(){}, error(){}, warn(){} }, Response, Request, URL, JSON, Promise, Error,
    __sb: crearSb(fx),
    __webpush: { setVapidDetails(){}, sendNotification: async (sub, payload) => { pushes.push({ endpoint: sub.endpoint, aviso: JSON.parse(payload) }); } },
    Deno: { env: { get: k => ({ SERVICE_ROLE_KEY: 'zzz-servicio', VAPID_PUBLIC_KEY: 'zzz-vapid-publica', VAPID_PRIVATE_KEY: 'zzz-vapid-privada', RESEND_API_KEY: 'zzz-resend' })[k] } },
    fetch: async (url, opciones) => { correos.push({ url: String(url), cuerpo: JSON.parse(opciones.body) }); return { ok: true, status: 200, json: async () => ({ id: 'zzz' }), text: async () => '' }; }
  };
  vm.createContext(ctx);
  vm.runInContext(codigo, ctx, { filename: slug + '.js' });
  assert(typeof ctx.__manejador === 'function', slug + ': serve recibió el manejador');
  return { responder: (url, opciones) => ctx.__manejador(new Request(url, opciones)), pushes, correos };
}

const CABECERAS = token => ({ 'Content-Type': 'application/json', apikey: CLAVE_PUBLICA, Authorization: 'Bearer ' + token });
const ordenadas = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));

(async () => {
  console.log('avisos-app.test.js');

  await prueba('correo: clave pública en apikey, token de la sesión en Authorization y el mismo cuerpo de siempre', async () => {
    const a = app();
    await a.ctx.notificarPorEmail('observacion', 'ZZZ Fisura en losa', 'ZZZ detalle', 12);
    igual(a.enviadas.length, 1, 'una llamada');
    igual(a.enviadas[0].url, URL_BASE + '/functions/v1/notificar-observacion', 'a la función');
    igual(a.enviadas[0].metodo, 'POST', 'método');
    igual(ordenadas(a.enviadas[0].cabeceras), ordenadas(CABECERAS('tok-fis')), 'cabeceras');
    igual(a.enviadas[0].cuerpo, { proyectoId: 'zzz-p1', tipo: 'observacion', titulo: 'ZZZ Fisura en losa', mensaje: 'ZZZ detalle', numero: 12, autorId: 'zzz-fis' }, 'cuerpo');
    igual(a.errores, [], 'sin errores en consola');
    // Los opcionales siguen saliendo como antes
    const b = app();
    await b.ctx.notificarPorEmail('libro', 'Registro aprobado', '', undefined);
    igual(b.enviadas[0].cuerpo, { proyectoId: 'zzz-p1', tipo: 'libro', titulo: 'Registro aprobado', mensaje: '', numero: null, autorId: 'zzz-fis' }, 'sin mensaje ni número');
  });

  await prueba('push: mismas cabeceras; el cuerpo lleva el proyecto y los residentes de ESE proyecto menos quien avisa', async () => {
    const a = app();
    await a.ctx.notificarPorPush('observacion', 'Nueva observación: ZZZ Fisura', 'ZZZ detalle');
    igual(a.enviadas.length, 1, 'una llamada');
    igual(a.enviadas[0].url, URL_BASE + '/functions/v1/enviar-push', 'a la función');
    igual(ordenadas(a.enviadas[0].cabeceras), ordenadas(CABECERAS('tok-fis')), 'cabeceras');
    igual(a.enviadas[0].cuerpo, { proyectoId: 'zzz-p1', usuarioIds: ['zzz-res1', 'zzz-res2'], titulo: '🔍 Nueva observación: ZZZ Fisura',
      cuerpo: 'ZZZ detalle — ZZZ Obra', url: '/HidivoGdP/', tag: 'observacion' }, 'cuerpo');
    // Un residente que avisa no se avisa a sí mismo; los demás tipos llevan el otro emoji
    const b = app({ token: 'tok-res1', usuario: 'zzz-res1' });
    await b.ctx.notificarPorPush('solicitud', 'Nueva solicitud: ZZZ', '');
    igual(b.enviadas[0].cabeceras.Authorization, 'Bearer tok-res1', 'token de quien avisa');
    igual(b.enviadas[0].cuerpo, { proyectoId: 'zzz-p1', usuarioIds: ['zzz-res2'], titulo: '📋 Nueva solicitud: ZZZ', cuerpo: ' — ZZZ Obra', url: '/HidivoGdP/', tag: 'solicitud' }, 'cuerpo del residente');
    // Proyecto sin residentes (o con uno solo, que es quien avisa): no hay a quién avisar
    const c = app({ proyecto: 'zzz-p2', token: 'tok-res3', usuario: 'zzz-res3' });
    await c.ctx.notificarPorPush('observacion', 'ZZZ', '');
    igual(c.enviadas.length, 0, 'sin destinatarios no se llama');
  });

  await prueba('la clave pública nunca va como Bearer: ni en las envolturas ni en ninguna otra llamada del script', () => {
    for(const [nombre, fuente] of [['notificarPorEmail', FUENTE_EMAIL], ['notificarPorPush', FUENTE_PUSH]]){
      assert(!/Bearer \$\{SUPABASE_KEY\}/.test(fuente) && !/'Bearer '\s*\+\s*SUPABASE_KEY/.test(fuente), nombre + ' manda la clave pública como Bearer');
    }
    assert(!/Bearer \$\{SUPABASE_KEY\}/.test(src) && !/'Bearer '\s*\+\s*SUPABASE_KEY/.test(src), 'alguna llamada del script manda la clave pública como Bearer');
    // Y las dos funciones solo se llaman desde sus envolturas
    igual(src.split('/functions/v1/notificar-observacion').length - 1, 1, 'llamadas a notificar-observacion en el script');
    igual(src.split('/functions/v1/enviar-push').length - 1, 1, 'llamadas a enviar-push en el script');
  });

  await prueba('sin sesión no se llama a nada y queda dicho en la consola; quien avisa no recibe ninguna excepción', async () => {
    for(const caso of [{ token: null }, { token: '' }, { sesionFalla: true }]){
      const que = JSON.stringify(caso) + ': ';
      const a = app(caso);
      await a.ctx.notificarPorEmail('observacion', 'ZZZ', 'ZZZ', 1);
      await a.ctx.notificarPorPush('observacion', 'ZZZ', 'ZZZ');
      igual(a.enviadas.length, 0, que + 'llamadas');
      igual(a.errores.length, 2, que + 'un aviso en consola por cada envoltura: ' + JSON.stringify(a.errores));
      assert(/email/i.test(a.errores[0]) && /push/i.test(a.errores[1]), que + 'cada aviso dice cuál falló: ' + JSON.stringify(a.errores));
    }
  });

  await prueba('sin proyecto abierto no se hace nada; si la función responde un error o la red falla, tampoco se lanza', async () => {
    const sinProyecto = app({ proyecto: null });
    await sinProyecto.ctx.notificarPorEmail('observacion', 'ZZZ', '', 1);
    await sinProyecto.ctx.notificarPorPush('observacion', 'ZZZ', '');
    igual(sinProyecto.enviadas.length, 0, 'sin proyecto');
    igual(sinProyecto.sb.llamadas.length, 0, 'ni se leen los miembros');

    const rechazada = app({ fetch: async () => ({ ok: false, status: 401, json: async () => ({ error: 'No autorizado' }) }) });
    await rechazada.ctx.notificarPorEmail('observacion', 'ZZZ', '', 1);
    await rechazada.ctx.notificarPorPush('observacion', 'ZZZ', '');
    igual(rechazada.enviadas.length, 2, 'se intentó');
    igual(rechazada.errores.length, 2, 'los dos rechazos quedan en consola');
    assert(rechazada.errores.every(e => e.includes('No autorizado')), 'con el motivo: ' + JSON.stringify(rechazada.errores));

    const sinRed = app({ fetch: async () => { throw new Error('ZZZ sin red'); } });
    await sinRed.ctx.notificarPorEmail('observacion', 'ZZZ', '', 1);
    await sinRed.ctx.notificarPorPush('observacion', 'ZZZ', '');
    igual(sinRed.errores.length, 2, 'los dos fallos de red quedan en consola');
  });

  await prueba('compatible con enviar-push tal como está desplegada: el push llega a los residentes del proyecto', async () => {
    const fx = fixture();
    const fn = funcionDesplegada('enviar-push', fx);
    const a = app({ fx, fetch: (url, opciones) => fn.responder(url, opciones) });
    await a.ctx.notificarPorPush('libro', 'Registro N° 7 observado ⚠️', 'ZZZ corregir');
    igual(a.errores, [], 'la app no anota ningún error');
    igual(fn.pushes.map(p => p.endpoint), ['https://push.zzz.test/1', 'https://push.zzz.test/2'], 'suscripciones avisadas: las de los residentes del proyecto');
    igual(fn.pushes[0].aviso, { titulo: '📋 Registro N° 7 observado ⚠️', cuerpo: 'ZZZ corregir — ZZZ Obra', url: '/HidivoGdP/', tag: 'libro' }, 'aviso');
    igual(fx.push_subscripciones.length, 4, 'ninguna suscripción borrada');
  });

  await prueba('compatible con notificar-observacion tal como está desplegada: el correo sale a los residentes menos quien avisa', async () => {
    const fx = fixture();
    const fn = funcionDesplegada('notificar-observacion', fx);
    const a = app({ fx, fetch: (url, opciones) => fn.responder(url, opciones) });
    await a.ctx.notificarPorEmail('solicitud', 'ZZZ Pedido de planos', 'ZZZ detalle', 4);
    igual(a.errores, [], 'la app no anota ningún error');
    igual(fn.correos.map(c => c.url), ['https://api.resend.com/emails', 'https://api.resend.com/emails'], 'dos envíos a Resend');
    igual(fn.correos.map(c => c.cuerpo.to), ['res1@zzz.test', 'res2@zzz.test'], 'destinatarios: los residentes del proyecto');
    assert(fn.correos.every(c => c.cuerpo.subject === '📋 Solicitud N°4 — ZZZ Pedido de planos'), 'asunto: ' + fn.correos[0].cuerpo.subject);
    assert(fn.correos.every(c => c.cuerpo.html.includes('ZZZ Obra') && c.cuerpo.html.includes('ZZZ detalle')), 'el correo lleva el proyecto y el mensaje');
    // Un residente que avisa no recibe su propio correo
    const fx2 = fixture();
    const fn2 = funcionDesplegada('notificar-observacion', fx2);
    const b = app({ fx: fx2, token: 'tok-res1', usuario: 'zzz-res1', fetch: (url, opciones) => fn2.responder(url, opciones) });
    await b.ctx.notificarPorEmail('observacion', 'ZZZ Respuesta', '', 9);
    igual(fn2.correos.map(c => c.cuerpo.to), ['res2@zzz.test'], 'destinatarios cuando avisa un residente');
  });

  resumen();
})();
