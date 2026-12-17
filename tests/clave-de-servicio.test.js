// Clave de servicio de las Edge Functions: de dónde la saca cada función y qué pasa el día que
// Supabase retire SUPABASE_SERVICE_ROLE_KEY. Ejecuta el bloque «clave de servicio» REAL (el mismo
// texto en las diez funciones del repo; tipos quitados con node:module; Deno y createClient
// simulados) y comprueba que:
//   1) el bloque es idéntico en las diez funciones, y ninguna crea su cliente por otro camino
//      (ni lee SUPABASE_SERVICE_ROLE_KEY fuera del bloque, ni el secreto manual SERVICE_ROLE_KEY);
//   2) primero se prueba SUPABASE_SERVICE_ROLE_KEY, si existe, y basta si la base la reconoce;
//   3) si no existe o la base no la reconoce, se prueban TODAS las claves de SUPABASE_SECRET_KEYS,
//      se llamen como se llamen («default» primero; las demás, por nombre), sin repetir una ya probada;
//   4) con SUPABASE_SECRET_KEYS ausente o con otro formato no se rompe; sin ninguna clave válida
//      devuelve null, y cada función responde 500 con un error claro;
//   5) lo que hay hoy en producción (canario del 16-dic-2026): las dos variables con la MISMA
//      clave y la de SUPABASE_SECRET_KEYS bajo un nombre que no es «default»;
//   6) la elección se recuerda cinco minutos y después se vuelve a preguntar.
// Claves sintéticas (ZZZ).
//
//   node clave-de-servicio.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');
const { RAIZ, leer, prueba, resumen, assert } = require('./lib/arnes');

const FUNCIONES = ['bright-handler', 'describir-archivo', 'dynamic-service', 'enviar-push', 'extraer-contrato', 'notificar-observacion',
                   'procesar-observacion-voz', 'redactar-comunicado', 'resumen-cartera', 'resumen-informe'];
const fuente = slug => leer(path.join(RAIZ, 'supabase', 'functions', slug, 'index.ts')).replace(/\r\n/g, '\n');
const RE_BLOQUE = /\/\/ ── INICIO clave de servicio \(bloque idéntico en todas las funciones\) ──\n[\s\S]*?\/\/ ── FIN clave de servicio ──\n/;
const bloqueDe = slug => { const m = RE_BLOQUE.exec(fuente(slug)); assert(m, slug + ': no tiene el bloque de clave de servicio'); return m[0]; };
const sinComentarios = texto => texto.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
const BLOQUE_JS = stripTypeScriptTypes(bloqueDe('resumen-cartera'));

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

const A = 'zzz-clave-de-la-variable-service-role', D = 'zzz-clave-secreta-de-nombre-default', B = 'zzz-clave-secreta-de-nombre-bbb', C = 'zzz-clave-secreta-de-nombre-ccc';

