// Edge Function dynamic-service (recordatorio diario del Libro de Obra): quién puede dispararla.
// Ejecuta la función COMPLETA de supabase/functions/dynamic-service/index.ts (tipos quitados con
// node:module; Deno, createClient y fetch simulados) y comprueba que:
//   1) la tarea de cron, con su x-cron-secret, manda un correo a cada residente con correo de los
//      proyectos en ejecución, con sus proyectos, y la respuesta solo lleva cuentas;
//   2) sin la cabecera, con otra, o con lo que mandaba la tarea anterior (la clave publicable en
//      Authorization) responde 401 con su motivo, sin leer ninguna tabla ni enviar nada;
//   3) la cabecera se valida con public.cron_secreto_valido y el nombre del secreto de esta tarea;
//   4) el simulacro ({"simular": true}) hace todo menos enviar y dice cuántos correos saldrían;
//   5) nombres de personas y de proyectos van escapados en el HTML del correo;
//   6) un envío que falla se cuenta por su estado, sin el correo del destinatario;
//   7) sin una clave de servicio que la base reconozca responde 500 y no envía nada;
//   8) el código ya no lleva la dirección del proyecto ni lee el secreto manual SERVICE_ROLE_KEY,
//      y su bloque de clave de servicio es el mismo que el de resumen-cartera;
//   9) ni la cabecera ni ninguna clave salen en una respuesta o en la consola.
// Datos sintéticos (ZZZ). La función SQL de verdad se prueba en
// recordatorio-libro-cron-migracion.test.js.
//
//   node recordatorio-libro.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');
const { RAIZ, leer, crearSb, prueba, resumen, assert } = require('./lib/arnes');

const RUTA = path.join(RAIZ, 'supabase', 'functions', 'dynamic-service', 'index.ts');
const fuente = leer(RUTA).replace(/\r\n/g, '\n');
const js = stripTypeScriptTypes(fuente);

// Valores inventados: no existen en ningún proyecto.
const SECRETO = 'zzz0secreto0del0recordatorio0sintetico0123456789abcdef0123456700';
const CLAVE_PUBLICA = 'zzz-clave-publica-de-la-app';
const CLAVE_SERVICIO = 'zzzcabecera.zzzclaveantiguadeservicio.zzzfirma';
const CLAVE_NUEVA = 'zzz-clave-secreta-nueva-de-servicio';
const CLAVE_RESEND = 'zzz-resend';
const URL_FN = 'https://zzz.test/functions/v1/dynamic-service';

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

// p1 y p2 en ejecución, p3 no. res1 en p1 y p2; res2 en p1 (nombre y proyecto con HTML); res3 solo
// en p3 (no recibe); res4 en p2 pero sin correo (no recibe); fis en p1 (no es residente).
const fixture = () => ({
  proyectos: [
    { id: 'zzz-p1', nombre: 'ZZZ Obra <b>Uno</b> & Cía', estado: 'ejecucion' },
    { id: 'zzz-p2', nombre: 'ZZZ Obra Dos', estado: 'ejecucion' },
    { id: 'zzz-p3', nombre: 'ZZZ Obra Parada', estado: 'planificacion' },
  ],
  proyecto_miembros: [
    { id: 'm1', usuario_id: 'zzz-res1', proyecto_id: 'zzz-p1', rol: 'residente' },
    { id: 'm2', usuario_id: 'zzz-res1', proyecto_id: 'zzz-p2', rol: 'residente' },
    { id: 'm3', usuario_id: 'zzz-res2', proyecto_id: 'zzz-p1', rol: 'residente' },
    { id: 'm4', usuario_id: 'zzz-res3', proyecto_id: 'zzz-p3', rol: 'residente' },
    { id: 'm5', usuario_id: 'zzz-res4', proyecto_id: 'zzz-p2', rol: 'residente' },
    { id: 'm6', usuario_id: 'zzz-fis', proyecto_id: 'zzz-p1', rol: 'fiscalizador' },
  ],
  perfiles: [
    { id: 'zzz-res1', email: 'res1@zzz.test', nombre: 'ZZZ Uno' },
    { id: 'zzz-res2', email: 'res2@zzz.test', nombre: 'ZZZ <script>alert(1)</script>' },
    { id: 'zzz-res3', email: 'res3@zzz.test', nombre: 'ZZZ Tres' },
    { id: 'zzz-res4', email: null, nombre: 'ZZZ Sin Correo' },
    { id: 'zzz-fis', email: 'fis@zzz.test', nombre: 'ZZZ Fis' },
  ],
});

