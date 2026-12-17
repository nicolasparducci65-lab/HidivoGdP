// Migración 20261217_observaciones_insert_sin_residente.sql ejecutada de verdad en un Postgres
// embebido (pglite), con la tabla, la seguridad por filas y las cuatro políticas de observaciones
// tal como están en producción (leídas el 17-dic-2026). Comprueba que después de aplicarla:
//   1) el residente ya no puede insertar una observación; admin global, admin del proyecto y
//      fiscalizador sí; visualizador, cliente y quien no es miembro siguen sin poder;
//   2) leer, actualizar y borrar siguen igual para todos, y las observaciones que ya existían
//      (también las creadas por un residente) no se tocan;
//   3) se puede repetir sin cambiar nada más;
//   4) si la política falta o no tiene la forma esperada, no cambia nada y lo dice;
//   5) la vuelta atrás escrita en el archivo deja la política como estaba.
//
// pglite no trae las funciones de rol de la app: se montan DOBLES de sst_es_admin_global() y
// sst_rol_en_proyecto(uuid) que leen el rol de una variable de la sesión. Identificadores
// sintéticos. Nunca toca producción ni la red.
//
//   node observaciones-insert-migracion.test.js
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
    console.log('  – OMITIDA a propósito (OMITIR_PGLITE=1): la migración 20261217 NO se ha probado. Falta @electric-sql/pglite (' + COMO + ')');
    process.exit(0);
  }
  console.error('  ✗ observaciones-insert-migracion: falta @electric-sql/pglite y la migración no se puede probar.\n' +
    '      Instálalo con:  ' + COMO + '\n' +
    '      o, para omitir esta prueba a sabiendas, define la variable OMITIR_PGLITE=1.');
  process.exit(1);
}

const MIGRACION = leer(path.join(RAIZ, 'supabase', 'migrations', '20261217_observaciones_insert_sin_residente.sql')).replace(/\r\n/g, '\n');
const P = 'a1000000-0000-4000-8000-000000000001';
const CHECK_ANTES = `((select public.sst_es_admin_global()) or public.sst_rol_en_proyecto(proyecto_id) = any (array['admin','fiscalizador','residente']))`;

// La tabla y sus cuatro políticas como en producción. El rol en el proyecto y el de admin global
// salen de variables de la sesión (zzz.rol, zzz.admin_global).
const BASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  grant usage on schema public to anon, authenticated, service_role;

  create function public.sst_es_admin_global() returns boolean language sql stable security definer as
    $$ select coalesce(current_setting('zzz.admin_global', true), '') = 'si' $$;
  create function public.sst_rol_en_proyecto(pid uuid) returns text language sql stable security definer as
    $$ select nullif(current_setting('zzz.rol', true), '') $$;

  create table public.observaciones (id uuid primary key default gen_random_uuid(), proyecto_id uuid not null, numero int, titulo text, estado text default 'abierta', creado_por uuid);
  alter table public.observaciones enable row level security;
  grant select, insert, update, delete on public.observaciones to authenticated;

  create policy ola2_select on public.observaciones for select to authenticated
    using ((select public.sst_es_admin_global()) or public.sst_rol_en_proyecto(proyecto_id) is not null);
  create policy ola2_insert on public.observaciones for insert to authenticated
    with check ${CHECK_ANTES};
  create policy ola2_update on public.observaciones for update to authenticated
    using ((select public.sst_es_admin_global()) or public.sst_rol_en_proyecto(proyecto_id) = any (array['admin','fiscalizador']))
    with check ((select public.sst_es_admin_global()) or public.sst_rol_en_proyecto(proyecto_id) = any (array['admin','fiscalizador']));
  create policy ola2_delete on public.observaciones for delete to authenticated
    using ((select public.sst_es_admin_global()) or public.sst_rol_en_proyecto(proyecto_id) = 'admin');

  insert into public.observaciones (proyecto_id, numero, titulo) values ('${P}', 1, 'ZZZ de un fiscalizador'), ('${P}', 2, 'ZZZ creada en su día por un residente');