// Monta el bloque. `validas`: claves que la base reconoce como de servicio. Devuelve servicio(),
// las preguntas hechas a la base (con qué clave) y un reloj que se puede adelantar.
function montar(env, validas, { rpc } = {}){
  const preguntas = [], clientes = [], reloj = { t: 1000000 };
  const ctx = {
    JSON, Object, Array, Promise,
    Date: { now: () => reloj.t },
    Deno: { env: { get: k => env[k] } },
    createClient: (url, clave, opciones) => {
      clientes.push({ url, clave, opciones });
      return { clave, rpc: rpc || (async nombre => { preguntas.push(clave); return nombre === 'llamada_de_servicio' && validas.includes(clave) ? { data: 'ok', error: null } : { data: null, error: { code: '42501', message: 'permission denied' } }; }) };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(BLOQUE_JS + '\nglobalThis.__servicio = servicio; globalThis.__claves = clavesDeServicio; globalThis.__sin = SIN_CLAVE_DE_SERVICIO;', ctx, { filename: 'clave-de-servicio.js' });
  return { servicio: () => ctx.__servicio(), claves: () => ctx.__claves(), sinClave: ctx.__sin, preguntas, clientes, reloj };
}
const elegida = async m => { const s = await m.servicio(); return s ? [s.clave, s.origen] : null; };
const URL = 'https://zzz.test';

(async () => {
  console.log('clave-de-servicio.test.js');

  await prueba('el bloque es idéntico en las diez funciones del repo', () => {
    const base = bloqueDe('resumen-cartera');
    for(const slug of FUNCIONES) assert(bloqueDe(slug) === base, slug + ': su bloque de clave de servicio es distinto');
    assert(base.split('\n').length > 50 && /function clavesDeServicio\(/.test(base) && /async function servicio\(/.test(base), 'el bloque trae las funciones');
  });

  await prueba('ninguna función crea su cliente por otro camino ni lee el secreto manual; todas responden 500 con el error claro', () => {
    for(const slug of FUNCIONES){
      const todo = fuente(slug), fuera = sinComentarios(todo.replace(RE_BLOQUE, ''));
      assert(!/SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEYS/.test(fuera), slug + ': lee una clave de servicio fuera del bloque');
      assert(!/Deno\.env\.get\(['"]SERVICE_ROLE_KEY['"]\)/.test(todo), slug + ': sigue leyendo el secreto manual SERVICE_ROLE_KEY');
      assert(/await servicio\(\)/.test(fuera), slug + ': no usa servicio()');
      assert(!/sb_secret_|eyJ[A-Za-z0-9]/.test(todo), slug + ': lleva algo con forma de clave');
      // Sin clave válida: 500 con el texto claro (las de avisos, que ya lo decían con su propio texto, también 500)
      assert(/SIN_CLAVE_DE_SERVICIO \}, 500\)/.test(fuera) || /clave de servicio válida' \}, 500\)/.test(fuera) || /sin clave de servicio/i.test(fuera), slug + ': no responde 500 cuando no hay clave de servicio');
    }
  });

  await prueba('primero SUPABASE_SERVICE_ROLE_KEY: si la base la reconoce, basta y no se pregunta por las demás', async () => {
    const m = montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A, SUPABASE_SECRET_KEYS: JSON.stringify({ default: D, bbb: B }) }, [A, D, B]);
    igual(await elegida(m), [A, 'antigua'], 'elegida');
    igual(m.preguntas, [A], 'solo se preguntó por la primera');
    igual(m.clientes.map(c => [c.url, c.opciones]), [[URL, { auth: { persistSession: false, autoRefreshToken: false } }], [URL, { auth: { persistSession: false, autoRefreshToken: false } }]], 'clientes sin sesión guardada');
    // Con espacios o un salto de línea alrededor se usa sin ellos
    igual(await elegida(montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: ' ' + A + '\n' }, [A])), [A, 'antigua'], 'recortada');
  });

  await prueba('sin SUPABASE_SERVICE_ROLE_KEY, o si la base ya no la reconoce: todas las de SUPABASE_SECRET_KEYS, «default» primero y las demás por nombre', async () => {
    const todas = JSON.stringify({ ccc: C, bbb: B, default: D });
    let m = montar({ SUPABASE_URL: URL, SUPABASE_SECRET_KEYS: todas }, [C]);
    igual(m.claves(), [{ clave: D, origen: 'nueva' }, { clave: B, origen: 'nueva' }, { clave: C, origen: 'nueva' }], 'orden de las candidatas');
    igual(await elegida(m), [C, 'nueva'], 'se llega hasta la última');
    igual(m.preguntas, [D, B, C], 'se preguntó por todas, en orden');
    // La variable antigua existe pero la base ya no la reconoce (claves antiguas desactivadas)
    m = montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A, SUPABASE_SECRET_KEYS: todas }, [B]);
    igual([await elegida(m), m.preguntas], [[B, 'nueva'], [A, D, B]], 'pasa sola a las de SUPABASE_SECRET_KEYS');
    // Una sola clave y con un nombre cualquiera
    m = montar({ SUPABASE_URL: URL, SUPABASE_SECRET_KEYS: JSON.stringify({ 'zzz nombre raro': B }) }, [B]);
    igual(await elegida(m), [B, 'nueva'], 'clave con nombre que no es default');
    // Variable vacía cuenta como ausente
    igual(await elegida(montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: '   ', SUPABASE_SECRET_KEYS: JSON.stringify({ x: B }) }, [B])), [B, 'nueva'], 'variable en blanco');
  });

  await prueba('como en producción hoy: las dos variables con la misma clave y la de SUPABASE_SECRET_KEYS sin llamarse «default»', async () => {
    const env = { SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A, SUPABASE_SECRET_KEYS: JSON.stringify({ zzz_otro_nombre: A }) };
    let m = montar(env, [A]);
    igual([m.claves(), await elegida(m), m.preguntas], [[{ clave: A, origen: 'antigua' }], [A, 'antigua'], [A]], 'hoy: una sola candidata, sin repetirla');
    // El día que retiren SUPABASE_SERVICE_ROLE_KEY: la misma clave llega por la otra variable
    m = montar({ SUPABASE_URL: URL, SUPABASE_SECRET_KEYS: env.SUPABASE_SECRET_KEYS }, [A]);
    igual([await elegida(m), m.preguntas], [[A, 'nueva'], [A]], 'sin la variable antigua');
  });

  await prueba('SUPABASE_SECRET_KEYS ausente, vacía o con otro formato no rompe nada; valores que no son texto se saltan', async () => {
    for(const valor of [undefined, '', 'zzz no es json', 'null', '42', '"texto"', '[]', '["' + B + '"]', '{}', '{"default":42}', '{"default":null,"x":{"y":"' + B + '"}}', '{"default":"   "}']){
      const m = montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A, SUPABASE_SECRET_KEYS: valor }, [A, B]);
      igual([m.claves(), await elegida(m)], [[{ clave: A, origen: 'antigua' }], [A, 'antigua']], 'valor ' + JSON.stringify(valor));
    }
    // Las demasiado cortas o demasiado largas ni se preguntan
    const m = montar({ SUPABASE_URL: URL, SUPABASE_SECRET_KEYS: JSON.stringify({ a: 'corta', b: 'x'.repeat(2049), c: B }) }, ['corta', 'x'.repeat(2049), B]);
    igual([await elegida(m), m.preguntas], [[B, 'nueva'], [B]], 'longitudes');
  });

  await prueba('sin ninguna clave que la base reconozca: null, con un texto de error que dice qué falta y ningún valor', async () => {
    for(const [env, validas] of [[{ SUPABASE_URL: URL }, [A]], [{ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A, SUPABASE_SECRET_KEYS: JSON.stringify({ default: D, bbb: B }) }, []]]){
      const m = montar(env, validas);
      igual(await elegida(m), null, 'sin clave válida');
      assert(/SUPABASE_SERVICE_ROLE_KEY/.test(m.sinClave) && /SUPABASE_SECRET_KEYS/.test(m.sinClave) && ![A, B, C, D].some(k => m.sinClave.includes(k)), 'texto del error: ' + m.sinClave);
    }
    // Si la base no responde o lanza, la clave no se da por buena
    const lanza = montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A }, [A], { rpc: async () => { throw new Error('zzz sin red'); } });
    igual(await elegida(lanza), null, 'la base lanza');
    const rara = montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A }, [A], { rpc: async () => ({ data: 'OK', error: null }) });
    igual(await elegida(rara), null, 'respuesta que no es exactamente ok');
  });

  await prueba('la elección se recuerda cinco minutos; después se vuelve a preguntar y puede cambiar', async () => {
    const validas = [A];
    const m = montar({ SUPABASE_URL: URL, SUPABASE_SERVICE_ROLE_KEY: A, SUPABASE_SECRET_KEYS: JSON.stringify({ x: B }) }, validas);
    igual(await elegida(m), [A, 'antigua'], 'primera vez');
    m.reloj.t += 4 * 60 * 1000; validas.length = 0; validas.push(B);
    igual([await elegida(m), m.preguntas], [[A, 'antigua'], [A]], 'a los 4 minutos no vuelve a preguntar');
    m.reloj.t += 2 * 60 * 1000;
    igual([await elegida(m), m.preguntas], [[B, 'nueva'], [A, A, B]], 'a los 6 minutos pregunta otra vez y cambia sola');
  });

  resumen();
})();
