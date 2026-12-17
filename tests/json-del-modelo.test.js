// Lectura del JSON que devuelve el modelo en extraer-contrato y procesar-observacion-voz.
// Reproduce el 502 del 17-dic-2026 («JSON inválido del modelo», con la respuesta dentro de un
// bloque ```json) ejecutando las funciones COMPLETAS (tipos quitados con node:module; Deno,
// createClient, Storage y la API del modelo simulados) y comprueba que:
//   1) el bloque «JSON del modelo» es idéntico en las dos funciones;
//   2) un JSON COMPLETO envuelto en ```json, con texto alrededor o con BOM se lee bien a la primera:
//      el envoltorio no era el problema;
//   3) un JSON cortado (max_tokens) o mal formado se vuelve a pedir UNA vez, y si la segunda sale
//      bien la función responde 200;
//   4) si las dos salen mal responde 502 con un texto claro, tras exactamente dos llamadas;
//   5) si el primer intento tardó demasiado no se reintenta;
//   6) un error o una negativa del modelo no se reintentan;
//   7) al registro va la FORMA de la respuesta (stop_reason, tokens, longitud), nunca su contenido;
//   8) extraer-contrato pide 8.000 tokens de margen (antes 4.000).
// Datos sintéticos (ZZZ).
//
//   node json-del-modelo.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');
const { RAIZ, leer, crearSb, prueba, resumen, assert } = require('./lib/arnes');

const FUNCIONES = ['extraer-contrato', 'procesar-observacion-voz'];
const fuente = slug => leer(path.join(RAIZ, 'supabase', 'functions', slug, 'index.ts')).replace(/\r\n/g, '\n');
const RE_BLOQUE = /\/\/ ── INICIO JSON del modelo[^\n]*\n[\s\S]*?\/\/ ── FIN JSON del modelo ──\n/;
const bloqueDe = slug => { const m = RE_BLOQUE.exec(fuente(slug)); assert(m, slug + ': no tiene el bloque «JSON del modelo»'); return m[0]; };

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

const P = 'a1000000-0000-4000-8000-000000000001', ARCH = 'b1000000-0000-4000-8000-000000000001';
const CLAVE = 'zzz-clave-de-servicio-sintetica';
// Lo que devuelve bien cada función, y la respuesta del modelo que lo produce
const BUENO = {
  'extraer-contrato': { descripcion_archivo: 'ZZZ contrato de prueba', proyecto: { nombre: 'ZZZ Obra', monto_contrato: 1234.5 }, garantias: [{ tipo: 'fiel_cumplimiento' }], datos_no_mapeados: { nota: 'ZZZ con } llave y ``` comillas raras' } },
  'procesar-observacion-voz': { titulo: 'ZZZ falta señalización', descripcion: 'ZZZ en el acceso norte {sector 2}', reincidencia: null },
};
const ESPERADO = {
  'extraer-contrato': { datos: BUENO['extraer-contrato'] },
  'procesar-observacion-voz': { titulo: 'ZZZ falta señalización', descripcion: 'ZZZ en el acceso norte {sector 2}', reincidencia: null },
};
const SECRETO_DEL_TEXTO = 'ZZZ-DATO-DEL-CONTRATO-QUE-NO-DEBE-SALIR';
const PEDIDO = { 'extraer-contrato': { proyecto_id: P, archivo_id: ARCH }, 'procesar-observacion-voz': { proyecto_id: P, texto_dictado: 'zzz dictado de prueba' } };

// Respuestas del modelo
const modelo = (texto, extra = {}) => ({ ok: true, status: 200, cuerpo: { content: [{ type: 'text', text: texto }], stop_reason: 'end_turn', usage: { output_tokens: Math.ceil(texto.length / 4) }, ...extra } });
const completoEnBloque = slug => modelo('```json\n' + JSON.stringify(BUENO[slug], null, 2) + '\n```');
// Como el 17-dic: empieza por ```json y no llega a cerrarse (cortada por max_tokens)
const cortado = slug => modelo('```json\n' + JSON.stringify({ ...BUENO[slug], relleno: SECRETO_DEL_TEXTO }, null, 2).slice(0, -25), { stop_reason: 'max_tokens', usage: { output_tokens: 4000 } });
const malFormado = () => modelo('{ "titulo": "' + SECRETO_DEL_TEXTO + '", "sin cerrar": [1, 2, }');

