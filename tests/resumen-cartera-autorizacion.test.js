// Edge Function resumen-cartera: quién puede dispararla. Ejecuta la función COMPLETA de
// supabase/functions/resumen-cartera/index.ts (tipos quitados con node:module; Deno, createClient
// y fetch simulados) y comprueba que:
//   1) la cabecera x-cron-secret del cron se valida con la función SQL
//      public.resumen_cartera_cron_valido (aquí, un doble que devuelve un estado) y ya no contra
//      el secreto CRON_SECRET del entorno;
//   2) «Generar ahora» (un admin con su sesión, sin cabecera) sigue funcionando igual, también
//      ejecutando la generarResumenCarteraManual REAL de index.html contra la función;
//   3) el 401 dice el motivo y nada más;
//   4) la función ya ni pregunta por CRON_SECRET y sus respuestas no traen el diagnóstico temporal
//      que tuvo el 2-dic-2026 para averiguar por qué fallaba la comparación directa;
//   5) ni la cabecera ni el secreto salen en ninguna respuesta ni en la consola.
// Datos sintéticos (ZZZ). La función SQL de verdad se prueba en
// resumen-cartera-cron-valido-migracion.test.js.
//
//   node resumen-cartera-autorizacion.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');
const { RAIZ, RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, crearSb, prueba, resumen, assert } = require('./lib/arnes');

const RUTA = path.join(RAIZ, 'supabase', 'functions', 'resumen-cartera', 'index.ts');
const fuente = leer(RUTA).replace(/\r\n/g, '\n');
const js = stripTypeScriptTypes(fuente);
const MIGRACION = leer(path.join(RAIZ, 'supabase', 'migrations', '20261202_resumen_cartera_cron_valido.sql')).replace(/\r\n/g, '\n');

// Valores inventados: no existen en ningún proyecto.
const SECRETO = 'zzz0secreto0del0cron0sintetico0123456789abcdef0123456789abcdef00';
const VIEJO   = 'zzz0valor0antiguo0de0CRON_SECRET0123456789abcdef0123456789abcd00';
const CLAVE_PUBLICA = 'zzz-clave-publica';
// Claves de servicio del proyecto (sintéticas): la antigua, que es un JWT, y la nueva
const CLAVE_SERVICIO = 'zzzcabecera.zzzclaveantiguadeservicio.zzzfirma';
const CLAVE_NUEVA = 'zzz-clave-secreta-nueva-de-servicio';
const TOKENS = { 'tok-admin': 'zzz-adm', 'tok-fis': 'zzz-fis' };
const URL_FN = 'https://zzz.test/functions/v1/resumen-cartera';

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

function fixture({ proyectos = true, admin = true } = {}){
  return {
    proyectos: proyectos ? [{ id: 'zzz-p1', nombre: 'ZZZ Obra', estado: 'ejecucion', estado_cierre: null }] : [],
    perfiles: (admin ? [{ id: 'zzz-adm', rol: 'admin' }] : []).concat([{ id: 'zzz-fis', rol: null }]),
    proyecto_miembros: [{ id: 'zzz-m1', usuario_id: 'zzz-fis', proyecto_id: 'zzz-p1', rol: 'fiscalizador' }],
    rubros: [{ id: 'zzz-r1', proyecto_id: 'zzz-p1', monto_contrato: 100, total_produccion: 40 }],
    cronograma_rubros: [], lineas_base: [], planillas_pago: [], garantias: [], observaciones: [], solicitudes: [], notificaciones: []
  };
}

// Todo lo que cualquier prueba haya recibido o visto en la consola: al final se comprueba que
// ningún texto lleva la cabecera ni el secreto.
const TEXTOS = [], CONSOLA = [];

