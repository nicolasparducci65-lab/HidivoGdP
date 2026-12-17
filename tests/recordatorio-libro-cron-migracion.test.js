// Migración 20261216_recordatorio_libro_cron_secreto.sql ejecutada de verdad en un Postgres
// embebido (pglite): el validador genérico public.cron_secreto_valido (estados, permisos,
// SECURITY DEFINER, nombres admitidos), el secreto generado dentro de la base, la orden nueva de
// la tarea (x-cron-secret desde Vault, sin Authorization ni clave escrita), que se puede repetir
// sin regenerar el secreto, y que si algo no cuadra no deja nada aplicado.
//
// pglite no trae Vault ni pg_cron: se montan DOBLES con la misma forma (vault.secrets en claro,
// la vista vault.decrypted_secrets y vault.create_secret; cron.job y cron.alter_job). La orden de
// la tarea no se ejecuta: solo se comprueba su texto. Todos los valores son sintéticos (ZZZ).
// Nunca toca producción ni la red.
//
//   node recordatorio-libro-cron-migracion.test.js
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
    console.log('  – OMITIDA a propósito (OMITIR_PGLITE=1): la migración 20261216 NO se ha probado. Falta @electric-sql/pglite (' + COMO + ')');
    process.exit(0);
  }
  console.error('  ✗ recordatorio-libro-cron-migracion: falta @electric-sql/pglite y la migración no se puede probar.\n' +
    '      Instálalo con:  ' + COMO + '\n' +
    '      o, para omitir esta prueba a sabiendas, define la variable OMITIR_PGLITE=1.');
  process.exit(1);
}

const MIGRACION = leer(path.join(RAIZ, 'supabase', 'migrations', '20261216_recordatorio_libro_cron_secreto.sql')).replace(/\r\n/g, '\n');
const NOMBRE = 'recordatorio_libro_cron_secret';
const TAREA = 'recordatorio-libro-obra-diario';
// Valores inventados: no existen en ningún proyecto.
const URL_FN = 'https://zzzproyecto.supabase.zzz.test/functions/v1/dynamic-service';
const PUBLICABLE = 'sb_publishable_ZZZsinteticaZZZ';
const ORDEN_ANTERIOR = `select
        net.http_post(
            url:='${URL_FN}',
            headers:='{"Content-Type":"application/json","Authorization":"Bearer ${PUBLICABLE}"}'::jsonb,
            body:='{}',
            timeout_milliseconds:='5000'
        );`;
const ORDEN_GDM = `SELECT net.http_post(url := 'https://zzzproyecto.supabase.zzz.test/functions/v1/alertas-mantenimiento', headers := '{"Content-Type": "application/json"}'::jsonb, body := '{}'::jsonb);`;

const BASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

  create schema vault;
  create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, description text not null default '',
    secret text not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
  create view vault.decrypted_secrets as
    select id, name, description, secret, secret as decrypted_secret, created_at, updated_at from vault.secrets;
  create function vault.create_secret(new_secret text, new_name text default null, new_description text default '') returns uuid language sql as $$
    insert into vault.secrets (secret, name, description) values (new_secret, new_name, new_description) returning id $$;

  create schema cron;
  create table cron.job (jobid bigserial primary key, jobname text unique, schedule text not null, command text not null, active boolean not null default true);
  create function cron.alter_job(job_id bigint, schedule text default null, command text default null, active boolean default null) returns void language plpgsql as $$
    begin
      update cron.job j set schedule = coalesce(alter_job.schedule, j.schedule), command = coalesce(alter_job.command, j.command), active = coalesce(alter_job.active, j.active) where j.jobid = job_id;
      if not found then raise exception 'zzz: no existe la tarea %', job_id; end if;
    end $$;
