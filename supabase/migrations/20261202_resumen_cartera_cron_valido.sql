-- ============================================================================
-- APLICADA en producción el 2-dic-2026 (21:05 de Ecuador), antes de desplegar
-- la función resumen-cartera versión 11 (commit 869f1a9), que es la que la
-- llama. Desde entonces el cron entrega: la llamada de prueba de esa noche y
-- la corrida sola del 3-dic (07:00) respondieron 200, sin errores.
-- resumen-cartera: la cabecera x-cron-secret del cron se comprueba contra Vault
-- dentro de la base, y la Edge Function deja de depender del secreto
-- CRON_SECRET de las Edge Functions.
-- Solo crea la función public.resumen_cartera_cron_valido(text). No toca Vault,
-- ni el job «resumen-cartera-diario», ni ninguna tabla. La aplica el rol dueño
-- de la base (postgres): en el SQL Editor, o con «supabase db query --linked -f».
--
-- ORDEN: aplicar ANTES de desplegar la función resumen-cartera que la llama.
-- Con la versión desplegada hasta hoy (la que compara con CRON_SECRET) esta
-- función existe y nadie la usa: aplicarla sola no cambia ningún comportamiento.
--
-- Por qué (2-dic-2026):
--   Desde el 27-nov la llamada del cron pasa la puerta de verify_jwt y es la
--   propia función la que responde 401 {"error":"No autorizado"}: dentro de
--   ella, el CRON_SECRET del entorno está vacío o es distinto de la cabecera,
--   aunque el valor se copió igual en Vault y en el panel (comprobado con dos
--   llamadas a mano el 2-dic). El secreto vivía en dos sitios y había que
--   copiarlo a mano de uno a otro. Con esto vive en uno solo: Vault,
--   «resumen_cartera_cron_secret», que es de donde ya lo lee el job.
--   Causa, confirmada esa misma noche con la función nueva: el CRON_SECRET del
--   panel se había pegado con un salto de línea al final (65 caracteres frente
--   a los 64 de Vault) y la función comparaba con ===. Ese secreto ya no hace
--   falta y se borró del panel.
--
-- Qué hace la función: recibe el valor de la cabecera y devuelve SOLO un estado
--     'ok'            coincide con el secreto de Vault
--     'no_coincide'   hay secreto y la cabecera es otra cosa
--     'sin_cabecera'  la cabecera llegó nula o vacía
--     'sin_secreto'   el secreto no existe en Vault, está vacío o mide menos de 32
--     'sin_vault'     no se pudo leer Vault
--   Nunca devuelve, registra ni mete en un error el valor del secreto ni el de la
--   cabecera. Compara las huellas SHA-256 de los dos valores, no los valores: el
--   tiempo de respuesta no depende de cuántos caracteres acierte quien prueba.
--
-- Permisos: SECURITY DEFINER (se ejecuta como su dueño, que es quien puede leer
--   Vault), search_path fijo (pg_catalog, pg_temp; Vault va con su esquema) y
--   EXECUTE solo para service_role, el rol con el que la llama la Edge Function.
--   En el esquema public las funciones nuevas nacen con EXECUTE para PUBLIC,
--   anon y authenticated: aquí se revocan los tres de forma explícita, y el
--   bloque final LANZA (y no queda nada aplicado) si alguno lo conserva, si
--   service_role no lo tiene o si la función no reconoce el secreto de Vault.
--
-- Seguro de repetir (create or replace, revoke y grant).
--
-- Comprobación posterior (solo lectura; ningún valor sale de la base):
--   select public.resumen_cartera_cron_valido(
--     (select s.decrypted_secret from vault.decrypted_secrets s
--       where s.name = 'resumen_cartera_cron_secret'));          -- 'ok'
--   select public.resumen_cartera_cron_valido('otra-cosa');      -- 'no_coincide'
--   select public.resumen_cartera_cron_valido(null);             -- 'sin_cabecera'
--   select has_function_privilege('anon', 'public.resumen_cartera_cron_valido(text)', 'execute'),
--          has_function_privilege('authenticated', 'public.resumen_cartera_cron_valido(text)', 'execute'),
--          has_function_privilege('public', 'public.resumen_cartera_cron_valido(text)', 'execute'),
--          has_function_privilege('service_role', 'public.resumen_cartera_cron_valido(text)', 'execute');
--   -- esperado: false, false, false, true
--
-- Para deshacer: PRIMERO volver a desplegar la función resumen-cartera anterior
-- (la del commit 0c76d3b, que no llama a esta) y DESPUÉS:
--   drop function if exists public.resumen_cartera_cron_valido(text);
-- Si se borra con la función nueva todavía desplegada, el cron recibe 401 con
-- motivo «error_rpc» y «Generar ahora» sigue funcionando.
-- Ojo: la función de 0c76d3b compara la cabecera con CRON_SECRET, que ya no
-- existe en el panel. Con ella el cron vuelve a recibir 401 mientras no se cree
-- otra vez ese secreto con el valor de Vault, sin salto de línea al final.
-- ============================================================================

