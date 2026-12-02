// Migración 20261202_resumen_cartera_cron_valido.sql ejecutada de verdad en un Postgres
// embebido (pglite): los cinco estados que devuelve la función, permisos (solo service_role),
// SECURITY DEFINER con search_path fijo, que nunca devuelve ni deja escrito el secreto, que se
// puede repetir, que su prueba interna no deja nada aplicado si algo queda mal, y la reversión.
//
// pglite no trae Vault: se monta un DOBLE con la misma forma (vault.secrets en claro + la vista
// vault.decrypted_secrets). Los roles anon, authenticated y service_role y los privilegios por
// defecto del esquema public son los de Supabase: las funciones nuevas nacen ejecutables por
// PUBLIC y por los tres. Todos los valores son sintéticos (ZZZ): ningún secreto es real. Nunca
// toca producción ni la red.
//
//   node resumen-cartera-cron-valido-migracion.test.js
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
    console.log('  – OMITIDA a propósito (OMITIR_PGLITE=1): la migración 20261202 NO se ha probado. Falta @electric-sql/pglite (' + COMO + ')');
    process.exit(0);
  }
  console.error('  ✗ resumen-cartera-cron-valido-migracion: falta @electric-sql/pglite y la migración no se puede probar.\n' +
    '      Instálalo con:  ' + COMO + '\n' +
    '      o, para omitir esta prueba a sabiendas, define la variable OMITIR_PGLITE=1.');
  process.exit(1);
}

const MIGRACION = leer(path.join(RAIZ, 'supabase', 'migrations', '20261202_resumen_cartera_cron_valido.sql')).replace(/\r\n/g, '\n');
const FN = 'public.resumen_cartera_cron_valido(text)';
const NOMBRE_SECRETO = 'resumen_cartera_cron_secret';
// Valores inventados: no existen en ningún proyecto.
const SECRETO = 'zzz0secreto0del0cron0sintetico0123456789abcdef0123456789abcdef00';
const ESTADOS = ['ok', 'no_coincide', 'sin_cabecera', 'sin_secreto', 'sin_vault'];

// Roles y privilegios por defecto como en Supabase, y el doble de Vault. service_role NO puede
// leer Vault directamente: si la función lo consigue es por SECURITY DEFINER.
const BASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

  create schema vault;
  create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, description text not null default '',
    secret text not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
  create view vault.decrypted_secrets as
    select id, name, description, secret, secret as decrypted_secret, created_at, updated_at from vault.secrets;
`;
// Vault ilegible de dos maneras: la vista no existe, o existe y descifrar falla con un error que lleva el secreto.
const VAULT_SIN_VISTA = `drop view vault.decrypted_secrets;`;
const VAULT_ROTO = `
  create function vault.zzz_rompe(t text) returns text language plpgsql as $$
    begin raise exception 'ZZZERRORVAULT no se pudo descifrar %', t; end $$;
  drop view vault.decrypted_secrets;
  create view vault.decrypted_secrets as
    select id, name, description, secret, vault.zzz_rompe(secret) as decrypted_secret, created_at, updated_at from vault.secrets;