// Monta la función. `respuestas`: lo que contesta la API del modelo en cada llamada (en orden);
// `tarda`: milisegundos que «dura» cada llamada (el reloj es de mentira).
function montar(slug, respuestas, { tarda = [] } = {}){
  const reloj = { t: 1000000 }, consola = [], pedidos = [];
  const fx = {
    perfiles: [{ id: 'zzz-adm', rol: 'admin' }],
    proyectos: [{ id: P, nombre: 'ZZZ Obra', contratista: 'ZZZ' }],
    proyecto_miembros: [], observaciones: [], libro_obra: [],
    archivos: [{ id: ARCH, proyecto_id: P, nombre: 'zzz.pdf', tipo: 'application/pdf', url: 'https://zzz.test/storage/v1/object/public/hidivo-archivos/contratos/zzz.pdf' }],
  };
  const sb = crearSb(fx, { auth: { getUser: async t => (t === 'tok-admin' ? { data: { user: { id: 'zzz-adm' } }, error: null } : { data: { user: null }, error: { message: 'invalid JWT' } }) } });
  const cliente = { ...sb, rpc: async n => (n === 'llamada_de_servicio' ? { data: 'ok', error: null } : { data: null, error: { code: 'PGRST202' } }),
    storage: { from: () => ({ download: async () => ({ data: { arrayBuffer: async () => new Uint8Array([37, 80, 68, 70]).buffer }, error: null }) }) } };
  const anotar = (...a) => consola.push(a.map(x => (x && x.stack) || (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  let manejador = null;
  const ctx = {
    console: { log: anotar, info: anotar, warn: anotar, error: anotar },
    Response, URL, JSON, Object, Array, String, Number, Math, Promise, Error, Uint8Array, btoa, decodeURIComponent,
    Date: { now: () => reloj.t },
    __crear: () => cliente,
    Deno: { env: { get: k => ({ SUPABASE_URL: 'https://zzz.test', SUPABASE_SERVICE_ROLE_KEY: CLAVE, ANTHROPIC_API_KEY: 'zzz-clave-ia' })[k] }, serve: h => { manejador = h; } },
    fetch: async (url, opciones) => {
      assert(String(url).includes('api.anthropic.com'), 'solo se llama a la API del modelo: ' + url);
      const n = pedidos.length;
      pedidos.push(JSON.parse(opciones.body));
      reloj.t += tarda[n] || 1000;
      const r = respuestas[Math.min(n, respuestas.length - 1)];
      return { ok: r.ok, status: r.status, json: async () => r.cuerpo, text: async () => r.texto || '' };
    },
  };
  vm.createContext(ctx);
  const js = stripTypeScriptTypes(fuente(slug)).replace(/^import \{ createClient \} from [^\n]+$/m, 'const createClient = (...a) => globalThis.__crear(...a);');
  vm.runInContext(js, ctx, { filename: slug + '.js' });
  assert(typeof manejador === 'function', slug + ': Deno.serve recibió el manejador');
  const invocar = async () => {
    const resp = await manejador(new Request('https://zzz.test/functions/v1/' + slug, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-admin' }, body: JSON.stringify(PEDIDO[slug]) }));
    const texto = await resp.text();
    return { status: resp.status, texto, cuerpo: JSON.parse(texto) };
  };
  return { invocar, pedidos, consola, ctx };
}

(async () => {
  console.log('json-del-modelo.test.js');

  await prueba('el bloque «JSON del modelo» es idéntico en las dos funciones', () => {
    igual(bloqueDe('extraer-contrato') === bloqueDe('procesar-observacion-voz'), true, 'mismo texto');
  });

  await prueba('lectura: el envoltorio ```json, el texto alrededor y el BOM no estorban; cortado, mal formado, vacío o lista no valen', () => {
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(stripTypeScriptTypes(bloqueDe('extraer-contrato')) + '\nglobalThis.leer = leerJSONDelModelo; globalThis.forma = formaDeLaRespuesta;', ctx);
    const obj = BUENO['extraer-contrato'], j = JSON.stringify(obj, null, 2);
    const bien = ['```json\n' + j + '\n```', '```\n' + j + '\n```', '```JSON\n' + j + '```', j, '﻿' + j, 'Aquí está el resultado:\n```json\n' + j + '\n```\nEspero que sirva.', '  \n' + j + '\n\n', 'Claro. ' + j];
    for(const t of bien) igual(ctx.leer(t), { ok: true, datos: obj }, 'se lee: ' + JSON.stringify(t.slice(0, 24)));
    const mal = [['```json\n' + j.slice(0, -25), 'JSON no válido'], ['```json\n' + j.slice(0, 40), 'JSON no válido'], ['{ "a": 1, }', 'JSON no válido'], ['', 'respuesta vacía'], ['   ', 'respuesta vacía'],
      ['```json\n```', 'respuesta vacía'], ['no hay json aquí', 'JSON no válido'], ['[1, 2, 3]', 'el JSON no es un objeto'], ['"texto"', 'el JSON no es un objeto'], ['null', 'el JSON no es un objeto'], ['42', 'el JSON no es un objeto']];
    for(const [t, motivo] of mal) igual(ctx.leer(t), { ok: false, motivo }, 'no vale: ' + JSON.stringify(t.slice(0, 24)));
    // La forma de la respuesta dice lo necesario para distinguir el corte, sin contenido
    const f = ctx.forma({ stop_reason: 'max_tokens', usage: { output_tokens: 4000 } }, '```json\n{"a":"' + SECRETO_DEL_TEXTO + '"');
    igual(f, 'stop_reason=max_tokens, tokens de salida=4000, caracteres=' + ('```json\n{"a":"' + SECRETO_DEL_TEXTO + '"').length + ', empieza con bloque de código=sí, termina en llave o cierre de bloque=no', 'forma');
    assert(!f.includes(SECRETO_DEL_TEXTO), 'la forma no lleva contenido');
    igual(ctx.forma(null, '{"a":1}\n```'), 'stop_reason=desconocido, tokens de salida=desconocido, caracteres=11, empieza con bloque de código=no, termina en llave o cierre de bloque=sí', 'forma sin datos');
  });

  for(const slug of FUNCIONES){
    await prueba(slug + ': un JSON completo dentro de ```json se lee a la primera (el envoltorio no era el problema)', async () => {
      const f = montar(slug, [completoEnBloque(slug)]);
      const r = await f.invocar();
      igual([r.status, r.cuerpo, f.pedidos.length, f.consola], [200, ESPERADO[slug], 1, []], 'respuesta');
    });

    await prueba(slug + ': como el 17-dic, la primera respuesta sale cortada dentro de ```json → se pide otra vez y responde 200', async () => {
      const f = montar(slug, [cortado(slug), completoEnBloque(slug)]);
      const r = await f.invocar();
      igual([r.status, r.cuerpo, f.pedidos.length], [200, ESPERADO[slug], 2], 'respuesta tras el reintento');
      igual(f.consola.length, 1, 'una línea en el registro: ' + f.consola);
      assert(new RegExp('^' + slug + ': respuesta del modelo no legible \\(intento 1 de 2\\): JSON no válido; stop_reason=max_tokens, tokens de salida=4000, caracteres=\\d+, empieza con bloque de código=sí, termina en llave o cierre de bloque=no$').test(f.consola[0]), 'el registro dice la forma: ' + f.consola[0]);
      assert(!f.consola.join('\n').includes('ZZZ') && !r.texto.includes(SECRETO_DEL_TEXTO), 'ni el registro ni la respuesta llevan contenido del modelo fallido');
      igual(JSON.stringify(f.pedidos[0]), JSON.stringify(f.pedidos[1]), 'el reintento pide exactamente lo mismo');
    });

    await prueba(slug + ': si las dos respuestas salen mal → 502 con un texto claro, tras exactamente dos llamadas', async () => {
      for(const [que, respuestas, texto] of [
        ['mal formado', [malFormado(), malFormado()], 'La respuesta del modelo no fue un JSON válido. Vuelve a intentarlo.'],
        ['cortado dos veces', [cortado(slug), cortado(slug)], slug === 'extraer-contrato' ? 'El modelo no terminó de escribir los datos del contrato (respuesta cortada). Vuelve a intentarlo.' : 'La respuesta del modelo no fue un JSON válido. Vuelve a intentarlo.'],
        ['vacío', [modelo(''), modelo('   ')], 'La respuesta del modelo no fue un JSON válido. Vuelve a intentarlo.'],
        ['una lista', [modelo('[1,2]'), modelo('[1,2]')], 'La respuesta del modelo no fue un JSON válido. Vuelve a intentarlo.'],
      ]){
        const f = montar(slug, respuestas);
        const r = await f.invocar();
        igual([r.status, r.cuerpo, f.pedidos.length, f.consola.length], [502, { error: texto }, 2, 2], que);
        assert(!f.consola.join('\n').includes(SECRETO_DEL_TEXTO) && !r.texto.includes(SECRETO_DEL_TEXTO), que + ': sin contenido del modelo en el registro ni en la respuesta');
        assert(/intento 2 de 2/.test(f.consola[1]), que + ': segunda línea del registro: ' + f.consola[1]);
      }
    });

    await prueba(slug + ': si el primer intento tardó demasiado no se reintenta', async () => {
      const tope = slug === 'extraer-contrato' ? 60000 : 30000;
      const lento = montar(slug, [cortado(slug), completoEnBloque(slug)], { tarda: [tope + 1] });
      const r = await lento.invocar();
      igual([r.status, lento.pedidos.length], [502, 1], 'una sola llamada');
      assert(lento.consola.some(l => /no se reintenta, el primer intento tardó demasiado/.test(l)), 'lo dice en el registro: ' + lento.consola);
      // Justo en el tope todavía se reintenta
      const justo = montar(slug, [cortado(slug), completoEnBloque(slug)], { tarda: [tope] });
      igual([(await justo.invocar()).status, justo.pedidos.length], [200, 2], 'en el tope exacto');
    });

    await prueba(slug + ': un error o una negativa del modelo no se reintentan', async () => {
      const caido = montar(slug, [{ ok: false, status: 529, texto: 'zzz overloaded' }]);
      const r1 = await caido.invocar();
      igual([r1.status, r1.cuerpo, caido.pedidos.length], [502, { error: 'Error del servicio de IA (529)' }, 1], 'servicio caído');
      const niega = montar(slug, [modelo('', { stop_reason: 'refusal' })]);
      const r2 = await niega.invocar();
      igual([r2.status, niega.pedidos.length], [422, 1], 'negativa');
    });
  }

  await prueba('extraer-contrato pide 8.000 tokens de margen y procesar-observacion-voz, 1.500; el modelo no cambia', async () => {
    const e = montar('extraer-contrato', [completoEnBloque('extraer-contrato')]); await e.invocar();
    igual([e.pedidos[0].max_tokens, e.pedidos[0].model, e.pedidos[0].messages[0].content[0].type], [8000, 'claude-sonnet-5', 'document'], 'extraer-contrato');
    const v = montar('procesar-observacion-voz', [completoEnBloque('procesar-observacion-voz')]); await v.invocar();
    igual([v.pedidos[0].max_tokens, v.pedidos[0].model], [1500, 'claude-sonnet-5'], 'procesar-observacion-voz');
  });

  await prueba('fuente: ninguna de las dos escribe en el registro el texto del modelo', () => {
    for(const slug of FUNCIONES){
      const codigo = fuente(slug).split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
      assert(!/console\.(error|log|warn)\([^)]*texto\.slice/.test(codigo), slug + ': sigue escribiendo un trozo de la respuesta del modelo en el registro');
      igual((codigo.match(/JSON\.parse\(limpiarJSON\(/g) || []).length, 0, slug + ': ya no lee el JSON por su cuenta (usa leerJSONDelModelo)');
      assert(/leerJSONDelModelo\(texto\)/.test(codigo) && /intento <= 2/.test(codigo), slug + ': lee con leerJSONDelModelo y reintenta una vez');
    }
  });

  resumen();
})();