const TEXTOS = [], CONSOLA = [];

// `rpc`: doble de la función SQL (por defecto, 'ok' solo para SECRETO con el nombre de esta tarea).
// `clavesValidas`: claves que la base reconoce como de servicio. `resend`: estado HTTP de Resend,
// o una función (n.º de envío) → estado, o 'lanza'.
function montar({ env = {}, rpc, fx = fixture(), clavesValidas = [CLAVE_SERVICIO], resend = 200 } = {}){
  const rpcLlamadas = [], peticiones = [], consola = [], envLeidas = [], clientes = [];
  const sb = crearSb(fx);
  const crear = (url, clave) => {
    clientes.push({ url, clave });
    return { ...sb, rpc: async (nombre, args) => {
      if(nombre === 'llamada_de_servicio') return clavesValidas.includes(clave) ? { data: 'ok', error: null } : { data: null, error: { code: '42501', message: 'permission denied' } };
      rpcLlamadas.push({ nombre, args, conClave: clave });
      if(typeof rpc === 'function') return rpc(nombre, args);
      return { data: args && args.p_nombre === 'recordatorio_libro_cron_secret' && args.p_candidato === SECRETO ? 'ok' : 'no_coincide', error: null };
    } };
  };
  const secretos = { SUPABASE_URL: 'https://zzz.test', SUPABASE_SERVICE_ROLE_KEY: CLAVE_SERVICIO, RESEND_API_KEY: CLAVE_RESEND, SERVICE_ROLE_KEY: 'zzz-secreto-manual-que-no-debe-leerse', ...env };
  const anotar = (...a) => { const linea = a.map(x => (x && x.stack) || (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); consola.push(linea); CONSOLA.push(linea); };
  let manejador = null;
  const ctx = {
    console: { log: anotar, info: anotar, warn: anotar, error: anotar, debug: anotar },
    Response, URL, JSON, Date, Object, String, Error, Promise,
    __crear: crear,
    Deno: { env: { get: k => { envLeidas.push(k); return secretos[k]; } }, serve: h => { manejador = h; } },
    fetch: async (url, opciones) => {
      peticiones.push({ url: String(url), cabeceras: opciones && opciones.headers, cuerpo: opciones && opciones.body ? JSON.parse(opciones.body) : null });
      const estado = typeof resend === 'function' ? resend(peticiones.length) : resend;
      if(estado === 'lanza') throw new Error('fetch failed zzz');
      return { ok: estado >= 200 && estado < 300, status: estado, json: async () => ({}), text: async () => 'ZZZ cuerpo del error con res2@zzz.test' };
    }
  };
  vm.createContext(ctx);
  const codigo = js.replace(/^import \{ createClient \} from [^\n]+$/m, 'const createClient = (...a) => globalThis.__crear(...a);');
  assert(codigo !== js, 'se sustituyó el import de supabase-js');
  vm.runInContext(codigo, ctx, { filename: 'dynamic-service.js' });
  assert(typeof manejador === 'function', 'Deno.serve recibió el manejador');
  const invocar = async (cabeceras = {}, cuerpo = '{}', metodo = 'POST') => {
    const resp = await manejador(new Request(URL_FN, { method: metodo, headers: cabeceras, body: metodo === 'POST' ? cuerpo : undefined }));
    const texto = await resp.text();
    TEXTOS.push(texto);
    let json = null; try{ json = JSON.parse(texto); }catch(e){}
    return { status: resp.status, texto, cuerpo: json };
  };
  return { invocar, sb, fx, rpcLlamadas, peticiones, consola, envLeidas, clientes };
}
// La orden nueva de la tarea: sin Authorization, con el secreto leído de Vault
const delCron = (secreto = SECRETO) => ({ 'Content-Type': 'application/json', 'x-cron-secret': secreto });
// La orden anterior: la clave publicable escrita en Authorization y nada más
const delCronAnterior = () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + CLAVE_PUBLICA });

