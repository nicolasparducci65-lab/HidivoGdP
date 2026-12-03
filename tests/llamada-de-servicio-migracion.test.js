// Migración 20261203_llamada_de_servicio.sql ejecutada de verdad en un Postgres embebido
// (pglite): solo service_role puede ejecutar la función, que devuelve 'ok' y nada más; no eleva
// privilegios; se puede repetir; su prueba interna no deja nada aplicado si los permisos quedan
// mal; y la reversión de la cabecera funciona.
//
// Los roles anon, authenticated y service_role y los privilegios por defecto del esquema public
// son los de Supabase: las funciones nuevas nacen ejecutables por PUBLIC y por los tres. Nunca
// toca producción ni la red.
//
//   node llamada-de-servicio-migracion.test.js
//
// Requiere @electric-sql/pglite (cd tests && npm install --no-save @electric-sql/pglite).
// Si falta, la prueba FALLA (código 1); para omitirla a sabiendas: OMITIR_PGLITE=1.
'use strict';
const path = require('path');
const { RAIZ, leer, prueba, resumen, assert } = require('./lib/arnes');

let PGlite;
try{ ({ PGlite } = require('@electric-sql/pglite')); }
catch{
  const COMO = 'cd tests && npm install --no-save @electric-sql/pglite';
  if(process.env.OMITIR_PGLITE === '1'){
    console.log('  – OMITIDA a propósito (OMITIR_PGLITE=1): la migración 20261203 NO se ha probado. Falta @electric-sql/pglite (' + COMO + ')');
    process.exit(0);
  }
  console.error('  ✗ llamada-de-servicio-migracion: falta @electric-sql/pglite y la migración no se puede probar.\n' +
    '      Instálalo con:  ' + COMO + '\n' +
    '      o, para omitir esta prueba a sabiendas, define la variable OMITIR_PGLITE=1.');
  process.exit(1);
}

const MIGRACION = leer(path.join(RAIZ, 'supabase', 'migrations', '20261203_llamada_de_servicio.sql')).replace(/\r\n/g, '\n');
const FN = 'public.llamada_de_servicio()';

const BASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
`;

// La base montada se guarda una vez y cada prueba parte de una copia: «previa» = solo los roles;
// «lista» = además la migración aplicada DOS veces.
let copiaPrevia = null, copiaLista = null;
async function montar(){
  const db = new PGlite();
  try{
    await db.exec(BASE);
    copiaPrevia = await db.dumpDataDir('none');
    await db.exec(MIGRACION);
    await db.exec(MIGRACION);
    copiaLista = await db.dumpDataDir('none');
  } finally{ await db.close(); }
}
// Cada prueba trabaja sobre una copia y la cierra SIEMPRE: una base abierta deja el proceso sin terminar.
async function con(copia, fn){
  const db = new PGlite({ loadDataDir: copia });
  await db.waitReady;
  try{ return await fn(db); } finally{ await db.close().catch(() => {}); }
}
const conPrevia = fn => con(copiaPrevia, fn);
const conLista = fn => con(copiaLista, fn);

const uno = async (db, sql) => (await db.query(sql)).rows[0];
const existe = async db => (await uno(db, `select to_regprocedure('${FN}') is not null as hay`)).hay;
async function como(db, rol, fn){
  await db.exec(`set role ${rol};`);
  try{ return await fn(); } finally{ await db.exec(`reset role;`); }
}
async function falla(fn){ try{ await fn(); return null; }catch(e){ return e; } }
function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

(async () => {
  console.log('llamada-de-servicio-migracion.test.js');
  await montar();

  await prueba('se aplica dos veces seguidas; service_role la ejecuta y recibe ok', () => conLista(async db => {
    igual(await existe(db), true, 'la función existe');
    igual((await uno(db, `select count(*)::int as n from pg_proc where proname = 'llamada_de_servicio'`)).n, 1, 'una sola función con ese nombre');
    igual((await como(db, 'service_role', () => uno(db, `select public.llamada_de_servicio() as r`))).r, 'ok', 'service_role');
    igual((await como(db, 'service_role', () => uno(db, `select * from public.llamada_de_servicio() as r`))).r, 'ok', 'service_role, como la llama la API');
  }));

  await prueba('permisos: PUBLIC, anon y authenticated no pueden ejecutarla, ni un rol creado después', () => conLista(async db => {
    igual(await uno(db, `select has_function_privilege('public', '${FN}', 'execute') as publico, has_function_privilege('anon', '${FN}', 'execute') as anon,
      has_function_privilege('authenticated', '${FN}', 'execute') as authenticated, has_function_privilege('service_role', '${FN}', 'execute') as service_role`),
      { publico: false, anon: false, authenticated: false, service_role: true }, 'privilegios');
    await db.exec(`create role zzz_rol_nuevo; grant usage on schema public to zzz_rol_nuevo;`);
    for(const rol of ['anon', 'authenticated', 'zzz_rol_nuevo']){
      for(const sql of [`select public.llamada_de_servicio()`, `select * from public.llamada_de_servicio()`]){
        const e = await falla(() => como(db, rol, () => db.query(sql)));
        assert(e && e.code === '42501' && /permission denied for function llamada_de_servicio/.test(e.message), rol + ' pudo ejecutar: ' + sql + ' → ' + (e && e.message));
      }
    }
  }));

  await prueba('no eleva privilegios ni toca nada: SECURITY INVOKER, search_path fijo, sin argumentos, solo devuelve ok', () => conLista(async db => {
    igual(await uno(db, `select p.prosecdef as definer, p.proconfig as config, l.lanname as lenguaje, p.provolatile as volatilidad,
        pg_get_function_result(p.oid) as devuelve, pg_get_function_arguments(p.oid) as argumentos
      from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = '${FN}'::regprocedure`),
      { definer: false, config: ['search_path=pg_catalog, pg_temp'], lenguaje: 'sql', volatilidad: 's', devuelve: 'text', argumentos: '' }, 'definición');
    const cuerpo = (await uno(db, `select prosrc from pg_proc where oid = '${FN}'::regprocedure`)).prosrc;
    igual(cuerpo.replace(/\s+/g, ' ').trim(), `select 'ok'::text;`, 'cuerpo');
    // Con el search_path de la sesión cambiado y una función del mismo nombre en otro esquema, sigue siendo esta
    await db.exec(`create schema zzz; create function zzz.llamada_de_servicio() returns text language sql as $$ select 'impostora'::text $$;
      grant usage on schema zzz to service_role; grant execute on function zzz.llamada_de_servicio() to service_role; set search_path to zzz, public;`);
    igual((await como(db, 'service_role', () => uno(db, `select public.llamada_de_servicio() as r`))).r, 'ok', 'la de public, con su esquema');
  }));

  await prueba('la prueba interna de la migración no deja nada aplicado si los permisos o la definición quedan mal', async () => {
    const REVOKE = `revoke all on function ${FN} from public, anon, authenticated;`;
    const GRANT = `grant execute on function ${FN} to service_role;`;
    assert(MIGRACION.includes(REVOKE) && MIGRACION.includes(GRANT) && MIGRACION.includes('  security invoker\n') && MIGRACION.includes("  select 'ok'::text;\n"), 'la migración tiene las líneas que esta prueba altera');
    const malas = [
      ['sin revocar nada',            m => m.replace(REVOKE, ''), /Permisos mal puestos: public puede ejecutar/, '42501'],
      ['revocando solo a PUBLIC',     m => m.replace(REVOKE, `revoke all on function ${FN} from public;`), /Permisos mal puestos: anon puede ejecutar/, '42501'],
      ['olvidando authenticated',     m => m.replace(REVOKE, `revoke all on function ${FN} from public, anon;`), /Permisos mal puestos: authenticated puede ejecutar/, '42501'],
      ['sin permiso de service_role', m => m.replace(REVOKE, `revoke all on function ${FN} from public, anon, authenticated, service_role;`).replace(GRANT, ''), /service_role no puede ejecutar/, '42501'],
      ['como SECURITY DEFINER',       m => m.replace('  security invoker\n', '  security definer\n'), /no debe ser SECURITY DEFINER/, null],
      ['devolviendo otra cosa',       m => m.replace("  select 'ok'::text;\n", "  select 'si'::text;\n"), /no devuelve ok/, null]
    ];
    for(const [caso, alterar, patron, codigo] of malas){
      const mala = alterar(MIGRACION);
      assert(mala !== MIGRACION, caso + ': la migración no se alteró');
      await conPrevia(async db => {
        const e = await falla(() => db.exec(mala));
        assert(e && patron.test(e.message) && (codigo === null || e.code === codigo), caso + ': la migración mal hecha se aplicó o falló por otra cosa: ' + (e && (e.code + ' ' + e.message)));
        await db.exec('rollback;');
        igual(await existe(db), false, caso + ': no queda la función');
      });
    }
  });

  await prueba('reversión: el drop de la cabecera la quita y se puede repetir; volver a aplicar la deja igual', () => conLista(async db => {
    const m = /^--\s+(drop function if exists public\.llamada_de_servicio\(\);)$/m.exec(MIGRACION);
    assert(m, 'la cabecera de la migración trae la orden de reversión');
    await db.exec(m[1]);
    igual(await existe(db), false, 'tras el drop');
    await db.exec(m[1]);                                  // repetir no falla
    const e = await falla(() => como(db, 'service_role', () => db.query(`select public.llamada_de_servicio()`)));
    assert(e && e.code === '42883', 'sin la función, la llamada falla con «no existe» (las Edge Functions lo tratan como clave no válida): ' + (e && e.code));
    await db.exec(MIGRACION);
    igual((await como(db, 'service_role', () => uno(db, `select public.llamada_de_servicio() as r`))).r, 'ok', 'aplicada de nuevo');
  }));

  await prueba('el archivo no lleva valores: ni secretos, ni claves, ni identificadores reales', () => {
    assert(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(MIGRACION), 'sin UUID');
    assert(!/\b[0-9a-f]{32,}\b/i.test(MIGRACION), 'sin cadenas hexadecimales largas');
    assert(!/eyJ[A-Za-z0-9_-]{8,}|sb_(secret|publishable)_[A-Za-z0-9]|sbp_[A-Za-z0-9]/.test(MIGRACION), 'sin claves ni tokens');
    assert(!/supabase\.co/.test(MIGRACION), 'sin la URL del proyecto');
    assert(/^begin;$/m.test(MIGRACION) && /^commit;$/m.test(MIGRACION), 'va en una transacción');
    igual(MIGRACION.slice(MIGRACION.indexOf('\ncommit;') + 8).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('--')), ["notify pgrst, 'reload schema';"], 'después del commit');
  });

  resumen();
})();
