-- ============================================================================
-- Recordatorio diario del Libro de Obra: la tarea de cron deja de llevar una clave escrita
-- ============================================================================
-- La tarea «recordatorio-libro-obra-diario» llama a la Edge Function dynamic-service con la
-- clave publicable ESCRITA en su orden, y la función no comprueba quién la llama: cualquiera
-- que tenga la clave publicable (está en la app) puede disparar el recordatorio a todos los
-- residentes. Esta migración:
--
--   1) crea public.cron_secreto_valido(nombre, candidato): un validador genérico para las
--      tareas de cron. Compara la cabecera que recibe una función con el secreto de Vault de
--      ese nombre y devuelve un ESTADO, nunca el secreto. Solo lo puede ejecutar service_role,
--      y solo admite nombres que terminan en «_cron_secret» (no sirve para tantear otros
--      secretos de Vault).
--   2) crea en Vault el secreto «recordatorio_libro_cron_secret» con un valor generado DENTRO
--      de la base (no sale de ella ni pasa por nadie). Si ya existe, lo deja como está.
--   3) cambia la orden de la tarea: ya no manda Authorization; manda x-cron-secret leído de
--      Vault. La dirección, el horario y el estado de la tarea no cambian. El tope de espera
--      de la respuesta sube a 30 s (la función envía un correo por residente).
--
-- ORDEN AL APLICAR: esta migración y el despliegue de dynamic-service (sin verify_jwt) van
-- JUNTOS, lejos de las 16:15 de Ecuador. Con la función anterior, la orden nueva recibe 401 de
-- la puerta (no lleva Authorization); con la función nueva, la orden anterior recibe 401 de la
-- función (no lleva x-cron-secret).
--
-- Se puede repetir: no vuelve a generar el secreto ni a cambiar una orden que ya lo lee.
--
-- VUELTA ATRÁS (a mano; el valor de la clave publicable es el de la app, no se escribe aquí):
--   1) redesplegar la dynamic-service anterior, CON verify_jwt;
--   2) select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'recordatorio-libro-obra-diario'),
--        command := <la orden anterior, guardada al aplicar>);
--   3) drop function if exists public.cron_secreto_valido(text, text);
--   4) delete from vault.secrets where name = 'recordatorio_libro_cron_secret';
-- ============================================================================

begin;

do $req$
begin
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'Vault no está disponible: no se aplica nada.';
  end if;
  if to_regclass('cron.job') is null then
    raise exception 'pg_cron no está disponible: no se aplica nada.';
  end if;
end $req$;

-- ── 1) Validador genérico ───────────────────────────────────────────────────
create or replace function public.cron_secreto_valido(p_nombre text, p_candidato text)
  returns text
  language plpgsql
  security definer
  set search_path to 'pg_catalog', 'pg_temp'
as $fn$
declare
  v_secreto text;
begin
  if p_nombre is null or p_nombre !~ '^[a-z0-9_]{1,48}_cron_secret$' then
    return 'nombre_no_valido';
  end if;
  if p_candidato is null or p_candidato = '' then
    return 'sin_cabecera';
  end if;
  begin
    select s.decrypted_secret into v_secreto
      from vault.decrypted_secrets s
     where s.name = p_nombre;
  exception when others then
    return 'sin_vault';
  end;
  if v_secreto is null or length(v_secreto) < 32 then
    return 'sin_secreto';
  end if;
  if length(p_candidato) > 512 then
    return 'no_coincide';
  end if;
  if sha256(convert_to(p_candidato, 'UTF8')) = sha256(convert_to(v_secreto, 'UTF8')) then
    return 'ok';
  end if;
  return 'no_coincide';
end
$fn$;

revoke all on function public.cron_secreto_valido(text, text) from public, anon, authenticated;
grant execute on function public.cron_secreto_valido(text, text) to service_role;

-- ── 2) Secreto en Vault, generado dentro de la base ─────────────────────────
do $secreto$
begin
  if exists (select 1 from vault.decrypted_secrets s where s.name = 'recordatorio_libro_cron_secret') then
    raise notice 'El secreto recordatorio_libro_cron_secret ya existe: no se toca';
  else
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'recordatorio_libro_cron_secret',
      'Cabecera x-cron-secret de la tarea recordatorio-libro-obra-diario. La comprueba dynamic-service con public.cron_secreto_valido.'
    );
    raise notice 'Secreto recordatorio_libro_cron_secret creado en Vault';
  end if;
end $secreto$;