`;

// La base montada se guarda una vez y cada prueba parte de una copia: «previa» = roles y Vault con
// el secreto, sin la migración; «lista» = además la migración aplicada DOS veces.
let copiaPrevia = null, copiaLista = null;
const AVISOS = [];                       // todo lo que la base haya avisado (notice/warning) en cualquier prueba
const anotar = n => AVISOS.push(String(n && n.message));
async function montar(){
  const db = new PGlite();
  try{
    await db.exec(BASE);
    await db.query(`insert into vault.secrets (secret, name) values ($1, $2)`, [SECRETO, NOMBRE_SECRETO]);
    copiaPrevia = await db.dumpDataDir('none');
    await db.exec(MIGRACION, { onNotice: anotar });
    await db.exec(MIGRACION, { onNotice: anotar });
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

const uno = async (db, sql, params) => (await db.query(sql, params, { onNotice: anotar })).rows[0];
const estado = async (db, candidato) => (await uno(db, `select public.resumen_cartera_cron_valido($1) as e`, [candidato])).e;
const existe = async db => (await uno(db, `select to_regprocedure('${FN}') is not null as hay`)).hay;
async function como(db, rol, fn){
  await db.exec(`set role ${rol};`);
  try{ return await fn(); } finally{ await db.exec(`reset role;`); }
}
async function falla(fn){ try{ await fn(); return null; }catch(e){ return e; } }
const cambiarSecreto = (db, valor) => db.query(`update vault.secrets set secret = $1 where name = $2`, [valor, NOMBRE_SECRETO]);
function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

(async () => {
  console.log('resumen-cartera-cron-valido-migracion.test.js');
  await montar();

  await prueba('se aplica dos veces seguidas y reconoce el secreto de Vault', () => conLista(async db => {
    igual(await existe(db), true, 'la función existe');
    igual(await estado(db, SECRETO), 'ok', 'el secreto');
    igual((await uno(db, `select count(*)::int as n from pg_proc where proname = 'resumen_cartera_cron_valido'`)).n, 1, 'una sola función con ese nombre');
  }));

  await prueba('estados: ok solo para el valor exacto; no_coincide, sin_cabecera y sin_secreto', () => conLista(async db => {
    for(const otra of [SECRETO + ' ', ' ' + SECRETO, SECRETO + '\n', '\t' + SECRETO, SECRETO.toUpperCase(), SECRETO.slice(0, -1), SECRETO.slice(1), SECRETO + 'x',
                       'zzz', ' ', "' or '1'='1", '%', '_'.repeat(64), SECRETO.replace('z', 'Z'), 'x'.repeat(512), 'x'.repeat(513), SECRETO + 'y'.repeat(600)]){
      igual(await estado(db, otra), 'no_coincide', 'candidato de ' + otra.length + ' caracteres');
    }
    igual(await estado(db, null), 'sin_cabecera', 'cabecera nula');
    igual(await estado(db, ''), 'sin_cabecera', 'cabecera vacía');

    // Sin secreto, vacío o corto: ni siquiera el propio valor guardado vale
    await db.query(`delete from vault.secrets where name = $1`, [NOMBRE_SECRETO]);
    igual(await estado(db, SECRETO), 'sin_secreto', 'sin fila en Vault');
    await db.query(`insert into vault.secrets (secret, name) values ('', $1)`, [NOMBRE_SECRETO]);
    igual(await estado(db, 'zzz'), 'sin_secreto', 'secreto vacío');
    const corto = 'z'.repeat(31);
    await cambiarSecreto(db, corto);
    igual(await estado(db, corto), 'sin_secreto', 'secreto de 31 caracteres: no se acepta ni acertándolo');
    const justo = 'z'.repeat(32);
    await cambiarSecreto(db, justo);
    igual(await estado(db, justo), 'ok', 'secreto de 32 caracteres');
    igual(await estado(db, corto), 'no_coincide', 'y uno de 31 ya no coincide');
    // Un secreto con otro nombre no cuenta
    await db.query(`update vault.secrets set name = 'zzz_otro_nombre' where name = $1`, [NOMBRE_SECRETO]);
    igual(await estado(db, justo), 'sin_secreto', 'el secreto se busca por su nombre exacto');
  }));

  await prueba('sin_vault: si Vault no se puede leer la función responde el estado, sin lanzar y sin el secreto', async () => {
    for(const [que, romper] of [['sin la vista', VAULT_SIN_VISTA], ['descifrado que falla con el secreto en el error', VAULT_ROTO]]){
      await conLista(async db => {
        await db.exec(romper);
        // El doble roto de verdad lanza, y el segundo lo hace con el secreto dentro del mensaje
        const directo = await falla(() => db.query(`select decrypted_secret from vault.decrypted_secrets`));
        assert(directo && (que === 'sin la vista' || directo.message.includes(SECRETO)), que + ': la lectura directa debía fallar' + (directo ? ' con el secreto en el mensaje' : ' y no falló'));
        for(const candidato of [SECRETO, 'zzz', 'x'.repeat(600)]){
          let e = null, r = null;
          try{ r = await como(db, 'service_role', () => estado(db, candidato)); }catch(err){ e = err; }
          assert(e === null, que + ': la función lanzó: ' + (e && e.message));
          igual(r, 'sin_vault', que + ': estado');
        }
        igual(await estado(db, null), 'sin_cabecera', que + ': la cabecera vacía se contesta antes de leer Vault');
      });
    }
  });

  await prueba('permisos: PUBLIC, anon y authenticated no pueden ejecutarla; service_role sí, sin poder leer Vault', () => conLista(async db => {
    igual(await uno(db, `select has_function_privilege('public', '${FN}', 'execute') as publico, has_function_privilege('anon', '${FN}', 'execute') as anon,
      has_function_privilege('authenticated', '${FN}', 'execute') as authenticated, has_function_privilege('service_role', '${FN}', 'execute') as service_role`),
      { publico: false, anon: false, authenticated: false, service_role: true }, 'privilegios');
    // Un rol creado después tampoco (lo heredaría de PUBLIC)
    await db.exec(`create role zzz_rol_nuevo; grant usage on schema public to zzz_rol_nuevo;`);
    for(const rol of ['anon', 'authenticated', 'zzz_rol_nuevo']){
      for(const sql of [`select public.resumen_cartera_cron_valido('zzz')`, `select * from public.resumen_cartera_cron_valido(null)`]){
        const e = await falla(() => como(db, rol, () => db.query(sql)));
        assert(e && e.code === '42501' && /permission denied for function resumen_cartera_cron_valido/.test(e.message), rol + ' pudo ejecutar: ' + sql + ' → ' + (e && e.message));
      }
    }
    igual(await como(db, 'service_role', () => estado(db, SECRETO)), 'ok', 'service_role con el secreto');
    igual(await como(db, 'service_role', () => estado(db, 'zzz')), 'no_coincide', 'service_role con otra cosa');
    const directo = await falla(() => como(db, 'service_role', () => db.query(`select decrypted_secret from vault.decrypted_secrets`)));
    assert(directo && directo.code === '42501', 'en este montaje service_role no debía poder leer Vault directamente');
    const tabla = await falla(() => como(db, 'service_role', () => db.query(`select secret from vault.secrets`)));
    assert(tabla && tabla.code === '42501', 'ni la tabla de secretos');
  }));

  await prueba('SECURITY DEFINER con search_path fijo: una función impostora en public o en pg_temp no la engaña', () => conLista(async db => {
    igual(await uno(db, `select p.prosecdef as definer, p.proconfig as config, l.lanname as lenguaje, pg_get_function_result(p.oid) as devuelve, pg_get_function_arguments(p.oid) as argumentos
      from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = '${FN}'::regprocedure`),
      { definer: true, config: ['search_path=pg_catalog, pg_temp'], lenguaje: 'plpgsql', devuelve: 'text', argumentos: 'p_candidato text' }, 'definición');
    // Impostoras: una huella que vale lo mismo para todo (cualquier cabecera «coincidiría») y un largo que siempre da 64
    await db.exec(`
      create function public.sha256(bytea) returns bytea language sql as $$ select '\\x00'::bytea $$;
      create function public.length(text) returns integer language sql as $$ select 64 $$;
      create function public.convert_to(text, name) returns bytea language sql as $$ select '\\x00'::bytea $$;
      create function pg_temp.sha256(bytea) returns bytea language sql as $$ select '\\x00'::bytea $$;
      grant execute on function public.sha256(bytea), public.length(text), public.convert_to(text, name) to service_role;
    `);
    // La impostora funciona de verdad cuando public va delante de pg_catalog…
    await db.exec(`set search_path to public, pg_catalog;`);
    igual((await uno(db, `select sha256('a'::bytea) = sha256('b'::bytea) as gana`)).gana, true, 'la impostora engaña a quien busque primero en public');
    // …y aun así, con ese search_path en la sesión, la función no la usa
    igual(await como(db, 'service_role', () => estado(db, 'zzz')), 'no_coincide', 'otra cabecera, con impostoras y el search_path de la sesión cambiado');
    igual(await como(db, 'service_role', () => estado(db, SECRETO + 'x')), 'no_coincide', 'casi el secreto');
    igual(await como(db, 'service_role', () => estado(db, SECRETO)), 'ok', 'el secreto');
  }));

  await prueba('solo devuelve uno de los cinco estados y no deja el secreto en avisos ni en el texto de la función', () => conLista(async db => {
    const vistos = new Set();
    for(const candidato of [SECRETO, SECRETO + ' ', 'zzz', '', null, 'x'.repeat(2000), 'ok', 'sin_vault', "'; drop table vault.secrets; --"]){
      const e = await como(db, 'service_role', () => estado(db, candidato));
      assert(ESTADOS.includes(e), 'estado inesperado: ' + JSON.stringify(e));
      vistos.add(e);
    }
    igual([...vistos].sort(), ['no_coincide', 'ok', 'sin_cabecera'], 'estados vistos con Vault sano');
    igual((await uno(db, `select count(*)::int as n from vault.secrets`)).n, 1, 'los secretos siguen ahí');
    // El cuerpo no tiene nada que escriba o avise: ni raise, ni insert/update/delete, ni perform, ni execute
    const cuerpo = (await uno(db, `select prosrc from pg_proc where oid = '${FN}'::regprocedure`)).prosrc;
    const sinComentarios = cuerpo.split('\n').map(l => l.replace(/--.*$/, '')).join('\n');
    for(const palabra of ['raise', 'insert', 'update', 'delete', 'perform', 'execute', 'notify', 'copy'])
      assert(!new RegExp('\\b' + palabra + '\\b', 'i').test(sinComentarios), 'el cuerpo de la función usa «' + palabra + '»');
    assert(!cuerpo.includes(SECRETO), 'el cuerpo no lleva el secreto');
    igual([...new Set([...sinComentarios.matchAll(/return '([a-z_]+)'/g)].map(m => m[1]))].sort(), ESTADOS.slice().sort(), 'los return del cuerpo');
  }));

  await prueba('la prueba interna de la migración no deja nada aplicado si los permisos o la definición quedan mal', async () => {
    const REVOKE = `revoke all on function ${FN} from public, anon, authenticated;`;
    const GRANT = `grant execute on function ${FN} to service_role;`;
    assert(MIGRACION.includes(REVOKE) && MIGRACION.includes(GRANT) && MIGRACION.includes('  security definer\n') && MIGRACION.includes("  set search_path to 'pg_catalog', 'pg_temp'\n"), 'la migración tiene las líneas que esta prueba altera');
    const malas = [
      ['sin revocar nada',            m => m.replace(REVOKE, ''), /Permisos mal puestos: public puede ejecutar/, '42501'],
      ['revocando solo a PUBLIC',     m => m.replace(REVOKE, `revoke all on function ${FN} from public;`), /Permisos mal puestos: anon puede ejecutar/, '42501'],
      ['olvidando authenticated',     m => m.replace(REVOKE, `revoke all on function ${FN} from public, anon;`), /Permisos mal puestos: authenticated puede ejecutar/, '42501'],
      ['sin permiso de service_role', m => m.replace(REVOKE, `revoke all on function ${FN} from public, anon, authenticated, service_role;`).replace(GRANT, ''), /service_role no puede ejecutar/, '42501'],
      ['sin SECURITY DEFINER',        m => m.replace('  security definer\n', ''), /no quedó como SECURITY DEFINER con search_path fijo/, null],
      ['sin search_path fijo',        m => m.replace("  set search_path to 'pg_catalog', 'pg_temp'\n", ''), /no quedó como SECURITY DEFINER con search_path fijo/, null],
      ['con public en el search_path', m => m.replace("  set search_path to 'pg_catalog', 'pg_temp'\n", "  set search_path to 'public', 'pg_temp'\n"), /no quedó como SECURITY DEFINER con search_path fijo/, null],
      ['dando por bueno cualquier valor', m => m.replace("  return 'no_coincide';\nend\n$fn$;", "  return 'ok';\nend\n$fn$;"), /da por bueno un valor que no es el secreto/, null],
      ['sin reconocer el secreto',    m => m.replace("    return 'ok';\n  end if;\n  return 'no_coincide';", "    return 'no_coincide';\n  end if;\n  return 'no_coincide';"), /no reconoce el secreto de Vault/, null]
    ];
    for(const [caso, alterar, patron, codigo] of malas){
      const mala = alterar(MIGRACION);
      assert(mala !== MIGRACION, caso + ': la migración no se alteró');
      await conPrevia(async db => {
        const e = await falla(() => db.exec(mala));
        assert(e && patron.test(e.message) && (codigo === null || e.code === codigo), caso + ': la migración mal hecha se aplicó o falló por otra cosa: ' + (e && (e.code + ' ' + e.message)));
        assert(!e.message.includes(SECRETO), caso + ': el error lleva el secreto');
        await db.exec('rollback;');
        igual(await existe(db), false, caso + ': no queda la función');
      });
    }
  });

  await prueba('sin el secreto en Vault se aplica igual (avisa) y responde sin_secreto; sin Vault no aplica nada', async () => {
    await conPrevia(async db => {
      await db.query(`delete from vault.secrets`);
      const avisos = [];
      await db.exec(MIGRACION, { onNotice: n => avisos.push(String(n.message)) });
      igual(await existe(db), true, 'la función existe');
      assert(avisos.some(a => a.includes('no existe o mide menos de 32')), 'avisa de que falta el secreto: ' + JSON.stringify(avisos));
      igual(await estado(db, SECRETO), 'sin_secreto', 'sin secreto');
      await db.query(`insert into vault.secrets (secret, name) values ($1, $2)`, [SECRETO, NOMBRE_SECRETO]);
      igual(await estado(db, SECRETO), 'ok', 'en cuanto existe el secreto, sin volver a aplicar nada');
    });
    await conPrevia(async db => {
      await db.exec(`drop schema vault cascade;`);
      const e = await falla(() => db.exec(MIGRACION));
      assert(e && /Vault no está disponible/.test(e.message), 'sin Vault debía negarse: ' + (e && e.message));
      await db.exec('rollback;');
      igual(await existe(db), false, 'sin Vault no queda la función');
    });
  });

  await prueba('reversión: el drop de la cabecera la quita y se puede repetir; volver a aplicar la deja igual', () => conLista(async db => {
    const m = /^--\s+(drop function if exists public\.resumen_cartera_cron_valido\(text\);)$/m.exec(MIGRACION);
    assert(m, 'la cabecera de la migración trae la orden de reversión');
    await db.exec(m[1]);
    igual(await existe(db), false, 'tras el drop');
    await db.exec(m[1]);                                  // repetir no falla
    const e = await falla(() => como(db, 'service_role', () => estado(db, SECRETO)));
    assert(e && e.code === '42883', 'sin la función, la llamada falla con «no existe» (la Edge Function lo convierte en error_rpc): ' + (e && e.code));
    await db.exec(MIGRACION);
    igual(await como(db, 'service_role', () => estado(db, SECRETO)), 'ok', 'aplicada de nuevo');
  }));

  await prueba('el archivo no lleva valores: ni secretos, ni claves, ni identificadores reales', () => {
    assert(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(MIGRACION), 'sin UUID');
    assert(!/\b[0-9a-f]{32,}\b/i.test(MIGRACION), 'sin cadenas hexadecimales largas');
    assert(!/eyJ[A-Za-z0-9_-]{8,}|sb_(secret|publishable)_|sbp_[A-Za-z0-9]/.test(MIGRACION), 'sin claves ni tokens');
    assert(!/supabase\.co/.test(MIGRACION), 'sin la URL del proyecto');
    assert(/^begin;$/m.test(MIGRACION) && /^commit;$/m.test(MIGRACION), 'va en una transacción');
    // La única orden fuera de la transacción es pedir a la API que recargue su catálogo
    igual(MIGRACION.slice(MIGRACION.indexOf('\ncommit;') + 8).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('--')), ["notify pgrst, 'reload schema';"], 'después del commit');
  });

  await prueba('la base nunca avisó con el secreto', () => {
    assert(!AVISOS.some(a => a.includes(SECRETO)), 'algún aviso lleva el secreto: ' + AVISOS.length);
  });

  resumen();
})();