(async () => {
  console.log('recordatorio-libro.test.js');

  await prueba('cron con su secreto: un correo por residente con correo de los proyectos en ejecución; la respuesta solo lleva cuentas', async () => {
    const f = montar();
    const r = await f.invocar(delCron());
    igual([r.status, r.cuerpo], [200, { ok: true, enviados: 2, total: 2, errores: [] }], 'respuesta');
    igual(f.peticiones.map(p => [p.url, p.cuerpo.to]).sort(), [['https://api.resend.com/emails', 'res1@zzz.test'], ['https://api.resend.com/emails', 'res2@zzz.test']], 'destinatarios');
    for(const p of f.peticiones) igual([p.cabeceras.Authorization, p.cuerpo.from, p.cuerpo.subject], ['Bearer ' + CLAVE_RESEND, 'HIDIVO <notificaciones@hidivo.com>', '📘 Recordatorio: Registra el Libro de Obra de hoy'], 'cabeceras y asunto');
    const a1 = f.peticiones.find(p => p.cuerpo.to === 'res1@zzz.test').cuerpo.html;
    assert(a1.includes('Hola ZZZ Uno,') && a1.includes('ZZZ Obra &lt;b&gt;Uno&lt;/b&gt; &amp; Cía, ZZZ Obra Dos') && !a1.includes('ZZZ Obra Parada'), 'res1 ve sus dos proyectos en ejecución: ' + a1.slice(900, 1300));
    assert(f.clientes.every(c => c.url === 'https://zzz.test' && c.clave === CLAVE_SERVICIO), 'las tablas se leen con la clave de servicio y la dirección del entorno');
    assert(!f.envLeidas.includes('SERVICE_ROLE_KEY'), 'no lee el secreto manual SERVICE_ROLE_KEY: ' + f.envLeidas);
  });

  await prueba('la cabecera se valida con cron_secreto_valido y el nombre del secreto de esta tarea', async () => {
    const f = montar();
    await f.invocar(delCron());
    igual(f.rpcLlamadas, [{ nombre: 'cron_secreto_valido', args: { p_nombre: 'recordatorio_libro_cron_secret', p_candidato: SECRETO }, conClave: CLAVE_SERVICIO }], 'una sola pregunta a la base');
  });

  await prueba('sin cabecera, con otra o con la orden anterior (clave publicable en Authorization): 401 con su motivo, sin leer tablas ni enviar', async () => {
    const casos = [
      [{}, 'sin_cabecera', 0], [delCronAnterior(), 'sin_cabecera', 0], [{ apikey: CLAVE_PUBLICA, Authorization: 'Bearer ' + CLAVE_SERVICIO }, 'sin_cabecera', 0],
      [delCron('zzz-otro-secreto'), 'no_coincide', 1], [delCron(SECRETO + 'x'), 'no_coincide', 1], [delCron(CLAVE_PUBLICA), 'no_coincide', 1],
    ];
    for(const [cabeceras, motivo, preguntas] of casos){
      const f = montar();
      const r = await f.invocar(cabeceras);
      igual([r.status, r.cuerpo], [401, { error: 'No autorizado', motivo }], 'respuesta con ' + JSON.stringify(Object.keys(cabeceras)));
      igual([f.rpcLlamadas.length, f.sb.llamadas.length, f.peticiones.length], [preguntas, 0, 0], motivo + ': preguntas a la base, lecturas de tablas y envíos');
    }
  });

  await prueba('los estados de la función SQL salen como motivo; cualquier otra respuesta o un fallo es error_rpc, y nunca pasa', async () => {
    for(const estado of ['no_coincide', 'sin_secreto', 'sin_vault', 'nombre_no_valido']){
      const r = await montar({ rpc: async () => ({ data: estado, error: null }) }).invocar(delCron());
      igual([r.status, r.cuerpo.motivo], [401, estado], estado);
    }
    const raros = [async () => ({ data: 'OK', error: null }), async () => ({ data: true, error: null }), async () => ({ data: null, error: null }),
      async () => ({ data: 'ok', error: { code: '42883', message: 'function does not exist ' + SECRETO } }), async () => { throw new Error('zzz sin red ' + SECRETO); }];
    for(const rpc of raros){
      const f = montar({ rpc });
      const r = await f.invocar(delCron());
      igual([r.status, r.cuerpo, f.peticiones.length], [401, { error: 'No autorizado', motivo: 'error_rpc' }, 0], 'respuesta rara de la base');
    }
  });

  await prueba('simulacro: comprueba la cabecera y cuenta, pero no envía nada (ni pide la clave de Resend)', async () => {
    const f = montar();
    const r = await f.invocar(delCron(), JSON.stringify({ simular: true }));
    igual([r.status, r.cuerpo, f.peticiones.length], [200, { ok: true, simulacro: true, proyectos: 2, destinatarios: 2, enviados: 0 }, 0], 'respuesta');
    assert(!f.envLeidas.includes('RESEND_API_KEY'), 'no llega a leer RESEND_API_KEY');
    // El simulacro también exige la cabecera
    const sin = await montar().invocar({}, JSON.stringify({ simular: true }));
    igual([sin.status, sin.cuerpo.motivo], [401, 'sin_cabecera'], 'simulacro sin cabecera');
    // Solo el booleano true lo activa: cualquier otra cosa es un recordatorio normal
    for(const cuerpo of ['{"simular":"true"}', '{"simular":1}', '[]', 'no es json', '']){
      const g = montar();
      const rr = await g.invocar(delCron(), cuerpo);
      igual([rr.status, rr.cuerpo.enviados, g.peticiones.length], [200, 2, 2], 'cuerpo ' + JSON.stringify(cuerpo));
    }
    // Sin proyectos o sin residentes, el simulacro lo dice igual
    const vacio = await montar({ fx: { ...fixture(), proyectos: [] } }).invocar(delCron(), '{"simular":true}');
    igual(vacio.cuerpo, { ok: true, mensaje: 'Sin proyectos en ejecución', enviados: 0, simulacro: true, destinatarios: 0 }, 'sin proyectos');
  });

  await prueba('nombres de personas y de proyectos van escapados en el HTML del correo', async () => {
    const f = montar();
    await f.invocar(delCron());
    const html = f.peticiones.find(p => p.cuerpo.to === 'res2@zzz.test').cuerpo.html;
    assert(html.includes('Hola ZZZ &lt;script&gt;alert(1)&lt;/script&gt;,') && !html.includes('<script>') && !html.includes('<b>Uno</b>') && html.includes('ZZZ Obra &lt;b&gt;Uno&lt;/b&gt; &amp; Cía'), 'HTML escapado');
  });

  await prueba('un envío que falla se cuenta por su estado, sin el correo ni el texto de Resend; los demás siguen', async () => {
    const f = montar({ resend: n => (n === 1 ? 422 : 200) });
    const r = await f.invocar(delCron());
    igual([r.status, r.cuerpo], [200, { ok: true, enviados: 1, total: 2, errores: ['HTTP 422'] }], 'un fallo');
    assert(!/@zzz\.test|ZZZ cuerpo/.test(r.texto), 'la respuesta no lleva correos ni el cuerpo del error: ' + r.texto);
    const g = montar({ resend: 'lanza' });
    const rg = await g.invocar(delCron());
    igual([rg.status, rg.cuerpo], [200, { ok: true, enviados: 0, total: 2, errores: ['sin respuesta', 'sin respuesta'] }], 'Resend sin respuesta');
    const sinClave = await montar({ env: { RESEND_API_KEY: undefined } }).invocar(delCron());
    igual([sinClave.status, sinClave.cuerpo], [500, { error: 'RESEND_API_KEY no configurada' }], 'sin clave de Resend');
  });

  await prueba('clave de servicio: usa la nueva si la base ya no reconoce la antigua; sin ninguna válida responde 500 y no envía', async () => {
    const f = montar({ env: { SUPABASE_SECRET_KEYS: JSON.stringify({ default: CLAVE_NUEVA }) }, clavesValidas: [CLAVE_NUEVA] });
    const r = await f.invocar(delCron());
    igual([r.status, r.cuerpo.enviados, f.rpcLlamadas[0].conClave], [200, 2, CLAVE_NUEVA], 'con las antiguas retiradas');
    const g = montar({ clavesValidas: [] });
    const rg = await g.invocar(delCron());
    igual([rg.status, rg.cuerpo, g.rpcLlamadas.length, g.peticiones.length], [500, { error: 'La función no tiene una clave de servicio válida' }, 0, 0], 'sin clave válida');
  });

  await prueba('errores al leer la base: 500 genérico, sin detalle ni envíos; otros métodos, 405; OPTIONS sin control', async () => {
    const f = montar();
    const from0 = f.sb.from;
    f.sb.from = t => { const b = from0(t); if(t === 'proyecto_miembros') b._ejecutar = () => ({ data: null, error: { message: 'permission denied zzz-detalle' } }); return b; };
    const r = await f.invocar(delCron());
    igual([r.status, r.cuerpo, f.peticiones.length], [500, { error: 'Error interno' }, 0], 'fallo de lectura');
    const get = await montar().invocar(delCron(), '{}', 'GET');
    igual([get.status, get.cuerpo], [405, { error: 'Método no permitido' }], 'GET');
    const opciones = await montar().invocar({}, '{}', 'OPTIONS');
    igual(opciones.status, 200, 'OPTIONS');
  });

  await prueba('fuente: sin la dirección del proyecto, sin el secreto manual, y con el mismo bloque de clave de servicio que resumen-cartera', () => {
    const sinComentarios = fuente.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    assert(!/supabase\.co/.test(fuente), 'lleva escrita la dirección del proyecto');
    assert(!/Deno\.env\.get\(['"]SERVICE_ROLE_KEY['"]\)/.test(sinComentarios), 'sigue leyendo el secreto manual SERVICE_ROLE_KEY');
    assert(!/sb_publishable_|sb_secret_|eyJ/.test(fuente), 'lleva algo con forma de clave');
    const bloque = texto => { const m = /\/\/ ── INICIO clave de servicio[^\n]*\n([\s\S]*?)\/\/ ── FIN clave de servicio ──/.exec(texto); assert(m, 'no se encontró el bloque de clave de servicio'); return m[1]; };
    const deResumen = bloque(leer(path.join(RAIZ, 'supabase', 'functions', 'resumen-cartera', 'index.ts')).replace(/\r\n/g, '\n'));
    assert(bloque(fuente) === deResumen, 'el bloque de clave de servicio no es el de resumen-cartera');
    igual((sinComentarios.match(/req\.headers\.get\(/g) || []).length, 1, 'solo se lee la cabecera x-cron-secret');
    assert(sinComentarios.indexOf("req.headers.get('x-cron-secret')") < sinComentarios.indexOf('await req.json()') && sinComentarios.indexOf("sb.rpc('cron_secreto_valido'") < sinComentarios.indexOf(".from('proyectos')"), 'el control va antes de leer el cuerpo y las tablas');
  });

  await prueba('ni la cabecera ni ninguna clave salen en una respuesta o en la consola', () => {
    assert(TEXTOS.length > 20, 'se revisan las respuestas de todas las pruebas: ' + TEXTOS.length);
    for(const valor of [SECRETO, CLAVE_SERVICIO, CLAVE_NUEVA, CLAVE_PUBLICA, CLAVE_RESEND, 'zzz-otro-secreto', 'zzz-detalle']){
      assert(!TEXTOS.some(t => t.includes(valor)), 'una respuesta lleva ' + valor.slice(0, 12) + '…');
      assert(!CONSOLA.some(t => t.includes(valor)), 'la consola lleva ' + valor.slice(0, 12) + '…');
    }
  });

  resumen();
})();