-- ── 3) Orden de la tarea ────────────────────────────────────────────────────
do $tarea$
declare
  v_id   bigint;
  v_cmd  text;
  v_url  text;
begin
  select jobid, command into v_id, v_cmd
    from cron.job
   where jobname = 'recordatorio-libro-obra-diario';
  if v_id is null then
    raise exception 'No existe la tarea recordatorio-libro-obra-diario: no se aplica nada.';
  end if;
  if v_cmd ~ 'recordatorio_libro_cron_secret' then
    raise notice 'La tarea % ya lee el x-cron-secret de Vault: no se cambia', v_id;
    return;
  end if;
  -- La dirección se toma de la orden que ya existe: así no queda escrita en el repositorio.
  v_url := substring(v_cmd from $r$url\s*:=\s*'(https://[a-z0-9.-]+/functions/v1/dynamic-service)'$r$);
  if v_url is null then
    raise exception 'La orden de la tarea % no tiene la dirección de dynamic-service con la forma esperada: no se aplica nada.', v_id;
  end if;
  perform cron.alter_job(
    job_id  := v_id,
    command := format(
      $cmd$select net.http_post(
  url := %L,
  headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'recordatorio_libro_cron_secret')),
  body := '{}'::jsonb,
  timeout_milliseconds := 30000
);$cmd$, v_url)
  );
  raise notice 'Tarea % (recordatorio-libro-obra-diario): x-cron-secret desde Vault, sin Authorization', v_id;
end $tarea$;

-- ── Prueba dentro de la transacción: si algo queda mal, no se aplica nada ───
do $prueba$
declare
  v_fn      constant regprocedure := 'public.cron_secreto_valido(text,text)'::regprocedure;
  v_rol     text;
  v_secreto text;
  v_cmd     text;
begin
  foreach v_rol in array array['public', 'anon', 'authenticated'] loop
    if has_function_privilege(v_rol, v_fn, 'execute') then
      raise exception 'Permisos mal puestos: % puede ejecutar cron_secreto_valido.', v_rol using errcode = '42501';
    end if;
  end loop;
  if not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'Permisos mal puestos: service_role no puede ejecutar cron_secreto_valido.' using errcode = '42501';
  end if;
  if not exists (select 1 from pg_proc p, unnest(p.proconfig) c
                  where p.oid = v_fn and p.prosecdef
                    and c ~ '^search_path="?pg_catalog"?, *"?pg_temp"?$') then
    raise exception 'cron_secreto_valido no quedó como SECURITY DEFINER con search_path fijo.';
  end if;

  select s.decrypted_secret into v_secreto
    from vault.decrypted_secrets s
   where s.name = 'recordatorio_libro_cron_secret';
  if v_secreto is null or length(v_secreto) < 32 then
    raise exception 'El secreto recordatorio_libro_cron_secret no quedó creado o es demasiado corto.';
  end if;
  if public.cron_secreto_valido('recordatorio_libro_cron_secret', v_secreto) <> 'ok' then
    raise exception 'cron_secreto_valido no reconoce el secreto de Vault.';
  end if;
  if public.cron_secreto_valido('recordatorio_libro_cron_secret', v_secreto || 'x') <> 'no_coincide'
     or public.cron_secreto_valido('recordatorio_libro_cron_secret', '') <> 'sin_cabecera'
     or public.cron_secreto_valido('recordatorio_libro_cron_secret', null) <> 'sin_cabecera' then
    raise exception 'cron_secreto_valido no distingue un secreto distinto o una cabecera vacía.';
  end if;
  if public.cron_secreto_valido('zzz_no_existe_cron_secret', v_secreto) <> 'sin_secreto' then
    raise exception 'cron_secreto_valido no avisa de que falta el secreto de ese nombre.';
  end if;
  if public.cron_secreto_valido('resumen_cartera_authorization', v_secreto) <> 'nombre_no_valido'
     or public.cron_secreto_valido(null, v_secreto) <> 'nombre_no_valido' then
    raise exception 'cron_secreto_valido admite nombres que no son de un secreto de cron.';
  end if;

  select command into v_cmd from cron.job where jobname = 'recordatorio-libro-obra-diario';
  if v_cmd !~ 'x-cron-secret' or v_cmd !~ 'recordatorio_libro_cron_secret'
     or v_cmd ~* 'authorization' or v_cmd ~ 'sb_publishable_' or v_cmd ~ 'eyJ' then
    raise exception 'La orden de la tarea no quedó como se esperaba (x-cron-secret desde Vault y sin Authorization).';
  end if;
end $prueba$;

commit;

notify pgrst, 'reload schema';