`;

let copiaPrevia = null, copiaLista = null;
const AVISOS = [];
const anotar = n => AVISOS.push(String(n && n.message));
async function montar(){
  const db = new PGlite();
  try{
    await db.exec(BASE);
    copiaPrevia = await db.dumpDataDir('none');
    await db.exec(MIGRACION, { onNotice: anotar });
    copiaLista = await db.dumpDataDir('none');
  } finally{ await db.close(); }
}
async function con(copia, fn){
  const db = new PGlite({ loadDataDir: copia });
  await db.waitReady;
  try{ return await fn(db); } finally{ await db.close().catch(() => {}); }
}
const conPrevia = fn => con(copiaPrevia, fn);
const conLista = fn => con(copiaLista, fn);
const uno = async (db, sql, params) => (await db.query(sql, params, { onNotice: anotar })).rows[0];
async function falla(fn){ try{ await fn(); return null; }catch(e){ return e; } }
function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }
// Ejecuta `fn` como un usuario con sesión: `rol` es su rol en el proyecto (null = no es miembro).
async function como(db, rol, fn, { adminGlobal = false } = {}){
  await db.exec(`set zzz.rol = '${rol || ''}'; set zzz.admin_global = '${adminGlobal ? 'si' : ''}'; set role authenticated;`);
  try{ return await fn(); } finally{ await db.exec(`reset role; set zzz.rol = ''; set zzz.admin_global = '';`); }
}
const insertar = (db, n) => db.query(`insert into public.observaciones (proyecto_id, numero, titulo) values ($1, $2, 'ZZZ nueva')`, [P, n]);
const politicas = async db => (await db.query(`select policyname, cmd, roles::text as roles, coalesce(qual,'') as qual, coalesce(with_check,'') as chk from pg_policies where schemaname='public' and tablename='observaciones' order by policyname`)).rows;
const total = async db => (await uno(db, `select count(*)::int as n from public.observaciones`)).n;
const esRls = e => !!e && /row-level security/.test(e.message);

(async () => {
  console.log('observaciones-insert-migracion.test.js');
  await montar();

  await prueba('antes de la migración el residente puede crear una observación (es lo que hay hoy en producción)', () => conPrevia(async db => {
    igual(await como(db, 'residente', () => falla(() => insertar(db, 10))), null, 'residente');
    igual(await total(db), 3, 'filas');
  }));

  await prueba('después: el residente ya no puede insertar; admin global, admin del proyecto y fiscalizador sí', () => conLista(async db => {
    const e = await como(db, 'residente', () => falla(() => insertar(db, 10)));
    assert(esRls(e), 'residente: la base lo rechaza por la seguridad por filas: ' + (e && e.message));
    igual(await total(db), 2, 'no se creó nada');
    igual(await como(db, 'fiscalizador', () => falla(() => insertar(db, 11))), null, 'fiscalizador');
    igual(await como(db, 'admin', () => falla(() => insertar(db, 12))), null, 'admin del proyecto');
    igual(await como(db, null, () => falla(() => insertar(db, 13)), { adminGlobal: true }), null, 'admin global sin ser miembro');
    igual(await total(db), 5, 'tres filas nuevas');
    for(const rol of ['visualizador', 'cliente', 'tecnico_sst', null]){
      assert(esRls(await como(db, rol, () => falla(() => insertar(db, 20)))), (rol || 'no miembro') + ': sigue sin poder insertar');
    }
    // Un residente que además fuera admin global entra por admin global
    igual(await como(db, 'residente', () => falla(() => insertar(db, 14)), { adminGlobal: true }), null, 'residente y admin global');
  }));

  await prueba('leer, actualizar y borrar siguen igual; las observaciones que ya existían no se tocan', async () => {
    const antes = await conPrevia(politicas), despues = await conLista(politicas);
    igual(despues.filter(p => p.policyname !== 'ola2_insert'), antes.filter(p => p.policyname !== 'ola2_insert'), 'las otras tres políticas');
    const ins = despues.find(p => p.policyname === 'ola2_insert');
    igual([ins.cmd, ins.roles, ins.qual], ['INSERT', '{authenticated}', ''], 'la de inserción sigue siendo de INSERT y para authenticated');
    assert(!/residente/.test(ins.chk) && /sst_es_admin_global/.test(ins.chk) && /'admin'/.test(ins.chk) && /'fiscalizador'/.test(ins.chk), 'condición nueva: ' + ins.chk);
    await conLista(async db => {
      igual((await db.query(`select numero, titulo from public.observaciones order by numero`)).rows.map(r => r.numero), [1, 2], 'las dos observaciones previas siguen');
      // El residente las sigue viendo, pero ni las cambia ni las borra (como antes)
      igual(await como(db, 'residente', async () => (await db.query(`select count(*)::int as n from public.observaciones`)).rows[0].n), 2, 'el residente lee');
      igual(await como(db, 'residente', async () => (await db.query(`update public.observaciones set estado = 'resuelta'`)).affectedRows), 0, 'el residente no actualiza');
      igual(await como(db, 'residente', async () => (await db.query(`delete from public.observaciones`)).affectedRows), 0, 'el residente no borra');
      igual(await como(db, 'fiscalizador', async () => (await db.query(`update public.observaciones set estado = 'en_proceso' where numero = 1`)).affectedRows), 1, 'el fiscalizador actualiza');
      igual(await como(db, null, async () => (await db.query(`select count(*)::int as n from public.observaciones`)).rows[0].n), 0, 'quien no es miembro no ve nada');
    });
  });

  await prueba('se puede repetir: la segunda vez no cambia nada y lo avisa', () => conLista(async db => {
    const antes = await politicas(db);
    AVISOS.length = 0;
    await db.exec(MIGRACION, { onNotice: anotar });
    await db.exec(MIGRACION, { onNotice: anotar });
    igual(await politicas(db), antes, 'políticas');
    assert(AVISOS.filter(a => /ya no admite al residente: no se cambia nada/.test(a)).length === 2, 'lo avisa las dos veces: ' + AVISOS);
  }));

  await prueba('si la política falta o no tiene la forma esperada, no cambia nada y lo dice', async () => {
    const casos = [
      ['sin la política', `drop policy ola2_insert on public.observaciones;`, /No existe la política ola2_insert/],
      ['política abierta a todos', `alter policy ola2_insert on public.observaciones with check (true);`, /no tiene la forma esperada/],
      ['política sin la función de rol', `alter policy ola2_insert on public.observaciones with check ((select public.sst_es_admin_global()));`, /no tiene la forma esperada/],
      ['sin la tabla', `drop table public.observaciones;`, /No existe public\.observaciones/],
      ['sin la función de rol', `drop policy ola2_select on public.observaciones; drop policy ola2_insert on public.observaciones; drop policy ola2_update on public.observaciones; drop policy ola2_delete on public.observaciones; drop function public.sst_rol_en_proyecto(uuid);`, /Faltan las funciones/],
    ];
    for(const [que, romper, mensaje] of casos){
      await conPrevia(async db => {
        await db.exec(romper);
        const antes = await politicas(db).catch(() => 'sin tabla');
        const e = await falla(() => db.exec(MIGRACION));
        assert(e && mensaje.test(e.message), que + ': ' + (e && e.message));
        await db.exec('rollback;').catch(() => {});
        igual(await politicas(db).catch(() => 'sin tabla'), antes, que + ': nada cambió');
      });
    }
  });

  await prueba('la vuelta atrás escrita en el archivo deja la política como estaba', () => conLista(async db => {
    const m = /-- VUELTA ATRÁS:\n((?:--   [^\n]*\n)+)/.exec(MIGRACION);   // solo las líneas sangradas: el SQL
    assert(m, 'el archivo trae la vuelta atrás');
    const sql = m[1].split('\n').map(l => l.replace(/^--\s?/, '')).join('\n');
    assert(/alter policy ola2_insert on public\.observaciones/.test(sql), 'vuelta atrás: ' + sql);
    await db.exec(sql);
    igual(await politicas(db), await conPrevia(politicas), 'políticas tras la vuelta atrás');
    igual(await como(db, 'residente', () => falla(() => insertar(db, 30))), null, 'el residente vuelve a poder');
  }));

  await prueba('el archivo solo toca esa política y no lleva la dirección del proyecto ni identificadores', () => {
    const sinComentarios = MIGRACION.split('\n').filter(l => !/^\s*--/.test(l)).join('\n');
    igual((sinComentarios.match(/alter policy/g) || []).length, 1, 'un solo alter policy');
    assert(!/drop |create policy|disable row level|grant |revoke |delete from|update public|insert into/i.test(sinComentarios), 'no borra, crea ni concede nada');
    assert(!/supabase\.co|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|sb_(secret|publishable)_/.test(MIGRACION), 'sin dirección, identificadores ni claves');
  });

  resumen();
})();