// Monta la función. `env`: secretos del entorno además de los fijos (CRON_SECRET no está salvo que
// se pase). `rpc`: doble de sb.rpc; por defecto, la función SQL dice 'ok' solo para SECRETO.
// `rpc: null` deja el cliente SIN rpc. `envLeidas` anota qué secretos del entorno pide la función.
// `clavesValidas`: claves que la base reconoce como de servicio (public.llamada_de_servicio); las
// preguntas quedan en `servicioLlamadas`, con la clave del cliente que preguntó. `push`: estado
// HTTP con el que responde enviar-push.
function montar({ env = {}, rpc, fx = fixture(), clavesValidas = [CLAVE_SERVICIO], push = 200 } = {}){
  const rpcLlamadas = [], authLlamadas = [], peticiones = [], consola = [], envLeidas = [], servicioLlamadas = [], clientes = [];
  const sb = crearSb(fx, { auth: { getUser: async token => {
    authLlamadas.push(token);
    return TOKENS[token] ? { data: { user: { id: TOKENS[token] } }, error: null } : { data: { user: null }, error: { message: 'invalid JWT' } };
  } } });
  if(rpc !== null) sb.rpc = async (nombre, args) => {
    rpcLlamadas.push({ nombre, args });
    if(typeof rpc === 'function') return rpc(nombre, args);
    return { data: args && args.p_candidato === SECRETO ? 'ok' : 'no_coincide', error: null };
  };
  // Cada cliente recuerda con qué clave se creó: la pregunta «¿esta clave es de servicio?» se
  // contesta según esa clave; todo lo demás va al mismo cliente simulado.
  const crear = (url, clave) => {
    clientes.push(clave);
    if(rpc === null) return sb;
    return { ...sb, rpc: async (nombre, args) => {
      if(nombre !== 'llamada_de_servicio') return sb.rpc(nombre, args);
      servicioLlamadas.push(clave);
      return clavesValidas.includes(clave) ? { data: 'ok', error: null } : { data: null, error: { code: '42501', message: 'permission denied for function llamada_de_servicio' } };
    } };
  };
  const secretos = { ANTHROPIC_API_KEY: 'zzz-clave', SUPABASE_URL: 'https://zzz.test', SUPABASE_SERVICE_ROLE_KEY: CLAVE_SERVICIO, ...env };
  const anotar = (...a) => { const linea = a.map(x => (x && x.stack) || (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); consola.push(linea); CONSOLA.push(linea); };
  let manejador = null;
  const ctx = {
    console: { log: anotar, info: anotar, warn: anotar, error: anotar, debug: anotar },
    Response, URL,
    __crear: crear,
    Deno: { env: { get: k => { envLeidas.push(k); return secretos[k]; } }, serve: h => { manejador = h; } },
    fetch: async (url, opciones) => {
      peticiones.push({ url: String(url), cabeceras: opciones && opciones.headers, cuerpo: opciones && opciones.body ? JSON.parse(opciones.body) : null });
      if(String(url).includes('api.anthropic.com')) return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: 'ZZZ resumen de prueba' }] }), text: async () => '' };
      return { ok: push >= 200 && push < 300, status: push, json: async () => ({}), text: async () => '' };
    }
  };
  vm.createContext(ctx);
  const codigo = js.replace(/^import \{ createClient \} from [^\n]+$/m, 'const createClient = (...a) => globalThis.__crear(...a);');
  assert(codigo !== js, 'se sustituyó el import de supabase-js');
  vm.runInContext(codigo, ctx, { filename: 'resumen-cartera.js' });
  assert(typeof manejador === 'function', 'Deno.serve recibió el manejador');
  const responder = peticion => manejador(peticion);
  const invocar = async (cabeceras = {}, metodo = 'POST') => {
    const resp = await responder(new Request(URL_FN, { method: metodo, headers: cabeceras, body: metodo === 'POST' ? '{}' : undefined }));
    const texto = await resp.text();
    TEXTOS.push(texto);
    return { status: resp.status, texto, cuerpo: JSON.parse(texto) };
  };
  return { invocar, responder, sb, fx, rpcLlamadas, authLlamadas, peticiones, consola, envLeidas, servicioLlamadas, clientes };
}
// Cabeceras de la llamada del job: clave pública en Authorization y el secreto leído de Vault.
const delCron = (secreto = SECRETO) => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + CLAVE_PUBLICA, 'x-cron-secret': secreto });
// Cabeceras de «Generar ahora» (index.html): clave pública en apikey y el token de la sesión.
const deLaApp = token => ({ 'Content-Type': 'application/json', apikey: CLAVE_PUBLICA, ...(token ? { Authorization: 'Bearer ' + token } : {}) });

