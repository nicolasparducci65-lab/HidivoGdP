// Avisos de la app a los residentes (correo y push): las dos envolturas de index.html,
// notificarPorEmail y notificarPorPush, ejecutadas de verdad. Comprueba que
//   1) mandan la clave pública en `apikey` y el token de la SESIÓN en `Authorization` (antes iba
//      la clave pública como Bearer y la función no podía saber quién avisaba);
//   2) el cuerpo lleva el proyecto, y lo demás no cambia;
//   3) sin sesión o sin proyecto no se llama a nada, y un fallo no rompe el flujo de quien avisa;
//   4) funcionan de punta a punta contra las funciones enviar-push y notificar-observacion del
//      repo, que comprueban quién llama: el aviso llega a los residentes cuando avisa quien
//      puede, y no sale nada cuando avisa quien no puede;
//   5) la llamada real de la app, con la sesión de un admin y con la de un residente, en el
//      escenario de producción (las cuatro claves en el entorno y Auth rechazando el token de un
//      usuario cuando el cliente lleva la clave secreta nueva): con la lógica que se desplegó el
//      4-dic-2026 da el mismo 401 y los mismos mensajes que se vieron en el navegador; con la de
//      ahora, el aviso sale.
// Datos sintéticos (ZZZ): ningún usuario, proyecto, correo ni clave es real.
//
//   node avisos-app.test.js
'use strict';
const vm = require('vm');
const { RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, fuenteSiExiste, crearSb, prueba, resumen, assert } = require('./lib/arnes');
const { ID, TOKEN, CLAVE_PUBLICA, CLAVE_ANTIGUA, CLAVE_NUEVA, URL_BASE, fixture, montarFuncion, comoEl4Dic } = require('./lib/avisos');

const src = scriptPrincipal(leer(RUTA_INDEX));
const FUENTE_EMAIL = extraerFuncion(src, 'notificarPorEmail');
const FUENTE_PUSH = extraerFuncion(src, 'notificarPorPush');
// La auxiliar de las cabeceras es un detalle: lo que se exige es lo que sale por fetch.
const FUENTES = [fuenteSiExiste(src, 'cabecerasAvisos'), FUENTE_EMAIL, FUENTE_PUSH].join('\n');

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

// La app: las envolturas reales con sus globales. `usuario` es quien tiene la sesión abierta
// (sinSesion = nadie); `fetch` permite enchufar la función de verdad; por defecto responde 200 y
// anota lo enviado.
function app({ usuario = 'fis', proyecto = 'p1', fx = fixture(), fetch, sinSesion = false, tokenVacio = false, sesionFalla = false } = {}){
  const enviadas = [], errores = [];
  const sb = crearSb(fx, { auth: { getSession: async () => {
    if(sesionFalla) throw new Error('ZZZ sin red');
    return { data: { session: sinSesion ? null : { access_token: tokenVacio ? '' : TOKEN[usuario] } } };
  } } });
  const ctx = {
    console: { error: (...a) => errores.push(a.map(x => String(x && x.message || x)).join(' ')), log(){}, warn(){} },
    JSON, Promise, Error,
    SUPABASE_URL: URL_BASE, SUPABASE_KEY: CLAVE_PUBLICA, sb,
    currentProyecto: proyecto ? ID[proyecto] : null, currentUser: { id: ID[usuario] },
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

const CABECERAS = usuario => ({ 'Content-Type': 'application/json', apikey: CLAVE_PUBLICA, Authorization: 'Bearer ' + TOKEN[usuario] });
const ordenadas = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));