`;

let copiaPrevia = null, copiaLista = null;
const AVISOS = [];
const anotar = n => AVISOS.push(String(n && n.message));
async function montar(){
  const db = new PGlite();
  try{
    await db.exec(BASE);
    await db.query(`insert into cron.job (jobname, schedule, command) values ($1, '15 21 * * *', $2)`, [TAREA, ORDEN_ANTERIOR]);
    await db.query(`insert into cron.job (jobname, schedule, command, active) values ('gdm-alertas-mantenimiento', '15 21 * * *', $1, false)`, [ORDEN_GDM]);
    await db.query(`insert into vault.secrets (secret, name) values ('zzz0otro0secreto0que0no0es0de0cron0123456789abcdef', 'resumen_cartera_authorization')`);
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
const estado = async (db, nombre, candidato) => (await uno(db, `select public.cron_secreto_valido($1, $2) as e`, [nombre, candidato])).e;
const secreto = async db => ((await uno(db, `select secret from vault.secrets where name = $1`, [NOMBRE])) || {}).secret;
const tarea = (db, nombre = TAREA) => uno(db, `select jobid, schedule, command, active from cron.job where jobname = $1`, [nombre]);
async function como(db, rol, fn){ await db.exec(`set role ${rol};`); try{ return await fn(); } finally{ await db.exec(`reset role;`); } }
async function falla(fn){ try{ await fn(); return null; }catch(e){ return e; } }
function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

(async () => {
  console.log('recordatorio-libro-cron-migracion.test.js');
  await montar();

  await prueba('crea el secreto dentro de la base (64 caracteres) y el validador lo reconoce', () => conLista(async db => {
    const s = await secreto(db);
    assert(/^[0-9a-f]{64}$/.test(s), 'secreto de 64 hexadecimales: ' + (s || '').length);
    igual(await estado(db, NOMBRE, s), 'ok', 'el secreto');
    igual((await uno(db, `select count(*)::int as n from vault.secrets where name = $1`, [NOMBRE])).n, 1, 'un solo secreto con ese nombre');
    // Dos bases distintas generan secretos distintos
    const otro = await conPrevia(async d => { await d.exec(MIGRACION); return secreto(d); });
    assert(otro !== s && /^[0-9a-f]{64}$/.test(otro), 'cada base genera el suyo');
  }));

  await prueba('la orden nueva: x-cron-secret desde Vault, sin Authorization ni clave escrita; misma dirección, horario y estado', () => conLista(async db => {
    const t = await tarea(db);
    assert(t.command.includes(`url := '${URL_FN}'`), 'conserva la dirección: ' + t.command);
    assert(/'x-cron-secret', \(select s\.decrypted_secret from vault\.decrypted_secrets s where s\.name = 'recordatorio_libro_cron_secret'\)/.test(t.command), 'lee el secreto de Vault');
    assert(!/authorization|sb_publishable_|eyJ/i.test(t.command), 'no lleva Authorization ni ninguna clave: ' + t.command);
    assert(!t.command.includes(await secreto(db)), 'el secreto no queda escrito en la orden');
    assert(/timeout_milliseconds := 30000/.test(t.command) && /body := '\{\}'::jsonb/.test(t.command), 'cuerpo vacío y tope de 30 s');
    igual([t.schedule, t.active], ['15 21 * * *', true], 'horario y estado');
    // La otra tarea no se toca (sigue inactiva y con su orden)
    const gdm = await tarea(db, 'gdm-alertas-mantenimiento');
    igual([gdm.command, gdm.active], [ORDEN_GDM, false], 'gdm-alertas-mantenimiento');
  }));

  await prueba('se puede repetir: no regenera el secreto ni vuelve a cambiar la orden', () => conLista(async db => {
    const antes = [await secreto(db), (await tarea(db)).command];
    await db.exec(MIGRACION, { onNotice: anotar });
    await db.exec(MIGRACION, { onNotice: anotar });
    igual([await secreto(db), (await tarea(db)).command], antes, 'secreto y orden');
    igual((await uno(db, `select count(*)::int as n from pg_proc where proname = 'cron_secreto_valido'`)).n, 1, 'una sola función');
    assert(AVISOS.some(a => /ya existe: no se toca/.test(a)) && AVISOS.some(a => /ya lee el x-cron-secret de Vault/.test(a)), 'lo avisa');
    // Un secreto que ya existía de antes (puesto a mano) se respeta
    await conPrevia(async d => {
      await d.query(`insert into vault.secrets (secret, name) values ($1, $2)`, ['zzz0secreto0puesto0a0mano0123456789abcdef0123', NOMBRE]);
      await d.exec(MIGRACION);
      igual(await secreto(d), 'zzz0secreto0puesto0a0mano0123456789abcdef0123', 'secreto previo');
    });
  }));

  await prueba('estados: ok solo para el valor exacto; no_coincide, sin_cabecera, sin_secreto y nombre_no_valido', () => conLista(async db => {
    const s = await secreto(db);
    for(const otra of [s + ' ', ' ' + s, s + '\n', s.toUpperCase(), s.slice(0, -1), s.slice(1), s + 'x', 'zzz', "' or '1'='1", '%', 'x'.repeat(512), 'x'.repeat(513)]){
      igual(await estado(db, NOMBRE, otra), 'no_coincide', 'candidato de ' + otra.length + ' caracteres');
    }
    igual([await estado(db, NOMBRE, null), await estado(db, NOMBRE, '')], ['sin_cabecera', 'sin_cabecera'], 'cabecera nula o vacía');
    igual(await estado(db, 'zzz_no_existe_cron_secret', s), 'sin_secreto', 'nombre sin secreto');
    // Solo nombres de secretos de cron: no sirve para tantear otros secretos de Vault
    const ajeno = (await uno(db, `select secret from vault.secrets where name = 'resumen_cartera_authorization'`)).secret;
    for(const nombre of ['resumen_cartera_authorization', null, '', 'RECORDATORIO_LIBRO_CRON_SECRET', 'recordatorio_libro_cron_secret ', '%_cron_secret', 'x'.repeat(60) + '_cron_secret', "a'; drop table vault.secrets; --_cron_secret"]){
      igual(await estado(db, nombre, ajeno), 'nombre_no_valido', 'nombre ' + JSON.stringify(nombre));
    }
    // Secreto corto: ni acertándolo
    await db.query(`update vault.secrets set secret = $1 where name = $2`, ['z'.repeat(31), NOMBRE]);
    igual(await estado(db, NOMBRE, 'z'.repeat(31)), 'sin_secreto', 'secreto de 31 caracteres');
    // Vault ilegible: responde el estado, sin lanzar
    await db.exec(`drop view vault.decrypted_secrets;`);
    igual(await estado(db, NOMBRE, s), 'sin_vault', 'sin la vista de Vault');
  }));

  await prueba('permisos: solo service_role puede ejecutarla, y lee Vault aunque service_role no pueda', () => conLista(async db => {
    const s = await secreto(db);
    for(const rol of ['anon', 'authenticated']){
      const e = await como(db, rol, () => falla(() => estado(db, NOMBRE, s)));
      assert(e && /permission denied/.test(e.message), rol + ' no puede ejecutarla: ' + (e && e.message));
    }
    igual(await como(db, 'service_role', () => estado(db, NOMBRE, s)), 'ok', 'service_role');
    const directo = await como(db, 'service_role', () => falla(() => db.query(`select decrypted_secret from vault.decrypted_secrets`)));
    assert(directo && /permission denied/.test(directo.message), 'service_role no lee Vault directamente');
    const f = await uno(db, `select prosecdef, proconfig::text as cfg from pg_proc where proname = 'cron_secreto_valido'`);
    assert(f.prosecdef === true && /search_path=.*pg_catalog.*pg_temp/.test(f.cfg), 'SECURITY DEFINER con search_path fijo: ' + f.cfg);
  }));

  await prueba('si algo no cuadra, no deja nada aplicado: sin la tarea, con otra dirección, sin Vault o sin pg_cron', async () => {
    const casos = [
      ['sin la tarea', `delete from cron.job where jobname = '${TAREA}';`, /No existe la tarea/],
      ['orden con otra dirección', `update cron.job set command = replace(command, '/functions/v1/dynamic-service', '/functions/v1/otra-funcion') where jobname = '${TAREA}';`, /no tiene la dirección de dynamic-service/],
      ['orden sin url', `update cron.job set command = 'select 1' where jobname = '${TAREA}';`, /no tiene la dirección de dynamic-service/],
      ['sin Vault', `drop view vault.decrypted_secrets;`, /Vault no está disponible/],
      ['sin pg_cron', `drop function cron.alter_job(bigint, text, text, boolean); drop table cron.job;`, /pg_cron no está disponible/],
    ];
    for(const [que, romper, mensaje] of casos){
      await conPrevia(async db => {
        await db.exec(romper);
        const antes = await uno(db, `select (select count(*) from vault.secrets)::int as secretos, (select count(*) from pg_proc where proname = 'cron_secreto_valido')::int as funciones`);
        const e = await falla(() => db.exec(MIGRACION));
        assert(e && mensaje.test(e.message), que + ': ' + (e && e.message));
        await db.exec('rollback;').catch(() => {});
        const despues = await uno(db, `select (select count(*) from vault.secrets)::int as secretos, (select count(*) from pg_proc where proname = 'cron_secreto_valido')::int as funciones`);
        igual(despues, antes, que + ': ni secreto ni función');
      });
    }
  });

  await prueba('el archivo no lleva la dirección del proyecto, ninguna clave ni el secreto', () => {
    assert(!/supabase\.co|sb_publishable_[A-Za-z0-9]|sb_secret_[A-Za-z0-9]|eyJ[A-Za-z0-9]/.test(MIGRACION), 'la migración lleva una dirección o una clave');
    assert(/gen_random_uuid\(\)::text \|\| gen_random_uuid\(\)::text/.test(MIGRACION) && !/create_secret\(\s*'/.test(MIGRACION), 'el secreto se genera dentro de la base, no va escrito');
    assert(!AVISOS.some(a => /[0-9a-f]{64}/.test(a)), 'ningún aviso de la base lleva el secreto');
  });

  resumen();
})();
