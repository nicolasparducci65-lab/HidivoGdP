// Edge Functions de avisos (enviar-push y notificar-observacion): quién puede llamarlas, a quién
// avisan y qué límites aplican. Ejecuta el index.ts COMPLETO de cada una (tests/lib/avisos.js),
// con el entorno como en PRODUCCIÓN (las cuatro claves, antiguas y nuevas) y, por defecto, con
// Auth rechazando el token de un usuario cuando el cliente lleva una clave secreta (el caso
// desfavorable: Supabase no dice qué hace y en producción no se ha visto), y comprueba que
//   1) sin credenciales, con la clave pública o con una sesión no válida responden 401 con su
//      motivo, sin leer ni enviar nada; la clave pública en Authorization sin sesión, que es lo
//      que manda una página anterior a la v67 y lo que recibieron las funciones el 4-dic-2026,
//      tiene motivo propio (app_desactualizada) y lo dice también en `error`;
//   2) con sesión solo pasan el admin global, el admin de la empresa gestora del proyecto, y el
//      fiscalizador y el residente de ESE proyecto (403 para los demás);
//   3) la sesión se valida como lo hace la propia app (clave pública + token), sin depender de
//      la clave de servicio;
//   4) los destinatarios los calcula la función: residentes del proyecto menos quien avisa;
//   5) otra función entra con la clave de servicio, que se valida preguntando a la base
//      (public.llamada_de_servicio), sin comparar cadenas: vale la antigua, la nueva y cualquiera
//      que la base acepte;
//   6) textos acotados, HTML escapado, enlaces solo a la app, y respuestas sin correos ni
//      direcciones de suscripción;
//   7) ni las claves ni los tokens salen en ninguna respuesta ni en la consola.
// Todo sintético (ZZZ).
//
//   node avisos-funciones.test.js
'use strict';
const { RUTA_INDEX, leer, scriptPrincipal, prueba, resumen, assert } = require('./lib/arnes');
const { rutaFuncion, ID, TOKEN, CLAVE_PUBLICA, CLAVE_ANONIMA, CLAVE_ANTIGUA, CLAVE_NUEVA, fixture, montarFuncion, deLaApp, deOtraFuncion, deLaAppAntigua, APP_DESACTUALIZADA, bloque } = require('./lib/avisos');

const FUNCIONES = ['enviar-push', 'notificar-observacion'];
const OTRA_SECRETA = 'zzz-otra-clave-secreta-con-nombre';
const DESCONOCIDA = 'zzz-clave-que-la-base-no-conoce-000';
// Con el prefijo de las claves publicables de Supabase, pero de otro proyecto: no está en el entorno
const PUBLICABLE_AJENA = 'sb_publishable_' + 'zzz-de-otro-proyecto-000';
function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

// Un pedido válido para cada función: si alguien que no debe pasara, algo se enviaría.
const PEDIDO = {
  'enviar-push': (extra = {}) => ({ proyectoId: ID.p1, usuarioIds: [ID.res1, ID.res2], titulo: '🔍 ZZZ título', cuerpo: 'ZZZ cuerpo — ZZZ Obra', url: '/HidivoGdP/', tag: 'observacion', ...extra }),
  'notificar-observacion': (extra = {}) => ({ proyectoId: ID.p1, tipo: 'observacion', titulo: 'ZZZ título', mensaje: 'ZZZ mensaje', numero: 7, autorId: null, ...extra })
};
const NO_PUEDE = { error: 'No autorizado: no puedes enviar avisos de este proyecto', motivo: 'sin_permiso_en_el_proyecto' };
const SIN_CLAVE = { error: 'La función no tiene una clave de servicio válida' };

// Todo lo que cualquier prueba haya recibido o visto en la consola: al final se revisa que nada lleve claves ni tokens.
const VISTO = [];
function montar(slug, opciones){ const f = montarFuncion(slug, opciones); VISTO.push(f.estado); return f; }
const nadaEnviado = (f, que) => { igual(f.estado.pushes.length, 0, que + ': push enviados'); igual(f.estado.correos.length, 0, que + ': correos enviados'); };
const tablasLeidas = f => [...new Set(f.estado.lecturas.map(l => l.tabla))].sort();
const clavesDeLectura = f => [...new Set(f.estado.lecturas.map(l => l.conClave))];
const destinos = f => f.slug === 'enviar-push' ? f.estado.pushes.map(p => p.endpoint.replace('https://push.zzz.test/', '')) : f.estado.correos.map(c => c.cuerpo.to.replace('@zzz.test', ''));
// El diagnóstico temporal va solo en las respuestas al admin: se quita para comparar el resto
const sinDiagnostico = cuerpo => { const { diagnostico_sesion: _d, ...resto } = cuerpo || {}; return resto; };