(async () => {
  console.log('avisos-app.test.js');

  await prueba('correo: clave pública en apikey, token de la sesión en Authorization y el mismo cuerpo de siempre', async () => {
    const a = app();
    await a.ctx.notificarPorEmail('observacion', 'ZZZ Fisura en losa', 'ZZZ detalle', 12);
    igual(a.enviadas.length, 1, 'una llamada');
    igual(a.enviadas[0].url, URL_BASE + '/functions/v1/notificar-observacion', 'a la función');
    igual(a.enviadas[0].metodo, 'POST', 'método');
    igual(ordenadas(a.enviadas[0].cabeceras), ordenadas(CABECERAS('fis')), 'cabeceras');
    igual(a.enviadas[0].cuerpo, { proyectoId: ID.p1, tipo: 'observacion', titulo: 'ZZZ Fisura en losa', mensaje: 'ZZZ detalle', numero: 12, autorId: ID.fis }, 'cuerpo');
    igual(a.errores, [], 'sin errores en consola');
    // Los opcionales siguen saliendo como antes
    const b = app();
    await b.ctx.notificarPorEmail('libro', 'Registro aprobado', '', undefined);
    igual(b.enviadas[0].cuerpo, { proyectoId: ID.p1, tipo: 'libro', titulo: 'Registro aprobado', mensaje: '', numero: null, autorId: ID.fis }, 'sin mensaje ni número');
  });

  await prueba('push: mismas cabeceras; el cuerpo lleva el proyecto y los residentes de ESE proyecto menos quien avisa', async () => {
    const a = app();
    await a.ctx.notificarPorPush('observacion', 'Nueva observación: ZZZ Fisura', 'ZZZ detalle');
    igual(a.enviadas.length, 1, 'una llamada');
    igual(a.enviadas[0].url, URL_BASE + '/functions/v1/enviar-push', 'a la función');
    igual(ordenadas(a.enviadas[0].cabeceras), ordenadas(CABECERAS('fis')), 'cabeceras');
    igual(a.enviadas[0].cuerpo, { proyectoId: ID.p1, usuarioIds: [ID.res1, ID.res2], titulo: '🔍 Nueva observación: ZZZ Fisura',
      cuerpo: 'ZZZ detalle — ZZZ Obra', url: '/HidivoGdP/', tag: 'observacion' }, 'cuerpo');
    // Un residente que avisa no se avisa a sí mismo; los demás tipos llevan el otro emoji
    const b = app({ usuario: 'res1' });
    await b.ctx.notificarPorPush('solicitud', 'Nueva solicitud: ZZZ', '');
    igual(b.enviadas[0].cabeceras.Authorization, 'Bearer ' + TOKEN.res1, 'token de quien avisa');
    igual(b.enviadas[0].cuerpo, { proyectoId: ID.p1, usuarioIds: [ID.res2], titulo: '📋 Nueva solicitud: ZZZ', cuerpo: ' — ZZZ Obra', url: '/HidivoGdP/', tag: 'solicitud' }, 'cuerpo del residente');
    // Proyecto con un solo residente, que es quien avisa: no hay a quién avisar
    const c = app({ proyecto: 'p2', usuario: 'res3' });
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
    for(const caso of [{ sinSesion: true }, { tokenVacio: true }, { sesionFalla: true }]){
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

  await prueba('app + enviar-push: avisa quien puede y el push llega a los residentes del proyecto; quien no puede no envía nada', async () => {
    const destinos = fn => fn.estado.pushes.map(p => p.endpoint.replace('https://push.zzz.test/', ''));
    for(const [usuario, esperados] of [['fis', ['res1', 'res2-a', 'res2-b']], ['res1', ['res2-a', 'res2-b']], ['admin', ['res1', 'res2-a', 'res2-b']]]){
      const fx = fixture();
      const fn = montarFuncion('enviar-push', { fx });
      const a = app({ usuario, fx, fetch: (url, opciones) => fn.responder(url, opciones) });
      await a.ctx.notificarPorPush('libro', 'Registro N° 7 observado ⚠️', 'ZZZ corregir');
      igual(a.errores, [], usuario + ': la app no anota ningún error');
      igual(destinos(fn), esperados, usuario + ': suscripciones avisadas');
      igual(fn.estado.pushes[0].aviso, { titulo: '📋 Registro N° 7 observado ⚠️', cuerpo: 'ZZZ corregir — ZZZ Obra', url: '/HidivoGdP/', tag: 'libro' }, usuario + ': aviso');
      igual(fx.push_subscripciones.length, 6, usuario + ': ninguna suscripción borrada');
    }
    // Un visualizador (o cualquiera sin permiso en el proyecto) no envía nada, y la app lo deja dicho en la consola
    for(const usuario of ['vis', 'cli', 'fuera']){
      const fn = montarFuncion('enviar-push');
      const a = app({ usuario, fetch: (url, opciones) => fn.responder(url, opciones) });
      await a.ctx.notificarPorPush('observacion', 'ZZZ', 'ZZZ');
      igual(fn.estado.pushes.length, 0, usuario + ': ningún push');
      igual(a.errores, ['Error notificando por push: No autorizado: no puedes enviar avisos de este proyecto'], usuario + ': consola de la app');
    }
  });

  await prueba('app + notificar-observacion: el correo sale a los residentes menos quien avisa; quien no puede no envía nada', async () => {
    const destinos = fn => fn.estado.correos.map(c => c.cuerpo.to);
    const fn = montarFuncion('notificar-observacion');
    const a = app({ fetch: (url, opciones) => fn.responder(url, opciones) });
    await a.ctx.notificarPorEmail('solicitud', 'ZZZ Pedido de planos', 'ZZZ detalle', 4);
    igual(a.errores, [], 'la app no anota ningún error');
    igual(fn.estado.correos.map(c => c.url), ['https://api.resend.com/emails', 'https://api.resend.com/emails'], 'dos envíos a Resend');
    igual(destinos(fn), ['res1@zzz.test', 'res2@zzz.test'], 'destinatarios: los residentes del proyecto');
    assert(fn.estado.correos.every(c => c.cuerpo.subject === '📋 Solicitud N°4 — ZZZ Pedido de planos'), 'asunto: ' + fn.estado.correos[0].cuerpo.subject);
    assert(fn.estado.correos.every(c => c.cuerpo.html.includes('ZZZ Obra') && c.cuerpo.html.includes('ZZZ detalle')), 'el correo lleva el proyecto y el mensaje');
    // Un residente que avisa no recibe su propio correo
    const fn2 = montarFuncion('notificar-observacion');
    const b = app({ usuario: 'res1', fetch: (url, opciones) => fn2.responder(url, opciones) });
    await b.ctx.notificarPorEmail('observacion', 'ZZZ Respuesta', '', 9);
    igual(destinos(fn2), ['res2@zzz.test'], 'destinatarios cuando avisa un residente');
    for(const usuario of ['vis', 'sst', 'fisP2']){
      const fn3 = montarFuncion('notificar-observacion');
      const c = app({ usuario, fetch: (url, opciones) => fn3.responder(url, opciones) });
      await c.ctx.notificarPorEmail('observacion', 'ZZZ', 'ZZZ', 1);
      igual(fn3.estado.correos.length, 0, usuario + ': ningún correo');
      igual(c.errores, ['Error notificando por email: No autorizado: no puedes enviar avisos de este proyecto'], usuario + ': consola de la app');
    }
  });

  await prueba('lo que falló el 4-dic, con la llamada REAL de la app y la sesión de un admin y de un residente: con la lógica de aquel día, 401 y los mismos mensajes; con la de ahora, el aviso sale', async () => {
    // Lo que hace la app al crear una observación: las dos envolturas, cada una contra su función.
    // `opciones` es el escenario (y, si acaso, la lógica del 4-dic) con el que se montan las dos.
    const avisar = async (usuario, opciones) => {
      const fx = fixture();
      const push = montarFuncion('enviar-push', { fx, ...opciones }), correo = montarFuncion('notificar-observacion', { fx, ...opciones });
      const respuestas = [];
      const a = app({ usuario, fx, fetch: async (url, o) => {
        const r = await (String(url).endsWith('/functions/v1/enviar-push') ? push : correo).responder(url, o);
        respuestas.push({ estado: r.status, cuerpo: await r.clone().json() });
        return r;
      } });
      await a.ctx.notificarPorEmail('observacion', 'ZZZ Prueba bloque 2', 'ZZZ detalle', 5);
      await a.ctx.notificarPorPush('observacion', 'Nueva observación: ZZZ Prueba bloque 2', 'ZZZ detalle');
      return { a, push, correo, respuestas,
        correos: correo.estado.correos.map(c => c.cuerpo.to.replace('@zzz.test', '')),
        pushes: push.estado.pushes.map(p => p.endpoint.replace('https://push.zzz.test/', '')) };
    };
    // Producción: las cuatro claves en el entorno (es el entorno por defecto del arnés) y Auth
    // rechaza el token de un usuario cuando quien pregunta lleva la clave secreta nueva.
    const PRODUCCION = { sesionConClaveSecreta: 'rechaza' };
    const ESPERADO = { admin: { correos: ['res1', 'res2'], pushes: ['res1', 'res2-a', 'res2-b'] }, res1: { correos: ['res2'], pushes: ['res2-a', 'res2-b'] } };

    for(const usuario of ['admin', 'res1']){
      // 1) La lógica del 4-dic: la app manda lo correcto (clave pública en apikey y el token de la sesión)…
      const antes = await avisar(usuario, { ...PRODUCCION, alterar: comoEl4Dic });
      igual(antes.a.enviadas.map(e => e.cabeceras.apikey + ' / ' + e.cabeceras.Authorization), [CLAVE_PUBLICA + ' / Bearer ' + TOKEN[usuario], CLAVE_PUBLICA + ' / Bearer ' + TOKEN[usuario]], usuario + ', 4-dic: cabeceras que mandó la app');
      // …y las dos funciones responden 401, con los mismos mensajes que se vieron en la consola del navegador
      igual(antes.respuestas.map(r => r.estado + ' ' + r.cuerpo.error), ['401 No autorizado', '401 No autorizado'], usuario + ', 4-dic: respuestas');
      igual(antes.a.errores, ['Error notificando por email: No autorizado', 'Error notificando por push: No autorizado'], usuario + ', 4-dic: consola de la app');
      igual([antes.correos, antes.pushes], [[], []], usuario + ', 4-dic: no salió ningún correo ni push');
      // El porqué: aquella lógica preguntó a Auth por la sesión una sola vez, y con la clave secreta nueva
      igual([antes.correo.estado.getUser, antes.push.estado.getUser], [[{ token: TOKEN[usuario], conClave: CLAVE_NUEVA }], [{ token: TOKEN[usuario], conClave: CLAVE_NUEVA }]], usuario + ', 4-dic: con qué se preguntó por la sesión');

      // 2) La lógica de ahora, en el mismo escenario y con la misma llamada: el aviso sale
      const ahora = await avisar(usuario, PRODUCCION);
      igual(ahora.respuestas.map(r => r.estado + ' ' + r.cuerpo.ok), ['200 true', '200 true'], usuario + ', ahora: respuestas');
      igual(ahora.a.errores, [], usuario + ', ahora: la app no anota ningún error');
      igual([ahora.correos, ahora.pushes], [ESPERADO[usuario].correos, ESPERADO[usuario].pushes], usuario + ', ahora: quién recibe el correo y el push');
      // La sesión se pregunta a Auth con las mismas dos cabeceras que mandó la app
      igual([ahora.correo.estado.getUser[0], ahora.push.estado.getUser[0]], [{ token: TOKEN[usuario], conClave: CLAVE_PUBLICA }, { token: TOKEN[usuario], conClave: CLAVE_PUBLICA }], usuario + ', ahora: con qué se pregunta por la sesión');
      // y las tablas se leen con la clave de servicio de siempre, nunca con la pública
      igual([...new Set(ahora.push.estado.lecturas.concat(ahora.correo.estado.lecturas).map(l => l.conClave))], [CLAVE_ANTIGUA], usuario + ', ahora: clave de las lecturas');
    }
    // Solo el admin global recibe el diagnóstico temporal, que dice lo que pasa con cada clave sin ningún valor
    const admin = await avisar('admin', PRODUCCION), residente = await avisar('res1', PRODUCCION);
    for(const r of admin.respuestas) igual(r.cuerpo.diagnostico_sesion, { validada_con: 'clave_publica', clave_de_servicio: 'antigua', sesion_con_clave_antigua: 'ok', sesion_con_clave_nueva: 'auth 401' }, 'admin: diagnóstico');
    for(const r of residente.respuestas) assert(!('diagnostico_sesion' in r.cuerpo), 'el residente no recibe diagnóstico: ' + JSON.stringify(r.cuerpo));

    // Por qué las pruebas del 3-dic no lo vieron: con un Auth que aceptara el token de un usuario
    // junto a la clave secreta (lo que suponía el doble de entonces), la lógica del 4-dic funciona.
    const supuesto = await avisar('admin', { sesionConClaveSecreta: 'acepta', alterar: comoEl4Dic });
    igual([supuesto.respuestas.map(r => r.estado), supuesto.a.errores], [[200, 200], []], 'la lógica del 4-dic con el Auth que se suponía');
    // La de ahora vale en los dos casos, y también cuando Supabase retire las claves antiguas
    for(const [que, opciones] of [['Auth que acepta', { sesionConClaveSecreta: 'acepta' }], ['claves antiguas retiradas', { ...PRODUCCION, clavesValidas: [CLAVE_NUEVA] }],
                                  ['entorno solo con las claves nuevas', { ...PRODUCCION, clavesValidas: [CLAVE_NUEVA], env: { SUPABASE_SERVICE_ROLE_KEY: undefined, SUPABASE_ANON_KEY: undefined } }]]){
      for(const usuario of ['admin', 'res1']){
        const r = await avisar(usuario, opciones);
        igual([r.respuestas.map(x => x.estado), r.a.errores, r.correos, r.pushes], [[200, 200], [], ESPERADO[usuario].correos, ESPERADO[usuario].pushes], que + ', ' + usuario);
      }
    }
  });

  resumen();
})();