(async () => {
  console.log('resumen-cartera-autorizacion.test.js');

  await prueba('cron: la cabecera correcta se valida con la función SQL y el resumen se entrega', async () => {
    const f = montar();
    const r = await f.invocar(delCron());
    igual(r.status, 200, 'estado HTTP'); igual(r.cuerpo.ok, true, 'ok'); igual(r.cuerpo.entregados, 1, 'entregados');
    igual(r.cuerpo.errores, [], 'errores'); igual(r.cuerpo.destinatarios, 'admins', 'modo');
    igual(f.rpcLlamadas, [{ nombre: 'resumen_cartera_cron_valido', args: { p_candidato: SECRETO } }], 'una llamada a la función SQL, con la cabecera');
    igual(f.authLlamadas, [], 'con la cabecera válida no se consulta Auth');
    igual(f.fx.notificaciones.map(n => n.perfil_id + '/' + n.tipo), ['zzz-adm/resumen_cartera'], 'notificación del admin');
    igual(f.peticiones.filter(p => p.url.includes('/functions/v1/enviar-push')).length, 1, 'un push');
    const push = f.peticiones.find(p => p.url.includes('/functions/v1/enviar-push'));
    igual(push.cabeceras, { 'Content-Type': 'application/json', apikey: CLAVE_SERVICIO, Authorization: 'Bearer ' + CLAVE_SERVICIO }, 'el push va con la clave de servicio en apikey y como Bearer');
    igual(push.cuerpo.usuarioIds, ['zzz-adm'], 'a los admins');
    igual([r.cuerpo.clave_de_servicio, f.servicioLlamadas], ['antigua', [CLAVE_SERVICIO]], 'clave usada, tras preguntar a la base una vez');
  });

  await prueba('push: se llama a enviar-push con la clave de servicio que la base reconoce (la antigua mientras valga, la nueva cuando no); la clave anónima ya no se lee', async () => {
    const NUEVAS = JSON.stringify({ default: CLAVE_NUEVA });
    const cabecerasCon = clave => ({ 'Content-Type': 'application/json', apikey: clave, Authorization: 'Bearer ' + clave });
    const pushDe = f => f.peticiones.filter(p => p.url.includes('/functions/v1/enviar-push'));
    // Producción hoy: las dos claves en el entorno y las dos valen. Se usa la antigua, la de siempre.
    let f = montar({ env: { SUPABASE_SECRET_KEYS: NUEVAS }, clavesValidas: [CLAVE_NUEVA, CLAVE_SERVICIO] });
    let r = await f.invocar(delCron());
    igual([r.status, r.cuerpo.errores, r.cuerpo.clave_de_servicio], [200, [], 'antigua'], 'respuesta con las dos claves');
    igual(pushDe(f).map(p => p.cabeceras), [cabecerasCon(CLAVE_SERVICIO)], 'push con la clave antigua');
    igual(f.servicioLlamadas, [CLAVE_SERVICIO], 'se pregunta primero por la antigua y basta');
    // La nueva está en el entorno pero la base no la reconoce: la antigua, sin preguntar por la otra
    f = montar({ env: { SUPABASE_SECRET_KEYS: NUEVAS } });
    r = await f.invocar(delCron());
    igual([r.cuerpo.errores, r.cuerpo.clave_de_servicio], [[], 'antigua'], 'respuesta cuando la nueva no vale');
    igual(pushDe(f).map(p => p.cabeceras), [cabecerasCon(CLAVE_SERVICIO)], 'push con la antigua');
    igual(f.servicioLlamadas, [CLAVE_SERVICIO], 'solo se preguntó por la antigua');
    // Supabase retira las claves antiguas: la base deja de reconocer la antigua y el push pasa solo a la nueva
    f = montar({ env: { SUPABASE_SECRET_KEYS: NUEVAS }, clavesValidas: [CLAVE_NUEVA] });
    r = await f.invocar(delCron());
    igual([r.cuerpo.errores, r.cuerpo.clave_de_servicio], [[], 'nueva'], 'con las antiguas retiradas');
    igual(pushDe(f).map(p => p.cabeceras), [cabecerasCon(CLAVE_NUEVA)], 'push con la clave nueva');
    igual(f.servicioLlamadas, [CLAVE_SERVICIO, CLAVE_NUEVA], 'se preguntó por las dos, en orden');
    // La clave de SUPABASE_SECRET_KEYS no tiene por qué llamarse «default» (en producción no se llama así): sin la otra variable, se usa igual
    f = montar({ env: { SUPABASE_SERVICE_ROLE_KEY: undefined, SUPABASE_SECRET_KEYS: JSON.stringify({ zzz_otro_nombre: CLAVE_NUEVA }) }, clavesValidas: [CLAVE_NUEVA] });
    r = await f.invocar(delCron());
    igual([r.status, r.cuerpo.entregados, r.cuerpo.errores, r.cuerpo.clave_de_servicio], [200, 1, [], 'nueva'], 'sin SUPABASE_SERVICE_ROLE_KEY y con la clave bajo otro nombre');
    igual([pushDe(f).map(p => p.cabeceras), f.servicioLlamadas, [...new Set(f.clientes)]], [[cabecerasCon(CLAVE_NUEVA)], [CLAVE_NUEVA], [CLAVE_NUEVA]], 'todo con la clave de SUPABASE_SECRET_KEYS');
    // Ninguna clave reconocida (o la migración 20261203 sin aplicar): la función no puede leer la base y lo dice con un 500 claro; ni entrega ni avisa
    for(const [que, opciones] of [['ninguna clave válida', { clavesValidas: [] }], ['ninguna válida y SUPABASE_SECRET_KEYS con otro formato', { clavesValidas: [], env: { SUPABASE_SECRET_KEYS: 'zzz' } }]]){
      f = montar(opciones);
      r = await f.invocar(delCron());
      igual([r.status, /^Función sin clave de servicio/.test(r.cuerpo.error), Object.keys(r.cuerpo)], [500, true, ['error']], que + ': respuesta');
      igual([pushDe(f).length, f.fx.notificaciones.length, f.rpcLlamadas.length], [0, 0, 0], que + ': sin push, sin notificación y sin llegar a validar la cabecera');
    }
    // enviar-push rechaza la llamada: queda en errores con su código
    f = montar({ push: 401 });
    r = await f.invocar(delCron());
    igual([r.cuerpo.entregados, r.cuerpo.errores, r.cuerpo.clave_de_servicio], [1, ['push grupo: HTTP 401'], 'antigua'], 'enviar-push responde 401');
    // Por «Generar ahora» es igual; y nadie pide ya la clave anónima
    f = montar();
    r = await f.invocar(deLaApp('tok-admin'));
    igual([r.cuerpo.clave_de_servicio, pushDe(f).map(p => p.cabeceras)], ['antigua', [cabecerasCon(CLAVE_SERVICIO)]], 'por la app');
    assert(!f.envLeidas.includes('SUPABASE_ANON_KEY'), 'la función pidió SUPABASE_ANON_KEY');
    assert(f.envLeidas.includes('SUPABASE_SECRET_KEYS') && f.envLeidas.includes('SUPABASE_SERVICE_ROLE_KEY'), 'se miran las dos claves de servicio: ' + [...new Set(f.envLeidas)].join(', '));
    // La clave nunca sale en la respuesta: solo «nueva» o «antigua»
    assert(!r.texto.includes(CLAVE_SERVICIO) && !r.texto.includes(CLAVE_NUEVA), 'la respuesta lleva una clave');
  });

  await prueba('cron: una cabecera que no es el secreto → 401 con motivo no_coincide, sin leer ni enviar nada', async () => {
    const f = montar();
    const r = await f.invocar(delCron('zzz0otra0cosa'));
    igual(r.status, 401, 'estado HTTP'); igual(r.cuerpo, { error: 'No autorizado', motivo: 'no_coincide' }, 'cuerpo');
    igual(f.rpcLlamadas.length, 1, 'se preguntó a la función SQL una vez');
    igual(f.authLlamadas, [CLAVE_PUBLICA], 'después se mira la sesión: la clave pública no es de nadie');
    igual(f.sb.llamadas.length, 0, 'ninguna lectura de tablas'); igual(f.peticiones.length, 0, 'ni modelo ni push'); igual(f.fx.notificaciones.length, 0, 'sin notificaciones');
  });

  await prueba('cron: los estados de la función SQL salen tal cual como motivo; cualquier otra respuesta es error_rpc', async () => {
    for(const estado of ['sin_secreto', 'sin_vault', 'sin_cabecera', 'no_coincide']){
      const f = montar({ rpc: () => ({ data: estado, error: null }) });
      const r = await f.invocar(delCron());
      igual(r.status, 401, estado + ': estado HTTP'); igual(r.cuerpo, { error: 'No autorizado', motivo: estado }, estado + ': cuerpo');
      igual(f.fx.notificaciones.length, 0, estado + ': sin notificaciones');
    }
    for(const rara of [null, undefined, '', 'OK', 'ok ', 'si', true, 1, { estado: 'ok' }, ['ok'], SECRETO]){
      const f = montar({ rpc: () => ({ data: rara, error: null }) });
      const r = await f.invocar(delCron());
      igual(r.status, 401, JSON.stringify(rara) + ': estado HTTP'); igual(r.cuerpo, { error: 'No autorizado', motivo: 'error_rpc' }, JSON.stringify(rara) + ': cuerpo');
    }
  });

  await prueba('cron: si la función SQL no existe, falla, lanza o el cliente no tiene rpc → 401 error_rpc (no 500) y el registro no lleva valores', async () => {
    const casos = {
      'no existe': () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function con ' + SECRETO } }),
      'sin permiso': () => ({ data: null, error: { code: '42501', message: 'permission denied for function con ' + SECRETO } }),
      'error sin código': () => ({ data: null, error: { message: 'ZZZ fallo con ' + SECRETO } }),
      'lanza': () => { throw new Error('ZZZ corte de red con ' + SECRETO); },
      'promesa rechazada': () => Promise.reject(new Error('ZZZ rechazo con ' + SECRETO))
    };
    for(const [que, rpc] of Object.entries(casos)){
      const f = montar({ rpc });
      const r = await f.invocar(delCron());
      igual(r.status, 401, que + ': estado HTTP'); igual(r.cuerpo, { error: 'No autorizado', motivo: 'error_rpc' }, que + ': cuerpo');
      igual(f.consola.length, 1, que + ': una línea en el registro');
      assert(f.consola[0].startsWith('resumen-cartera: no se pudo validar x-cron-secret'), que + ': texto del registro: ' + f.consola[0]);
      assert(!f.consola[0].includes(SECRETO) && !f.consola[0].includes('ZZZ'), que + ': el registro no copia el mensaje de error');
      igual(f.fx.notificaciones.length, 0, que + ': sin notificaciones');
    }
    const conCodigo = montar({ rpc: casos['no existe'] }); await conCodigo.invocar(delCron());
    assert(conCodigo.consola[0].includes('PGRST202'), 'el registro dice el código del error: ' + conCodigo.consola[0]);
    const sinRpc = montar({ rpc: null });
    const r = await sinRpc.invocar(delCron());
    // Un cliente sin rpc no puede ni comprobar su clave de servicio: 500 claro, nunca un resumen
    igual([r.status, /^Función sin clave de servicio/.test(r.cuerpo.error), sinRpc.fx.notificaciones.length], [500, true, 0], 'cliente sin rpc');
  });

  await prueba('«Generar ahora»: admin con su sesión y sin cabecera → 200 como antes, sin llamar a la función SQL', async () => {
    const f = montar();
    const r = await f.invocar(deLaApp('tok-admin'));
    igual(r.status, 200, 'estado HTTP'); igual(r.cuerpo.ok, true, 'ok'); igual(r.cuerpo.entregados, 1, 'entregados'); igual(r.cuerpo.grupos, 1, 'grupos');
    igual(r.cuerpo.errores, [], 'errores'); assert(!('error' in r.cuerpo), 'sin campo error (la app lo trataría como fallo)');
    igual(f.rpcLlamadas, [], 'sin cabecera no se llama a la función SQL'); igual(f.authLlamadas, ['tok-admin'], 'se valida el token de la sesión');
    igual(f.fx.notificaciones.length, 1, 'notificación guardada');
    // Aunque la función SQL no exista o Vault no se pueda leer, el admin sigue pudiendo
    for(const rpc of [() => ({ data: null, error: { code: 'PGRST202', message: 'no existe' } }), () => ({ data: 'sin_vault', error: null })]){
      const g = montar({ rpc });
      igual((await g.invocar(deLaApp('tok-admin'))).status, 200, 'admin con la función SQL rota: estado HTTP');
      igual(g.rpcLlamadas.length, 0, 'y ni la llama');
    }
    // Un admin que además mandara una cabecera equivocada entra por su sesión
    const h = montar();
    const rh = await h.invocar({ ...deLaApp('tok-admin'), 'x-cron-secret': 'zzz0otra0cosa' });
    igual(rh.status, 200, 'admin con cabecera equivocada: estado HTTP'); igual(h.rpcLlamadas.length, 1, 'se preguntó por la cabecera');
  });

  await prueba('sin cabecera: sesión que no es de admin, token inválido o sin Authorization → 401 sin_cabecera y nada enviado', async () => {
    for(const [que, token] of [['fiscalizador', 'tok-fis'], ['token inventado', 'tok-inventado'], ['clave pública', CLAVE_PUBLICA], ['sin Authorization', null]]){
      const f = montar();
      const r = await f.invocar(deLaApp(token));
      igual(r.status, 401, que + ': estado HTTP'); igual(r.cuerpo, { error: 'No autorizado', motivo: 'sin_cabecera' }, que + ': cuerpo');
      igual(f.rpcLlamadas.length, 0, que + ': sin llamada a la función SQL'); igual(f.peticiones.length, 0, que + ': ni modelo ni push'); igual(f.fx.notificaciones.length, 0, que + ': sin notificaciones');
    }
    const f = montar();
    igual((await f.invocar({ 'x-cron-secret': '' })).cuerpo.motivo, 'sin_cabecera', 'cabecera vacía');
    igual(f.rpcLlamadas.length, 0, 'una cabecera vacía tampoco llega a la función SQL');
    igual((await montar().invocar(delCron(), 'GET')).status, 405, 'GET sigue sin admitirse');
  });

  await prueba('el CRON_SECRET del entorno ya no autoriza: manda la función SQL', async () => {
    // Antes del cambio esta llamada entraba: la cabecera es igual al CRON_SECRET del entorno
    const viejo = montar({ env: { CRON_SECRET: VIEJO } });
    const r1 = await viejo.invocar(delCron(VIEJO));
    igual(r1.status, 401, 'cabecera = CRON_SECRET del entorno, pero no es el secreto de Vault'); igual(r1.cuerpo.motivo, 'no_coincide', 'motivo');
    // Y esta no entraba: el entorno no tiene CRON_SECRET, o tiene otro valor
    for(const env of [{}, { CRON_SECRET: '' }, { CRON_SECRET: VIEJO }, { CRON_SECRET: SECRETO + '\n' }]){
      const r2 = await montar({ env }).invocar(delCron());
      igual(r2.status, 200, 'entorno ' + JSON.stringify(Object.keys(env)) + ': la cabecera de Vault entra');
    }
  });

  await prueba('sin el diagnóstico temporal: la función ni pregunta por CRON_SECRET y sus respuestas no llevan nada de él', async () => {
    const ENTREGADO = { ok: true, proyectos: 1, grupos: 1, entregados: 1, destinatarios: 'admins', errores: [], clave_de_servicio: 'antigua' };
    // Esté como esté CRON_SECRET en el entorno (o no esté), el cuerpo es el mismo y nadie lo lee
    for(const env of [{}, { CRON_SECRET: '' }, { CRON_SECRET: SECRETO }, { CRON_SECRET: VIEJO }, { CRON_SECRET: SECRETO + '\n' }, { CRON_SECRET: ' ' + SECRETO }]){
      const que = (env.CRON_SECRET === undefined ? 'entorno sin CRON_SECRET' : 'CRON_SECRET de ' + env.CRON_SECRET.length + ' caracteres') + ': ';
      const f = montar({ env });
      const r = await f.invocar(delCron());
      igual(r.status, 200, que + 'estado HTTP');
      igual(r.cuerpo, ENTREGADO, que + 'cuerpo por el cron');
      assert(f.envLeidas.includes('ANTHROPIC_API_KEY') && f.envLeidas.includes('RESUMEN_CARTERA_DESTINATARIOS'), que + 'el doble anota lo que la función pide al entorno: ' + f.envLeidas.join(', '));
      assert(!f.envLeidas.includes('CRON_SECRET'), que + 'la función pidió CRON_SECRET al entorno');
    }
    // Por «Generar ahora», lo mismo
    const app = montar({ env: { CRON_SECRET: VIEJO } });
    igual((await app.invocar(deLaApp('tok-admin'))).cuerpo, ENTREGADO, 'cuerpo por la app');
    assert(!app.envLeidas.includes('CRON_SECRET'), 'por la app tampoco se pide CRON_SECRET');
    // También en las respuestas que terminan antes
    const sinProy = await montar({ env: { CRON_SECRET: SECRETO }, fx: fixture({ proyectos: false }) }).invocar(delCron());
    igual(sinProy.cuerpo, { ok: true, mensaje: 'Sin proyectos activos' }, 'sin proyectos');
    const sinDest = await montar({ env: { CRON_SECRET: SECRETO }, fx: fixture({ admin: false }) }).invocar(delCron());
    igual(sinDest.cuerpo, { ok: true, mensaje: 'Sin destinatarios', destinatarios: 'admins' }, 'sin destinatarios');
    // Y en el rechazo: solo error y motivo, sin haber mirado el entorno
    const fuera = montar({ env: { CRON_SECRET: VIEJO } });
    igual((await fuera.invocar(delCron(VIEJO))).cuerpo, { error: 'No autorizado', motivo: 'no_coincide' }, 'el 401 solo lleva error y motivo');
    assert(!fuera.envLeidas.includes('CRON_SECRET'), 'en el rechazo tampoco se pide CRON_SECRET');
  });

  await prueba('app + función: la generarResumenCarteraManual REAL de index.html genera el resumen con la sesión del admin', async () => {
    const src = scriptPrincipal(leer(RUTA_INDEX));
    const cliente = extraerFuncion(src, 'generarResumenCarteraManual');
    async function pulsar(token){
      const f = montar();
      const enviadas = [], toasts = [], boton = { disabled: false, textContent: '🔄 Generar ahora' };
      const ctx = { console: { error(){} }, JSON, Promise, Error,
        SUPABASE_URL: 'https://zzz.test', SUPABASE_KEY: CLAVE_PUBLICA,
        sb: { auth: { getSession: async () => ({ data: { session: token ? { access_token: token } : null } }) } },
        document: { getElementById: id => id === 'btnGenResumenCartera' ? boton : null },
        toast: (msg, tipo) => toasts.push({ msg, tipo }), cargarCartera(){}, cargarNotificacionesGlobales(){},
        // El fetch de la app entra en la función de verdad
        fetch: async (url, opciones) => { enviadas.push({ url, ...opciones }); return f.responder(new Request(url, opciones)); } };
      vm.createContext(ctx);
      vm.runInContext(cliente, ctx, { filename: 'generar-ahora.js' });
      await ctx.generarResumenCarteraManual();
      return { f, enviadas, toasts, boton };
    }
    const a = await pulsar('tok-admin');
    igual(a.enviadas.length, 1, 'una llamada'); igual(a.enviadas[0].url, URL_FN, 'a la función');
    igual(Object.keys(a.enviadas[0].headers).sort(), ['Authorization', 'Content-Type', 'apikey'], 'cabeceras de la app (sin x-cron-secret)');
    igual(a.enviadas[0].headers.Authorization, 'Bearer tok-admin', 'token de la sesión');
    igual(a.toasts, [{ msg: 'Resumen generado ✓ — 1 entregado(s), 1 grupo(s)', tipo: 'success' }], 'aviso de la app');
    igual(a.f.rpcLlamadas.length, 0, 'sin llamada a la función SQL'); igual(a.f.fx.notificaciones.length, 1, 'notificación guardada');
    const b = await pulsar('tok-fis');
    igual(b.toasts, [{ msg: 'No se pudo generar el resumen: No autorizado', tipo: 'error' }], 'un fiscalizador ve el rechazo');
    igual(b.boton.disabled, false, 'y el botón vuelve a quedar activo'); igual(b.f.fx.notificaciones.length, 0, 'sin notificaciones');
    const c = await pulsar(null);
    igual(c.enviadas.length, 0, 'sin sesión no se llama'); igual(c.toasts[0].tipo, 'error', 'aviso de sesión expirada');
  });

  await prueba('fuente: el código no nombra CRON_SECRET ni el diagnóstico; nombre, parámetro y estados son los de la migración', () => {
    const codigo = fuente.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    assert(!/CRON_SECRET/.test(codigo), 'el código ya no nombra CRON_SECRET (solo los comentarios)');
    assert(!/diagn[oó]stico/i.test(codigo), 'sin el diagnóstico temporal');
    assert(!/cronSecret/i.test(codigo), 'sin la comparación antigua (cronSecret) ni la función del diagnóstico');
    assert(codigo.includes("await sb.rpc('resumen_cartera_cron_valido', { p_candidato: headerSecret })"), 'llamada a la función SQL');
    assert(/let autorizado = motivo === 'ok';/.test(codigo), 'solo autoriza el estado ok');
    assert(MIGRACION.includes('create or replace function public.resumen_cartera_cron_valido(p_candidato text)'), 'la migración declara esa función con ese parámetro');
    // Los estados que entiende la función son exactamente los que devuelve la función SQL
    const cuerpoSql = MIGRACION.slice(MIGRACION.indexOf('as $fn$'), MIGRACION.indexOf('$fn$;'));
    const devueltos = [...new Set([...cuerpoSql.matchAll(/return '([a-z_]+)';/g)].map(m => m[1]))].sort();
    const entendidos = JSON.parse(/const ESTADOS_CRON = (\[[^\]]+\]);/.exec(codigo)[1].replace(/'/g, '"')).sort();
    igual(entendidos, devueltos, 'ESTADOS_CRON frente a los return de la migración');
    igual(devueltos, ['no_coincide', 'ok', 'sin_cabecera', 'sin_secreto', 'sin_vault'], 'estados');
    // Ningún registro ni respuesta se arma con la cabecera
    assert(!/console\.[a-z]+\([^;]*headerSecret/.test(codigo), 'la consola no recibe la cabecera');
    assert(!/json\(\{[^}]*headerSecret/.test(codigo), 'ninguna respuesta lleva la cabecera');
    assert(/if \(!autorizado\) return json\(\{ error: 'No autorizado', motivo \}, 401\);/.test(codigo), 'el 401 lleva error y motivo');
    // «Generar ahora» en la app: token de la sesión, nunca la cabecera del cron
    const app = extraerFuncion(scriptPrincipal(leer(RUTA_INDEX)), 'generarResumenCarteraManual');
    assert(app.includes("'Authorization':`Bearer ${token}`") && !/x-cron-secret/i.test(app), 'la app manda su sesión y no la cabecera');
  });

  await prueba('ni la cabecera ni el secreto salen en ninguna respuesta ni en la consola', () => {
    assert(TEXTOS.length >= 30, 'respuestas revisadas: ' + TEXTOS.length);
    for(const valor of [SECRETO, VIEJO, 'zzz0otra0cosa', CLAVE_SERVICIO, CLAVE_NUEVA]){
      assert(!TEXTOS.some(t => t.includes(valor)), 'alguna respuesta lleva ' + valor.slice(0, 12) + '…');
      assert(!CONSOLA.some(t => t.includes(valor)), 'la consola lleva ' + valor.slice(0, 12) + '…');
    }
  });

  resumen();
})();