(async () => {
  console.log('avisos-funciones.test.js');

  await prueba('sin credenciales, con la clave pública, con la app anterior o con una sesión no válida: 401 con su motivo, sin leer ni enviar nada', async () => {
    const caducado = 'Bearer zzzsesion.tok-caducado.zzzfirma';
    const casos = [
      ['sin cabeceras', {}, { motivo: 'sin_credenciales' }],
      ['cabeceras vacías', { apikey: '', Authorization: 'Bearer ' }, { motivo: 'sin_credenciales' }],
      // La clave pública en Authorization y ninguna sesión: app desactualizada, venga como venga
      ['app anterior a la v67 (clave pública como Bearer)', deLaAppAntigua(), APP_DESACTUALIZADA],
      ['la clave pública en las dos cabeceras', { apikey: CLAVE_PUBLICA, Authorization: 'Bearer ' + CLAVE_PUBLICA }, APP_DESACTUALIZADA],
      ['la clave anónima antigua como Bearer', { Authorization: 'Bearer ' + CLAVE_ANONIMA }, APP_DESACTUALIZADA],
      ['la clave anónima antigua en las dos cabeceras', { apikey: CLAVE_ANONIMA, Authorization: 'Bearer ' + CLAVE_ANONIMA }, APP_DESACTUALIZADA],
      ['una clave publicable de otro proyecto como Bearer', { Authorization: 'Bearer ' + PUBLICABLE_AJENA }, APP_DESACTUALIZADA],
      // En apikey sola no es la llamada de ninguna versión de la app: clave no válida, como antes
      ['solo la clave pública en apikey', { apikey: CLAVE_PUBLICA }, { motivo: 'clave_no_valida' }],
      ['un Bearer cualquiera', { Authorization: 'Bearer zzz-cualquier-cosa-de-mas-de-veinte' }, { motivo: 'clave_no_valida' }],
      ['una clave que la base no reconoce', { apikey: DESCONOCIDA, Authorization: 'Bearer ' + DESCONOCIDA }, { motivo: 'clave_no_valida' }],
      ['clave pública y un token que no es de nadie', { apikey: CLAVE_PUBLICA, Authorization: caducado }, { motivo: 'sesion_no_valida', detalle: 'auth 403 bad_jwt' }],
      ['un token que no es de nadie, sin apikey', { Authorization: caducado }, { motivo: 'sesion_no_valida', detalle: 'auth 403 bad_jwt' }]
    ];
    for(const slug of FUNCIONES) for(const [que, cabeceras, esperado] of casos){
      const f = montar(slug);
      const r = await f.invocar({ cabeceras, cuerpo: PEDIDO[slug]() });
      igual(r.status, 401, slug + ', ' + que + ': estado HTTP');
      igual(r.cuerpo, { error: 'No autorizado', ...esperado }, slug + ', ' + que + ': cuerpo');
      igual(f.estado.lecturas, [], slug + ', ' + que + ': ninguna lectura de tablas');
      nadaEnviado(f, slug + ', ' + que);
    }
    // Si Auth no responde, tampoco se entra: 401 y queda dicho
    for(const slug of FUNCIONES){
      const f = montar(slug, { authCaido: true });
      const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO[slug]() });
      igual([r.status, r.cuerpo], [401, { error: 'No autorizado', motivo: 'sesion_no_valida', detalle: 'auth no respondió' }], slug + ', Auth caído');
      nadaEnviado(f, slug + ', Auth caído');
    }
  });

  await prueba('app desactualizada, lo que recibieron las funciones el 4-dic-2026: 401 que lo dice en `error` y en `motivo`, sin preguntar a Auth; es solo el nombre de un rechazo', async () => {
    const sinClavesPublicas = { SUPABASE_PUBLISHABLE_KEYS: undefined, SUPABASE_ANON_KEY: undefined };
    for(const slug of FUNCIONES){
      const f = montar(slug);
      const r = await f.invocar({ cabeceras: deLaAppAntigua(), cuerpo: PEDIDO[slug]() });
      igual([r.status, r.cuerpo], [401, APP_DESACTUALIZADA], slug + ': respuesta');
      assert(/^App desactualizada: .*Recárgala/.test(r.cuerpo.error), slug + ': `error` es lo único que la página antigua escribe en su consola, y dice qué hacer');
      // Lo mismo que quedó en los registros de Supabase: ninguna pregunta a Auth y dos a la base
      // (la clave propia de la función, que vale, y la clave pública recibida, que no es de servicio)
      igual(f.estado.getUser, [], slug + ': no se pregunta a Auth');
      igual(f.estado.rpc, [{ nombre: 'llamada_de_servicio', conClave: CLAVE_ANTIGUA }, { nombre: 'llamada_de_servicio', conClave: CLAVE_PUBLICA }], slug + ': preguntas a la base');
      igual(f.estado.lecturas, [], slug + ': ninguna lectura de tablas');
      nadaEnviado(f, slug);
      // Basta el prefijo de las claves publicables, aunque el entorno no tenga ninguna clave pública…
      const porPrefijo = await montar(slug, { env: sinClavesPublicas }).invocar({ cabeceras: { Authorization: 'Bearer ' + PUBLICABLE_AJENA }, cuerpo: PEDIDO[slug]() });
      igual([porPrefijo.status, porPrefijo.cuerpo], [401, APP_DESACTUALIZADA], slug + ': por el prefijo');
      // …y sin prefijo ni entorno no hay cómo saber que es una clave pública: clave no válida
      const sinSaberlo = await montar(slug, { env: sinClavesPublicas }).invocar({ cabeceras: deLaAppAntigua(), cuerpo: PEDIDO[slug]() });
      igual([sinSaberlo.status, sinSaberlo.cuerpo], [401, { error: 'No autorizado', motivo: 'clave_no_valida' }], slug + ': sin prefijo ni entorno');
      // No da ni quita acceso. La app de hoy entra aunque la clave pública venga también en apikey;
      igual((await montar(slug).invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO[slug]() })).status, 200, slug + ': la app de hoy');
      // otra función entra con su clave de servicio en apikey aunque en Authorization venga la pública;
      const deServicio = slug === 'enviar-push' ? { usuarioIds: [ID.res1], titulo: 'ZZZ' } : PEDIDO[slug]();
      igual((await montar(slug).invocar({ cabeceras: { apikey: CLAVE_ANTIGUA, Authorization: 'Bearer ' + CLAVE_PUBLICA }, cuerpo: deServicio })).status, 200, slug + ': clave de servicio en apikey y la pública en Authorization');
      // y un token que Auth no da por bueno sigue siendo una sesión no válida, con la clave pública en apikey o sin ella
      for(const cabeceras of [{ apikey: CLAVE_PUBLICA, Authorization: 'Bearer zzzsesion.tok-caducado.zzzfirma' }, { apikey: PUBLICABLE_AJENA, Authorization: 'Bearer zzzsesion.tok-caducado.zzzfirma' }, { Authorization: 'Bearer zzzsesion.tok-caducado.zzzfirma' }]){
        igual((await montar(slug).invocar({ cabeceras, cuerpo: PEDIDO[slug]() })).cuerpo.motivo, 'sesion_no_valida', slug + ': token caducado con apikey ' + (cabeceras.apikey ? cabeceras.apikey.slice(0, 14) : '(sin)'));
      }
    }
  });

  await prueba('con sesión: pasan el admin global, el admin de la empresa gestora, y el fiscalizador y el residente del proyecto; los demás, 403', async () => {
    for(const slug of FUNCIONES){
      for(const u of ['admin', 'adminEmp', 'fis', 'res1']){
        const f = montar(slug);
        const r = await f.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO[slug]() });
        igual(r.status, 200, slug + ', ' + u + ': estado HTTP (' + r.texto + ')');
        assert(r.cuerpo.ok === true && r.cuerpo.enviados >= 1, slug + ', ' + u + ': aviso enviado: ' + r.texto);
      }
      const fuera = ['vis', 'cli', 'sst', 'bod', 'fuera', 'adminEmpOtra', 'fisP2', 'res3', 'sinPerfil'];
      for(const u of fuera){
        const f = montar(slug);
        const r = await f.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO[slug]() });
        igual(r.status, 403, slug + ', ' + u + ': estado HTTP');
        igual(r.cuerpo, NO_PUEDE, slug + ', ' + u + ': cuerpo');
        nadaEnviado(f, slug + ', ' + u);
        assert(tablasLeidas(f).every(t => ['perfiles', 'proyectos', 'empresas', 'proyecto_miembros'].includes(t)), slug + ', ' + u + ': solo se lee lo necesario para decidir: ' + tablasLeidas(f));
      }
      // El mismo usuario pasa en su proyecto y no en otro
      for(const [u, proyecto, estado] of [['fisP2', 'p2', 200], ['fis', 'p2', 403], ['res3', 'p1', 403], ['fis', 'pNoExiste', 403]]){
        const f = montar(slug);
        igual((await f.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO[slug]({ proyectoId: ID[proyecto] }) })).status, estado, slug + ', ' + u + ' en ' + proyecto);
      }
      // Admin de empresa: solo si su empresa es la gestora del proyecto y está activa
      for(const [que, cambiar] of [['empresa inactiva', fx => { fx.empresas[0].activa = false; }], ['empresa que no es gestora', fx => { fx.empresas[0].es_gestora = false; }],
                                   ['proyecto de otra empresa', fx => { fx.proyectos[0].empresa_id = ID.eOtra; }], ['proyecto sin empresa', fx => { fx.proyectos[0].empresa_id = null; }]]){
        const fx = fixture(); cambiar(fx);
        const f = montar(slug, { fx });
        igual((await f.invocar({ cabeceras: deLaApp('adminEmp'), cuerpo: PEDIDO[slug]() })).status, 403, slug + ', admin de empresa con ' + que);
      }
      // Dos filas de membresía del mismo usuario: basta con que una sea de un rol que avisa
      const fxDoble = fixture();
      fxDoble.proyecto_miembros.push({ id: 'zzz-doble', proyecto_id: ID.p1, usuario_id: ID.vis, rol: 'fiscalizador' });
      igual((await montar(slug, { fx: fxDoble }).invocar({ cabeceras: deLaApp('vis'), cuerpo: PEDIDO[slug]() })).status, 200, slug + ', dos membresías');
    }
  });

  await prueba('la sesión se valida como lo hace la app, con la clave pública y el token; la clave de servicio, solo como último recurso', async () => {
    for(const slug of FUNCIONES){
      const cuerpo = PEDIDO[slug]();
      const soloToken = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN.fis };
      const conQue = f => f.estado.getUser.map(g => g.conClave);
      // Lo normal: la clave pública que mandó la app en apikey. Una sola pregunta a Auth.
      let f = montar(slug);
      let r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo });
      igual([r.status, f.estado.getUser], [200, [{ token: TOKEN.fis, conClave: CLAVE_PUBLICA }]], slug + ': con la apikey de la app');
      // Sin apikey en la petición: la pública del entorno
      f = montar(slug); r = await f.invocar({ cabeceras: soloToken, cuerpo });
      igual([r.status, conQue(f)], [200, [CLAVE_PUBLICA]], slug + ': sin apikey, con la pública del entorno');
      // Una apikey que no es de este proyecto: Auth la rechaza y se pregunta con la del entorno
      f = montar(slug); r = await f.invocar({ cabeceras: { ...soloToken, apikey: 'zzz-clave-publica-de-otro-proyecto' }, cuerpo });
      igual([r.status, conQue(f)], [200, ['zzz-clave-publica-de-otro-proyecto', CLAVE_PUBLICA]], slug + ': apikey ajena');
      // Entorno sin la clave pública nueva: la anónima antigua
      f = montar(slug, { env: { SUPABASE_PUBLISHABLE_KEYS: undefined } }); r = await f.invocar({ cabeceras: soloToken, cuerpo });
      igual([r.status, conQue(f)], [200, [CLAVE_ANONIMA]], slug + ': con la anónima antigua');
      for(const valor of ['zzz', '{}', '[]', '{"default":42}']){
        f = montar(slug, { env: { SUPABASE_PUBLISHABLE_KEYS: valor } }); r = await f.invocar({ cabeceras: soloToken, cuerpo });
        igual([r.status, conQue(f)], [200, [CLAVE_ANONIMA]], slug + ': SUPABASE_PUBLISHABLE_KEYS = ' + valor);
      }
      // Sin ninguna clave pública, ni en la petición ni en el entorno: último recurso, el cliente de servicio
      f = montar(slug, { env: { SUPABASE_PUBLISHABLE_KEYS: undefined, SUPABASE_ANON_KEY: undefined } }); r = await f.invocar({ cabeceras: soloToken, cuerpo });
      igual([r.status, conQue(f)], [200, [CLAVE_ANTIGUA]], slug + ': último recurso');
      // Las tablas nunca se leen con una clave pública: siempre con la de servicio
      for(const cabeceras of [deLaApp('fis'), deLaApp('admin'), soloToken]){
        f = montar(slug); await f.invocar({ cabeceras, cuerpo });
        igual(clavesDeLectura(f), [CLAVE_ANTIGUA], slug + ': clave de las lecturas');
      }
    }
  });

  await prueba('rechace o acepte Auth el token de un usuario cuando el cliente lleva una clave secreta (Supabase no lo dice), el admin, el residente y el fiscalizador entran', async () => {
    const escenarios = [
      ['producción hoy: las cuatro claves', {}],
      ['las claves de servicio antiguas ya no valen', { clavesValidas: [CLAVE_NUEVA] }],
      ['entorno solo con las claves nuevas', { clavesValidas: [CLAVE_NUEVA], env: { SUPABASE_SERVICE_ROLE_KEY: undefined, SUPABASE_ANON_KEY: undefined } }]
    ];
    for(const slug of FUNCIONES) for(const sesionConClaveSecreta of ['rechaza', 'acepta']) for(const [que, opciones] of escenarios) for(const u of ['admin', 'res1', 'fis']){
      const f = montar(slug, { ...opciones, sesionConClaveSecreta });
      const r = await f.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO[slug]() });
      const donde = slug + ', ' + que + ', Auth ' + sesionConClaveSecreta + ', ' + u;
      igual(r.status, 200, donde + ': estado HTTP (' + r.texto + ')');
      assert(r.cuerpo.ok === true && r.cuerpo.enviados >= 1, donde + ': aviso enviado: ' + r.texto);
    }
  });

  await prueba('diagnóstico temporal: solo en las respuestas al admin global, con estados y sin ningún valor', async () => {
    for(const slug of FUNCIONES){
      const diag = async (u, opciones) => (await montar(slug, opciones).invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO[slug]() })).cuerpo.diagnostico_sesion;
      igual(await diag('admin'), { validada_con: 'clave_publica', clave_de_servicio: 'antigua', sesion_con_clave_antigua: 'ok', sesion_con_clave_nueva: 'auth 401' }, slug + ': si Auth rechaza sesión + clave secreta');
      igual(await diag('admin', { sesionConClaveSecreta: 'acepta' }), { validada_con: 'clave_publica', clave_de_servicio: 'antigua', sesion_con_clave_antigua: 'ok', sesion_con_clave_nueva: 'ok' }, slug + ': si la acepta');
      igual(await diag('admin', { env: { SUPABASE_SECRET_KEYS: undefined } }), { validada_con: 'clave_publica', clave_de_servicio: 'antigua', sesion_con_clave_antigua: 'ok' }, slug + ': sin clave secreta nueva en el entorno');
      igual(await diag('admin', { clavesValidas: [CLAVE_NUEVA] }), { validada_con: 'clave_publica', clave_de_servicio: 'nueva', sesion_con_clave_antigua: 'auth 401', sesion_con_clave_nueva: 'auth 401' }, slug + ': con las antiguas retiradas');
      // Sin ninguna clave pública (ni en la petición ni en el entorno) la sesión se valida con el cliente de servicio, y el diagnóstico lo dice
      const sinPublicas = await montar(slug, { env: { SUPABASE_PUBLISHABLE_KEYS: undefined, SUPABASE_ANON_KEY: undefined } }).invocar({ cabeceras: { Authorization: 'Bearer ' + TOKEN.admin }, cuerpo: PEDIDO[slug]() });
      igual(sinPublicas.cuerpo.diagnostico_sesion, { validada_con: 'clave_de_servicio', clave_de_servicio: 'antigua', sesion_con_clave_antigua: 'ok', sesion_con_clave_nueva: 'auth 401' }, slug + ': validada con el cliente de servicio');
      for(const u of ['fis', 'res1', 'adminEmp']) igual(await diag(u), undefined, slug + ', ' + u + ': sin diagnóstico');
      const servicio = await montar(slug).invocar({ cabeceras: deOtraFuncion(), cuerpo: slug === 'enviar-push' ? { usuarioIds: [ID.res1], titulo: 'ZZZ' } : PEDIDO[slug]() });
      igual([servicio.status, 'diagnostico_sesion' in servicio.cuerpo], [200, false], slug + ': a otra función, sin diagnóstico');
      // Está en todas las respuestas 200 del admin, también en las que no envían nada
      const sinDest = await montar(slug).invocar({ cabeceras: deLaApp('admin'), cuerpo: PEDIDO[slug]({ proyectoId: ID.p3 }) });
      assert(sinDest.status === 200 && sinDest.cuerpo.enviados === 0 && sinDest.cuerpo.diagnostico_sesion.validada_con === 'clave_publica', slug + ': en la respuesta sin destinatarios: ' + sinDest.texto);
    }
  });

  await prueba('enviar-push con sesión: avisa a los residentes de ESE proyecto menos quien avisa; la lista que mande la app no cuenta', async () => {
    const f = montar('enviar-push');
    const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['enviar-push']({ usuarioIds: [ID.res3, ID.admin, ID.fis] }) });
    igual(r.cuerpo, { ok: true, enviados: 3, total: 3, errores: [], limpiadas: 0 }, 'respuesta');
    igual(destinos(f), ['res1', 'res2-a', 'res2-b'], 'suscripciones avisadas');
    igual(f.estado.pushes[0].aviso, { titulo: '🔍 ZZZ título', cuerpo: 'ZZZ cuerpo — ZZZ Obra', url: '/HidivoGdP/', tag: 'observacion' }, 'aviso');
    igual(f.estado.pushes[0].claves, { p256dh: 'zzz-p256dh', auth: 'zzz-auth' }, 'claves de la suscripción');
    igual(f.estado.vapid, ['mailto:notificaciones@hidivo.com', 'zzz-vapid-publica', 'zzz-vapid-privada'], 'VAPID');
    for(const [u, proyecto, esperados] of [['res1', 'p1', ['res2-a', 'res2-b']], ['admin', 'p2', ['res3']], ['adminEmp', 'p1', ['res1', 'res2-a', 'res2-b']]]){
      const g = montar('enviar-push');
      await g.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO['enviar-push']({ proyectoId: ID[proyecto], usuarioIds: [ID.fis] }) });
      igual(destinos(g), esperados, u + ' en ' + proyecto);
    }
    // El único residente es quien avisa, o el proyecto no tiene residentes: no hay a quién avisar
    for(const [u, proyecto] of [['res3', 'p2'], ['fis', 'p3']]){
      const g = montar('enviar-push');
      const rg = await g.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO['enviar-push']({ proyectoId: ID[proyecto] }) });
      igual([rg.status, rg.cuerpo], [200, { ok: true, mensaje: 'Sin destinatarios', enviados: 0 }], u + ' en ' + proyecto);
      assert(!tablasLeidas(g).includes('push_subscripciones'), u + ' en ' + proyecto + ': ni se leen las suscripciones');
    }
    // Residentes sin suscripción
    const fx = fixture(); fx.push_subscripciones = fx.push_subscripciones.filter(s => s.usuario_id === ID.admin);
    const h = montar('enviar-push', { fx });
    igual((await h.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['enviar-push']() })).cuerpo, { ok: true, mensaje: 'Sin suscripciones activas para estos usuarios', enviados: 0 }, 'sin suscripciones');
  });

  await prueba('enviar-push desde otra función: con la clave de servicio avisa a los usuarios que se le pidan', async () => {
    const pedido = { usuarioIds: [ID.admin], titulo: '🌅 Resumen de cartera — ZZZ', cuerpo: 'ZZZ primera línea', url: '/HidivoGdP/', tag: 'resumen_cartera' };
    for(const [que, cabeceras] of [['apikey y Bearer', deOtraFuncion()], ['solo apikey', { apikey: CLAVE_ANTIGUA }], ['solo Bearer', { Authorization: 'Bearer ' + CLAVE_ANTIGUA }], ['la clave nueva', deOtraFuncion(CLAVE_NUEVA)]]){
      const f = montar('enviar-push');
      const r = await f.invocar({ cabeceras, cuerpo: pedido });
      igual([r.status, r.cuerpo], [200, { ok: true, enviados: 1, total: 1, errores: [], limpiadas: 0 }], que + ': respuesta');
      igual(destinos(f), ['admin'], que + ': suscripción avisada');
      igual(f.estado.pushes[0].aviso, { titulo: pedido.titulo, cuerpo: pedido.cuerpo, url: '/HidivoGdP/', tag: 'resumen_cartera' }, que + ': aviso');
    }
    const f = montar('enviar-push');
    await f.invocar({ cabeceras: deOtraFuncion(), cuerpo: pedido });
    igual(f.estado.getUser, [], 'con la misma clave en las dos cabeceras no se consulta ninguna sesión');
    igual(f.estado.rpc, [{ nombre: 'llamada_de_servicio', conClave: CLAVE_ANTIGUA }, { nombre: 'llamada_de_servicio', conClave: CLAVE_ANTIGUA }], 'dos preguntas a la base: la clave propia y la presentada');
    // La lista se limpia: solo identificadores válidos, sin repetir
    const g = montar('enviar-push');
    await g.invocar({ cabeceras: deOtraFuncion(), cuerpo: { ...pedido, usuarioIds: [ID.admin, 'zzz', 42, null, ID.admin, { id: ID.fis }, ID.res1] } });
    igual(destinos(g), ['res1', 'admin'], 'identificadores válidos');
    for(const [que, usuarioIds] of [['sin lista', undefined], ['lista vacía', []], ['no es una lista', ID.admin], ['nada válido', ['zzz', 42]]]){
      const h = montar('enviar-push');
      const r = await h.invocar({ cabeceras: deOtraFuncion(), cuerpo: { ...pedido, usuarioIds } });
      igual([r.status, r.cuerpo], [400, { error: 'usuarioIds (array) y titulo son obligatorios' }], que);
      nadaEnviado(h, que);
    }
    const muchos = Array.from({ length: 501 }, (_, i) => '00000000-0000-4000-8000-' + String(900000 + i).padStart(12, '0'));
    const m = await montar('enviar-push').invocar({ cabeceras: deOtraFuncion(), cuerpo: { ...pedido, usuarioIds: muchos } });
    igual([m.status, m.cuerpo], [400, { error: 'Demasiados destinatarios (máximo 500)' }], '501 destinatarios');
  });

  await prueba('enviar-push: título y cuerpo acotados, etiqueta de lista cerrada y enlace solo a pantallas de la app', async () => {
    const aviso = async extra => { const f = montar('enviar-push'); const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['enviar-push'](extra) }); igual(r.status, 200, 'estado HTTP con ' + JSON.stringify(extra).slice(0, 60)); return f.estado.pushes[0].aviso; };
    const largo = await aviso({ titulo: 'T'.repeat(300), cuerpo: 'C'.repeat(1000) });
    igual([largo.titulo.length, largo.titulo.endsWith('…'), largo.cuerpo.length, largo.cuerpo.endsWith('…')], [120, true, 300, true], 'recorte');
    igual((await aviso({ titulo: 'T'.repeat(120), cuerpo: 'C'.repeat(300) })).titulo, 'T'.repeat(120), 'en el límite no se recorta');
    const emojis = await aviso({ titulo: '🔍'.repeat(200) });
    igual([Array.from(emojis.titulo).length, emojis.titulo.startsWith('🔍'.repeat(119)), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojis.titulo)], [120, true, false], 'recorte sin partir un emoji');
    igual(await aviso({ titulo: '  ZZZ\u0000uno\ndos\tfin\u007F ', cuerpo: 'a\r\nb' }), { titulo: 'ZZZ uno dos fin', cuerpo: 'a  b', url: '/HidivoGdP/', tag: 'observacion' }, 'sin caracteres de control');
    igual((await aviso({ cuerpo: undefined })).cuerpo, '', 'sin cuerpo');
    igual((await aviso({ cuerpo: 42 })).cuerpo, '42', 'cuerpo numérico');
    for(const tag of ['observacion', 'solicitud', 'planilla', 'libro', 'resumen_cartera']) igual((await aviso({ tag })).tag, tag, 'etiqueta ' + tag);
    for(const tag of ['otra', '', null, 42, ['libro'], 'Libro', 'constructor']) assert(!('tag' in await aviso({ tag })), 'etiqueta descartada: ' + JSON.stringify(tag));
    for(const url of ['https://evil.zzz.test/HidivoGdP/', 'https://nicolasparducci65-lab.github.io/HidivoGdP/', '//evil.zzz.test/HidivoGdP/', '\\\\evil.zzz.test\\HidivoGdP\\', 'javascript:alert(1)',
                      'data:text/html,zzz', '/', '/otra/', '/HidivoGdP', '/HidivoGdP/../otra/', 'otra.html', '', null, 42, {}, 'http://[']){
      igual((await aviso({ url })).url, '/HidivoGdP/', 'enlace ' + JSON.stringify(url));
    }
    for(const [url, esperada] of [['/HidivoGdP/', '/HidivoGdP/'], ['/HidivoGdP/index.html?proyecto=zzz#obs', '/HidivoGdP/index.html?proyecto=zzz#obs'], ['/HidivoGdP/a/../index.html', '/HidivoGdP/index.html']]){
      igual((await aviso({ url })).url, esperada, 'enlace ' + url);
    }
  });

  await prueba('pedidos mal formados: 400 sin enviar nada; GET no se admite y OPTIONS responde sin tocar la base', async () => {
    for(const slug of FUNCIONES){
      const malos = [['sin título', PEDIDO[slug]({ titulo: '' })], ['título en blanco', PEDIDO[slug]({ titulo: '   ' })], ['título que no es texto', PEDIDO[slug]({ titulo: { a: 1 } })],
                     ['sin proyecto', PEDIDO[slug]({ proyectoId: undefined })], ['proyecto que no es un identificador', PEDIDO[slug]({ proyectoId: 'zzz-p1' })], ['proyecto numérico', PEDIDO[slug]({ proyectoId: 42 })]];
      for(const [que, cuerpo] of malos){
        const f = montar(slug);
        const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo });
        igual([r.status, r.cuerpo], [400, { error: 'proyectoId y titulo son obligatorios' }], slug + ', ' + que);
        nadaEnviado(f, slug + ', ' + que);
      }
      for(const [que, crudo] of [['texto suelto', 'zzz'], ['vacío', ''], ['una lista', '[1,2]'], ['null', 'null'], ['un número', '42']]){
        const f = montar(slug);
        const r = await f.invocar({ cabeceras: deLaApp('fis'), crudo });
        igual([r.status, r.cuerpo], [400, { error: 'El cuerpo debe ser un objeto JSON' }], slug + ', cuerpo ' + que);
        nadaEnviado(f, slug + ', cuerpo ' + que);
      }
      // Quien no está autorizado recibe 401 aunque el cuerpo esté mal
      igual((await montar(slug).invocar({ cabeceras: deLaAppAntigua(), crudo: 'zzz' })).status, 401, slug + ': 401 antes que 400');
      // Un identificador con espacios alrededor se acepta
      igual((await montar(slug).invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO[slug]({ proyectoId: '  ' + ID.p1 + ' ' }) })).status, 200, slug + ': identificador con espacios');
      const g = montar(slug);
      const get = await g.invocar({ cabeceras: deLaApp('fis'), metodo: 'GET' });
      igual([get.status, get.cuerpo], [405, { error: 'Método no permitido' }], slug + ': GET');
      const op = await g.invocar({ metodo: 'OPTIONS' });
      igual([op.status, op.texto], [200, 'ok'], slug + ': OPTIONS');
      assert(/apikey/.test(op.cabeceras['access-control-allow-headers']) && /authorization/.test(op.cabeceras['access-control-allow-headers']), slug + ': la app puede mandar apikey y authorization');
      igual([g.estado.clientes.length, g.estado.rpc.length], [0, 0], slug + ': GET y OPTIONS no crean clientes ni preguntan a la base');
    }
  });

  await prueba('enviar-push: una suscripción muerta se borra, un fallo se cuenta, y la respuesta no lleva direcciones', async () => {
    const fx = fixture();
    const f = montar('enviar-push', { fx, pushFalla: e => e.endsWith('/res2-a') ? 410 : e.endsWith('/res2-b') ? 500 : null });
    const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['enviar-push']() });
    igual(r.cuerpo, { ok: true, enviados: 1, total: 3, errores: ['HTTP 500'], limpiadas: 1 }, 'respuesta');
    igual(fx.push_subscripciones.map(s => s.endpoint.replace('https://push.zzz.test/', '')), ['res1', 'res2-b', 'res3', 'fis', 'admin'], 'suscripciones que quedan');
    igual(f.estado.borrados, [{ tabla: 'push_subscripciones', conClave: CLAVE_ANTIGUA }], 'un solo borrado');
    assert(!/push\.zzz\.test|zzz-p256dh|zzz-auth/.test(r.texto), 'la respuesta no lleva direcciones ni claves de suscripción: ' + r.texto);
    const g = montar('enviar-push', { pushFalla: e => e.endsWith('/res1') ? 404 : 0 });
    const rg = await g.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['enviar-push']() });
    igual(rg.cuerpo, { ok: true, enviados: 0, total: 3, errores: ['sin respuesta del servicio de push', 'sin respuesta del servicio de push'], limpiadas: 1 }, 'sin código de respuesta');
    const h = montar('enviar-push', { env: { VAPID_PRIVATE_KEY: undefined } });
    const rh = await h.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['enviar-push']() });
    igual([rh.status, rh.cuerpo], [500, { error: 'Claves VAPID no configuradas' }], 'sin claves VAPID');
  });

  await prueba('notificar-observacion: el correo va a los residentes del proyecto menos quien avisa; el autorId de la app ya no se lee', async () => {
    const f = montar('notificar-observacion');
    const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ tipo: 'solicitud', numero: 4, autorId: ID.res1 }) });
    igual(r.cuerpo, { ok: true, enviados: 2, total: 2, errores: [] }, 'respuesta');
    igual(destinos(f), ['res1', 'res2'], 'destinatarios: el autorId del cuerpo no quita a nadie');
    const c = f.estado.correos[0];
    igual([c.url, c.cabeceras.Authorization, c.cuerpo.from, c.cuerpo.subject], ['https://api.resend.com/emails', 'Bearer zzz-resend', 'HIDIVO <notificaciones@hidivo.com>', '📋 Solicitud N°4 — ZZZ título'], 'envío a Resend');
    assert(c.cuerpo.html.includes('Hola ZZZ res1, hay una actualización en una solicitud del proyecto:') && c.cuerpo.html.includes('ZZZ Obra') && c.cuerpo.html.includes('ZZZ mensaje') && c.cuerpo.html.includes('Revisar Solicitudes'), 'contenido del correo');
    // Un residente que avisa no se escribe a sí mismo, mande el autorId que mande
    const g = montar('notificar-observacion');
    await g.invocar({ cabeceras: deLaApp('res1'), cuerpo: PEDIDO['notificar-observacion']({ autorId: ID.res2 }) });
    igual(destinos(g), ['res2'], 'residente que avisa');
    // Otra función sí puede indicar un autor
    const h = montar('notificar-observacion');
    await h.invocar({ cabeceras: deOtraFuncion(), cuerpo: PEDIDO['notificar-observacion']({ autorId: ID.res1 }) });
    igual(destinos(h), ['res2'], 'con clave de servicio y autorId');
    const i = montar('notificar-observacion');
    await i.invocar({ cabeceras: deOtraFuncion(), cuerpo: PEDIDO['notificar-observacion']() });
    igual(destinos(i), ['res1', 'res2'], 'con clave de servicio y sin autor');
    // Asunto y textos de cada tipo; sin número no hay «N°»
    const asuntos = {};
    for(const tipo of ['observacion', 'solicitud', 'planilla', 'libro']){
      const t = montar('notificar-observacion');
      await t.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ tipo, numero: tipo === 'planilla' ? null : 7 }) });
      asuntos[tipo] = t.estado.correos[0].cuerpo.subject;
    }
    igual(asuntos, { observacion: '🔍 Observación N°7 — ZZZ título', solicitud: '📋 Solicitud N°7 — ZZZ título', planilla: '📊 Planilla ZZZ título', libro: '📖 Libro de Obra — Registro N°7 — ZZZ título' }, 'asuntos');
  });

  await prueba('notificar-observacion: todo lo que llega se escapa en el HTML; el único enlace del correo es el botón', async () => {
    const fx = fixture();
    fx.proyectos[0].nombre = 'ZZZ <b>Obra</b> & Cía';
    fx.perfiles.find(p => p.id === ID.res1).nombre = '<i>ZZZ</i> "Uno"';
    const f = montar('notificar-observacion', { fx });
    const titulo = '<img src=x onerror=alert(1)>ZZZ & "comillas" \'simples\'';
    const mensaje = 'Entra en <a href="https://evil.zzz.test/">este enlace</a>\nsegunda línea <script>alert(1)</script>';
    const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ titulo, mensaje, numero: '<b>9</b>' }) });
    igual(r.cuerpo.enviados, 2, 'enviados');
    const html = f.estado.correos[0].cuerpo.html;
    assert(!/<img|<script|<i>|<b>|onerror=alert\(1\)>/.test(html), 'ninguna etiqueta de fuera llega viva al HTML');
    igual((html.match(/<a /g) || []).length, 1, 'un solo enlace');
    assert(html.includes('<a href="https://nicolasparducci65-lab.github.io/HidivoGdP/"') && !html.includes('href="https://evil'), 'y es el botón de la app');
    for(const trozo of ['&lt;img src=x onerror=alert(1)&gt;ZZZ &amp; &quot;comillas&quot; &#39;simples&#39;', 'Entra en &lt;a href=&quot;https://evil.zzz.test/&quot;&gt;este enlace&lt;/a&gt;\nsegunda línea &lt;script&gt;alert(1)&lt;/script&gt;',
                         'ZZZ &lt;b&gt;Obra&lt;/b&gt; &amp; Cía', 'Hola &lt;i&gt;ZZZ&lt;/i&gt; &quot;Uno&quot;,', 'N°&lt;b&gt;9&lt;/b&gt; — ']){
      assert(html.includes(trozo), 'el HTML lleva escapado: ' + trozo);
    }
    // El asunto es texto, no HTML: va tal cual, en una sola línea
    igual(f.estado.correos[0].cuerpo.subject, '🔍 Observación N°<b>9</b> — ' + titulo, 'asunto');
    const g = montar('notificar-observacion');
    await g.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ titulo: 'ZZZ\r\nBcc: zzz@zzz.test\u0000 fin', mensaje: 'M'.repeat(5000), numero: '1234567890123456789012345' }) });
    const c = g.estado.correos[0].cuerpo;
    assert(!/[\r\n\u0000]/.test(c.subject) && c.subject.startsWith('🔍 Observación N°1234567890123456789… — ZZZ  Bcc: zzz@zzz.test  fin'), 'asunto en una línea y con el número recortado: ' + JSON.stringify(c.subject));
    const parrafo = /white-space:pre-line;">([^<]*)<\/p>/.exec(c.html)[1];
    igual([parrafo.length, parrafo, parrafo.endsWith('…')], [1000, 'M'.repeat(999) + '…', true], 'mensaje recortado a 1.000 caracteres');
    const titulo200 = montar('notificar-observacion');
    await titulo200.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ titulo: 'T'.repeat(400), numero: null }) });
    igual(titulo200.estado.correos[0].cuerpo.subject, '🔍 Observación ' + 'T'.repeat(149) + '…', 'título recortado a 150 caracteres');
    assert(titulo200.estado.correos[0].cuerpo.html.includes('>' + 'T'.repeat(149) + '…</p>'), 'y así va también en el correo');
    const asuntoLargo = montar('notificar-observacion');
    await asuntoLargo.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ tipo: 'libro', titulo: 'T'.repeat(150), numero: 'N'.repeat(20) }) });
    igual([Array.from(asuntoLargo.estado.correos[0].cuerpo.subject).length, asuntoLargo.estado.correos[0].cuerpo.subject.endsWith('…')], [200, true], 'asunto recortado a 200 caracteres');
    // Sin mensaje no hay párrafo de mensaje
    const sin = montar('notificar-observacion');
    await sin.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ mensaje: '' }) });
    assert(!sin.estado.correos[0].cuerpo.html.includes('white-space:pre-line'), 'sin mensaje');
  });

  await prueba('notificar-observacion: tipo de lista cerrada, fallos de Resend sin direcciones y respuestas sin destinatarios', async () => {
    for(const tipo of ['otro', '', undefined, null, 42, 'constructor', '__proto__', 'toString', 'Observacion', ['libro']]){
      const f = montar('notificar-observacion');
      const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']({ tipo }) });
      igual([r.status, r.cuerpo], [400, { error: 'tipo no válido' }], 'tipo ' + JSON.stringify(tipo));
      nadaEnviado(f, 'tipo ' + JSON.stringify(tipo));
    }
    const f = montar('notificar-observacion', { resendEstado: correo => correo === 'res2@zzz.test' ? 422 : 200 });
    const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']() });
    igual(r.cuerpo, { ok: true, enviados: 1, total: 2, errores: ['Resend 422'] }, 'un envío rechazado');
    assert(!/@zzz\.test/.test(r.texto), 'la respuesta no lleva direcciones de correo: ' + r.texto);
    const fx = fixture(); fx.perfiles.find(p => p.id === ID.res2).email = null;
    const g = montar('notificar-observacion', { fx });
    igual((await g.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']() })).cuerpo, { ok: true, enviados: 1, total: 2, errores: [] }, 'un residente sin correo');
    const casos = [['admin', 'pNoExiste', 200, { ok: true, mensaje: 'Proyecto no encontrado', enviados: 0 }], ['fis', 'p3', 200, { ok: true, mensaje: 'Sin residentes asignados', enviados: 0 }],
                   ['res3', 'p2', 200, { ok: true, mensaje: 'Sin destinatarios (autor es el unico residente)', enviados: 0 }], ['fis', 'pNoExiste', 403, NO_PUEDE]];
    for(const [u, proyecto, estado, cuerpo] of casos){
      const h = montar('notificar-observacion');
      const rh = await h.invocar({ cabeceras: deLaApp(u), cuerpo: PEDIDO['notificar-observacion']({ proyectoId: ID[proyecto] }) });
      igual([rh.status, sinDiagnostico(rh.cuerpo)], [estado, cuerpo], u + ' en ' + proyecto);
      nadaEnviado(h, u + ' en ' + proyecto);
    }
    const sinResend = montar('notificar-observacion', { env: { RESEND_API_KEY: undefined } });
    const rs = await sinResend.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO['notificar-observacion']() });
    igual([rs.status, rs.cuerpo], [500, { error: 'RESEND_API_KEY no configurada' }], 'sin clave de Resend');
  });

  await prueba('clave de servicio propia: se elige preguntando a la base; primero la antigua y, cuando deje de valer, la nueva', async () => {
    for(const slug of FUNCIONES){
      const conApp = async opciones => { const f = montar(slug, opciones); const r = await f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO[slug]() }); return { f, r }; };
      // Producción hoy: las dos en el entorno y las dos valen. Se usa la antigua, con una sola pregunta.
      let t = await conApp();
      igual([t.r.status, clavesDeLectura(t.f), t.f.estado.rpc], [200, [CLAVE_ANTIGUA], [{ nombre: 'llamada_de_servicio', conClave: CLAVE_ANTIGUA }]], slug + ': las dos claves');
      // Supabase retira las antiguas: la base deja de reconocer la antigua y la función pasa sola a la nueva
      t = await conApp({ clavesValidas: [CLAVE_NUEVA] });
      igual([t.r.status, clavesDeLectura(t.f), t.f.estado.rpc.map(x => x.conClave)], [200, [CLAVE_NUEVA], [CLAVE_ANTIGUA, CLAVE_NUEVA]], slug + ': antiguas retiradas');
      for(const env of [{ SUPABASE_SERVICE_ROLE_KEY: undefined }, { SUPABASE_SERVICE_ROLE_KEY: '' }, { SUPABASE_SERVICE_ROLE_KEY: undefined, SUPABASE_ANON_KEY: undefined }]){
        t = await conApp({ env, clavesValidas: [CLAVE_NUEVA] });
        igual([t.r.status, clavesDeLectura(t.f)], [200, [CLAVE_NUEVA]], slug + ': entorno sin la antigua (' + Object.keys(env).length + ')');
      }
      // Entorno sin la nueva, o con SUPABASE_SECRET_KEYS en otro formato: no rompe, queda la antigua
      for(const valor of [undefined, 'zzz', '[]', '{}', '{"otra":"' + OTRA_SECRETA + '"}', '{"default":42}', '{"default":"   "}', 'null', '']){
        t = await conApp({ env: { SUPABASE_SECRET_KEYS: valor }, clavesValidas: [CLAVE_ANTIGUA] });
        igual([t.r.status, clavesDeLectura(t.f)], [200, [CLAVE_ANTIGUA]], slug + ': SUPABASE_SECRET_KEYS = ' + valor);
      }
      // Con espacios o un salto de línea alrededor (como el CRON_SECRET del 2-dic) se usan sin ellos
      t = await conApp({ env: { SUPABASE_SERVICE_ROLE_KEY: ' ' + CLAVE_ANTIGUA + '\n' } });
      igual([t.r.status, clavesDeLectura(t.f)], [200, [CLAVE_ANTIGUA]], slug + ': clave antigua con espacios alrededor');
      t = await conApp({ env: { SUPABASE_SECRET_KEYS: JSON.stringify({ default: ' ' + CLAVE_NUEVA + '\n' }) }, clavesValidas: [CLAVE_NUEVA] });
      igual([t.r.status, clavesDeLectura(t.f)], [200, [CLAVE_NUEVA]], slug + ': clave nueva con espacios alrededor');
      // Ninguna clave vale, o la migración no está aplicada: 500 y nada más, aunque quien llame sea legítimo
      for(const [que, opciones] of [['ninguna clave válida', { clavesValidas: [] }], ['sin la función SQL', { sinFuncionSql: true }],
                                    ['sin claves de servicio en el entorno', { env: { SUPABASE_SERVICE_ROLE_KEY: undefined, SUPABASE_SECRET_KEYS: undefined } }]]){
        for(const cabeceras of [deLaApp('fis'), deOtraFuncion(), {}]){
          const f = montar(slug, opciones);
          const r = await f.invocar({ cabeceras, cuerpo: PEDIDO[slug]() });
          igual([r.status, r.cuerpo], [500, SIN_CLAVE], slug + ', ' + que);
          igual(f.estado.lecturas, [], slug + ', ' + que + ': ninguna lectura');
          nadaEnviado(f, slug + ', ' + que);
        }
      }
    }
  });

  await prueba('clave de servicio presentada por otra función: vale la que la base acepte (antigua, nueva o con nombre) y ninguna otra', async () => {
    for(const slug of FUNCIONES){
      const pedido = slug === 'enviar-push' ? { usuarioIds: [ID.res1], titulo: 'ZZZ' } : PEDIDO[slug]();
      const llamar = async (clave, opciones) => { const f = montar(slug, opciones); return { f, r: await f.invocar({ cabeceras: deOtraFuncion(clave), cuerpo: pedido }) }; };
      // Hoy valen las dos: entra quien presente cualquiera de ellas
      igual((await llamar(CLAVE_ANTIGUA)).r.status, 200, slug + ': la antigua');
      igual((await llamar(CLAVE_NUEVA)).r.status, 200, slug + ': la nueva');
      // Una clave secreta con otro nombre, que la función no tiene en su entorno
      igual((await llamar(OTRA_SECRETA, { clavesValidas: [CLAVE_ANTIGUA, CLAVE_NUEVA, OTRA_SECRETA] })).r.status, 200, slug + ': clave con nombre');
      // Claves antiguas retiradas: la antigua deja de entrar y la nueva entra
      const retirada = await llamar(CLAVE_ANTIGUA, { clavesValidas: [CLAVE_NUEVA] });
      igual([retirada.r.status, retirada.r.cuerpo], [401, { error: 'No autorizado', motivo: 'clave_no_valida' }], slug + ': la antigua, ya retirada');
      nadaEnviado(retirada.f, slug + ': la antigua, ya retirada');
      igual((await llamar(CLAVE_NUEVA, { clavesValidas: [CLAVE_NUEVA] })).r.status, 200, slug + ': la nueva, con las antiguas retiradas');
      // Las claves públicas no son de servicio
      for(const clave of [CLAVE_PUBLICA, CLAVE_ANONIMA, DESCONOCIDA]) igual((await llamar(clave)).r.status, 401, slug + ': ' + clave.slice(0, 18));
      // Claves demasiado cortas o desmesuradas ni se preguntan a la base
      for(const clave of ['zzz', 'z'.repeat(19), 'z'.repeat(2049)]){
        const corta = await llamar(clave);
        igual(corta.r.status, 401, slug + ': clave de ' + clave.length + ' caracteres');
        igual(corta.f.estado.rpc.filter(x => x.conClave === clave).length, 0, slug + ': no se pregunta por una clave de ' + clave.length);
      }
      // El token de una sesión no sirve como clave de servicio, ni en apikey
      const conToken = await llamar(TOKEN.admin);
      igual([conToken.r.status, conToken.r.cuerpo.motivo], [401, 'clave_no_valida'], slug + ': token de sesión en apikey y Bearer');
    }
  });

  await prueba('la clave propia se recuerda cinco minutos y después se vuelve a preguntar', async () => {
    for(const slug of FUNCIONES){
      const reloj = { t: 1000 }, clavesValidas = [CLAVE_ANTIGUA, CLAVE_NUEVA];
      const f = montar(slug, { reloj, clavesValidas });
      const llamar = () => f.invocar({ cabeceras: deLaApp('fis'), cuerpo: PEDIDO[slug]() });
      const preguntas = () => f.estado.rpc.length;
      igual((await llamar()).status, 200, slug + ': primera llamada'); igual(preguntas(), 1, slug + ': una pregunta a la base');
      reloj.t += 4 * 60 * 1000;
      await llamar(); igual(preguntas(), 1, slug + ': a los cuatro minutos no se vuelve a preguntar');
      reloj.t += 60 * 1000 + 1;
      await llamar(); igual(preguntas(), 2, slug + ': pasados cinco minutos, sí');
      // Si entretanto retiran la clave antigua, al caducar se pasa a la nueva, y la sesión del usuario sigue valiendo
      clavesValidas.splice(clavesValidas.indexOf(CLAVE_ANTIGUA), 1);
      reloj.t += 5 * 60 * 1000 + 1;
      const r = await llamar();
      igual([r.status, f.estado.lecturas[f.estado.lecturas.length - 1].conClave, preguntas()], [200, CLAVE_NUEVA, 4], slug + ': cambio de clave al caducar');
    }
  });

  await prueba('fuente: bloques idénticos en las funciones, sin el secreto manual ni la dirección del proyecto; roles = los de la app', () => {
    const servicio = bloque('enviar-push', 'clave de servicio'), quien = bloque('enviar-push', 'quién llama');
    assert(servicio.length > 1500 && quien.length > 3000, 'bloques encontrados');
    for(const slug of ['notificar-observacion', 'resumen-cartera']) assert(bloque(slug, 'clave de servicio') === servicio, slug + ': el bloque «clave de servicio» difiere del de enviar-push');
    assert(bloque('notificar-observacion', 'quién llama') === quien, 'el bloque «quién llama» difiere entre las dos funciones');
    const sinComentarios = t => t.replace(/\r\n/g, '\n').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    for(const slug of FUNCIONES){
      const codigo = sinComentarios(leer(rutaFuncion(slug)));
      assert(!/Deno\.env\.get\(['"]SERVICE_ROLE_KEY['"]\)/.test(codigo), slug + ': sigue leyendo el secreto manual SERVICE_ROLE_KEY');
      assert(!/supabase\.co/.test(codigo), slug + ': lleva escrita la dirección del proyecto');
      igual((codigo.match(/req\.headers\.get\(/g) || []).length, 3, slug + ': solo se leen Authorization y apikey (y Authorization otra vez en el diagnóstico temporal)');
      assert(/const quien = await quienLlama\(req, sb\);\s+if \(quien\.tipo === 'nadie'\) \{\s+return json\(\{ error: textoDelRechazo\(quien\.motivo\), motivo: quien\.motivo, \.\.\.\(quien\.detalle \? \{ detalle: quien\.detalle \} : \{\}\) \}, 401\);/.test(codigo), slug + ': el control va antes de leer el cuerpo');
      assert(codigo.indexOf('await quienLlama(req, sb)') < codigo.indexOf('await req.json()'), slug + ': el cuerpo se lee después del control');
    }
    // La sesión se pregunta primero con las claves públicas; con ese cliente no se lee ninguna tabla
    const validar = sinComentarios(quien).slice(sinComentarios(quien).indexOf('function clavesPublicas'), sinComentarios(quien).indexOf('async function quienLlama'));
    assert(validar.indexOf('for (const clave of clavesPublicas(apikey))') > 0 && validar.indexOf('for (const clave of clavesPublicas(apikey))') < validar.indexOf('preguntarASesion(sb, token)'), 'primero las claves públicas, después el cliente de servicio');
    assert(!/\.from\(|\.rpc\(/.test(validar), 'con los clientes de clave pública solo se pregunta a Auth');
    // El motivo «app_desactualizada» solo pone nombre a un 401: se decide después de la sesión y de
    // la clave de servicio, justo antes del rechazo final, y sin preguntar a nadie
    const decidir = sinComentarios(quien).slice(sinComentarios(quien).indexOf('async function quienLlama'), sinComentarios(quien).indexOf('function textoDelRechazo'));
    const pasos = ["if (s.userId) return { tipo: 'usuario'", "if (apikey && await esClaveDeServicio(apikey)) return { tipo: 'servicio' };", "if (bearer && bearer !== apikey && await esClaveDeServicio(bearer)) return { tipo: 'servicio' };",
                   "if (esClavePublica(bearer)) return { tipo: 'nadie', motivo: 'app_desactualizada' };", "return pareceSesion ? { tipo: 'nadie', motivo: 'sesion_no_valida', detalle } : { tipo: 'nadie', motivo: 'clave_no_valida' };"];
    igual(pasos.map(p => decidir.split(p).length - 1), [1, 1, 1, 1, 1], 'cada paso de quienLlama está una vez');
    igual(pasos.map(p => decidir.indexOf(p)).slice().sort((a, b) => a - b), pasos.map(p => decidir.indexOf(p)), 'y en este orden: sesión, clave de servicio, app desactualizada, rechazo general');
    const esPublica = sinComentarios(quien).slice(sinComentarios(quien).indexOf('function esClavePublica'), sinComentarios(quien).indexOf('async function preguntarASesion'));
    assert(!/await|createClient|\.rpc\(|\.from\(|getUser/.test(esPublica), 'esClavePublica no pregunta a Auth ni a la base');
    // El diagnóstico es temporal y está marcado para quitarlo
    assert(/\/\/ TEMPORAL, para el canario: dice, SIN ningún valor,/.test(quien) && /Se quita después del canario\./.test(quien) && /if \(rol === 'admin'\) diagnostico = await diagnosticoSesion\(req, quien\.validadaCon\);/.test(sinComentarios(leer(rutaFuncion('enviar-push')))), 'diagnóstico temporal marcado y solo para el admin');
    const resumenCartera = sinComentarios(leer(rutaFuncion('resumen-cartera')));
    assert(!/SUPABASE_ANON_KEY/.test(resumenCartera), 'resumen-cartera sigue leyendo SUPABASE_ANON_KEY');
    assert(resumenCartera.includes("headers: { 'Content-Type': 'application/json', 'apikey': s.clave, 'Authorization': `Bearer ${s.clave}` },"), 'resumen-cartera llama a enviar-push con la clave de servicio en apikey y como Bearer');
    // Los roles que avisan son los que en la app tienen las cuatro pantallas desde las que se avisa
    const roles = JSON.parse(/const ROLES_QUE_AVISAN = (\[[^\]]+\]);/.exec(quien)[1].replace(/'/g, '"'));
    const src = scriptPrincipal(leer(RUTA_INDEX));
    const mapa = src.slice(src.indexOf('const accesos = {'), src.indexOf('};', src.indexOf('const accesos = {')));
    const conPantallas = [...mapa.matchAll(/^\s*(\w+):\s*\[([^\]]*)\]/gm)].filter(m => ['fiscalizacion', 'solicitudes', 'planillas', 'libro'].every(p => m[2].includes("'" + p + "'"))).map(m => m[1]);
    igual(conPantallas.filter(r => r !== 'admin').sort(), roles.slice().sort(), 'roles con Observaciones, Solicitudes, Planillas y Libro en la app (sin contar admin)');
  });

  await prueba('ni las claves ni los tokens salen en ninguna respuesta ni en la consola', () => {
    const respuestas = VISTO.flatMap(e => e.respuestas), consola = VISTO.flatMap(e => e.consola);
    assert(respuestas.length >= 300, 'respuestas revisadas: ' + respuestas.length);
    for(const valor of [CLAVE_ANTIGUA, CLAVE_NUEVA, CLAVE_PUBLICA, CLAVE_ANONIMA, OTRA_SECRETA, DESCONOCIDA, PUBLICABLE_AJENA, 'zzzsesion.tok-', 'zzz-resend', 'zzz-vapid-privada']){
      assert(!respuestas.some(t => t.includes(valor)), 'alguna respuesta lleva ' + valor.slice(0, 14) + '…');
      assert(!consola.some(t => t.includes(valor)), 'la consola lleva ' + valor.slice(0, 14) + '…');
    }
  });

  resumen();
})();