begin;

-- ── 0) Requisito (si falta, no se aplica nada) ──────────────────────────────
do $req$
begin
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'Vault no está disponible: no se aplica nada.';
  end if;
end $req$;

-- ── 1) La comprobación ──────────────────────────────────────────────────────
create or replace function public.resumen_cartera_cron_valido(p_candidato text)
  returns text
  language plpgsql
  security definer
  set search_path to 'pg_catalog', 'pg_temp'
as $fn$
declare
  v_secreto text;
begin
  if p_candidato is null or p_candidato = '' then
    return 'sin_cabecera';
  end if;

  -- Un fallo al leer Vault no puede tumbar la llamada ni salir con el secreto en el error.
  begin
    select s.decrypted_secret into v_secreto
      from vault.decrypted_secrets s
     where s.name = 'resumen_cartera_cron_secret';
  exception when others then
    return 'sin_vault';
  end;

  if v_secreto is null or length(v_secreto) < 32 then
    return 'sin_secreto';
  end if;

  -- Una cabecera desmesurada no puede ser el secreto: ni se calcula su huella.
  if length(p_candidato) > 512 then
    return 'no_coincide';
  end if;

  if sha256(convert_to(p_candidato, 'UTF8')) = sha256(convert_to(v_secreto, 'UTF8')) then
    return 'ok';
  end if;
  return 'no_coincide';
end
$fn$;

-- ── 2) Permisos: solo service_role ──────────────────────────────────────────
revoke all on function public.resumen_cartera_cron_valido(text) from public, anon, authenticated;
grant execute on function public.resumen_cartera_cron_valido(text) to service_role;

-- ── 3) Prueba (si falla, no queda nada aplicado) ────────────────────────────
do $prueba$
declare
  v_fn      constant regprocedure := 'public.resumen_cartera_cron_valido(text)'::regprocedure;
  v_rol     text;
  v_secreto text;
begin
  foreach v_rol in array array['public', 'anon', 'authenticated'] loop
    if has_function_privilege(v_rol, v_fn, 'execute') then
      raise exception 'Permisos mal puestos: % puede ejecutar resumen_cartera_cron_valido.', v_rol using errcode = '42501';
    end if;
  end loop;
  if not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'Permisos mal puestos: service_role no puede ejecutar resumen_cartera_cron_valido.' using errcode = '42501';
  end if;
  if not exists (select 1 from pg_proc p, unnest(p.proconfig) c
                  where p.oid = v_fn and p.prosecdef
                    and c ~ '^search_path="?pg_catalog"?, *"?pg_temp"?$') then
    raise exception 'resumen_cartera_cron_valido no quedó como SECURITY DEFINER con search_path fijo.';
  end if;

  if public.resumen_cartera_cron_valido(null) <> 'sin_cabecera'
     or public.resumen_cartera_cron_valido('') <> 'sin_cabecera' then
    raise exception 'resumen_cartera_cron_valido no reconoce la cabecera vacía.';
  end if;

  -- Con el secreto real (no sale de este bloque): lo reconoce, y no reconoce otra cosa.
  select s.decrypted_secret into v_secreto
    from vault.decrypted_secrets s
   where s.name = 'resumen_cartera_cron_secret';
  if v_secreto is null or length(v_secreto) < 32 then
    if public.resumen_cartera_cron_valido('zzz-cualquier-cosa') <> 'sin_secreto' then
      raise exception 'resumen_cartera_cron_valido no avisa de que falta el secreto de Vault.';
    end if;
    raise notice 'El secreto de Vault «resumen_cartera_cron_secret» no existe o mide menos de 32: la función responderá sin_secreto hasta que se cree.';
  else
    if public.resumen_cartera_cron_valido(v_secreto) <> 'ok' then
      raise exception 'resumen_cartera_cron_valido no reconoce el secreto de Vault.';
    end if;
    if public.resumen_cartera_cron_valido(v_secreto || 'x') <> 'no_coincide'
       or public.resumen_cartera_cron_valido('zzz-cualquier-cosa') <> 'no_coincide' then
      raise exception 'resumen_cartera_cron_valido da por bueno un valor que no es el secreto.';
    end if;
  end if;
end $prueba$;

commit;

-- La API recarga su catálogo sola al crear la función; esto lo pide además de forma explícita.
notify pgrst, 'reload schema';
