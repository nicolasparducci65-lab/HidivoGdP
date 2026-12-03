-- ============================================================================
-- SIN APLICAR. Avisos a residentes, bloque 2: una función SQL para que las Edge
-- Functions sepan si una clave es de servicio SIN comparar cadenas.
-- Solo crea public.llamada_de_servicio(). No toca Vault, ni tareas de cron, ni
-- ninguna tabla. La aplica el rol dueño de la base (postgres): en el SQL Editor,
-- o con «supabase db query --linked -f».
--
-- ORDEN: aplicar ANTES de desplegar resumen-cartera, enviar-push y
-- notificar-observacion del bloque 2, que la llaman. Con las versiones
-- desplegadas hasta hoy esta función existe y nadie la usa: aplicarla sola no
-- cambia ningún comportamiento.
--
-- Para qué (3-dic-2026):
--   enviar-push y notificar-observacion pasan a comprobar quién las llama. Cuando
--   las llama otra función (resumen-cartera), esta presenta la clave de servicio
--   del proyecto. La que recibe NO la compara con una variable de entorno: usa
--   esa misma clave para llamar a esta función por la API. Si la API la acepta y
--   la base deja ejecutarla, la clave es de servicio.
--   Así la comprobación no depende del formato de la clave ni del nombre de la
--   variable: vale para la clave antigua (el JWT «service_role», que Supabase
--   retira a principios de 2027) y para las nuevas («sb_secret_…»), y sigue
--   valiendo después de rotarlas.
--   Las funciones la usan también para elegir su propia clave: prueban la nueva
--   y, si la base no la reconoce, la antigua.
--
-- Qué hace: devuelve el texto 'ok'. Nada más: no lee ni escribe nada.
--   Lo que cuenta es QUIÉN puede ejecutarla: solo service_role.
--
-- Permisos: SECURITY INVOKER (no eleva nada), search_path fijo y EXECUTE solo
--   para service_role. En el esquema public las funciones nuevas nacen con
--   EXECUTE para PUBLIC, anon y authenticated: aquí se revocan los tres de forma
--   explícita, y el bloque final LANZA (y no queda nada aplicado) si alguno lo
--   conserva o si service_role no lo tiene.
--   La clave pública de la app (rol anon) y la sesión de cualquier usuario (rol
--   authenticated) reciben «permission denied».
--
-- Seguro de repetir (create or replace, revoke y grant).
--
-- Comprobación posterior (solo lectura):
--   select has_function_privilege('anon', 'public.llamada_de_servicio()', 'execute'),
--          has_function_privilege('authenticated', 'public.llamada_de_servicio()', 'execute'),
--          has_function_privilege('public', 'public.llamada_de_servicio()', 'execute'),
--          has_function_privilege('service_role', 'public.llamada_de_servicio()', 'execute');
--   -- esperado: false, false, false, true
--
-- Para deshacer: PRIMERO volver a desplegar las funciones anteriores, que no la
-- llaman (resumen-cartera de 7db843c; enviar-push y notificar-observacion de
-- 5846480), y DESPUÉS:
--   drop function if exists public.llamada_de_servicio();
-- Si se borra con las funciones nuevas todavía desplegadas, enviar-push y
-- notificar-observacion responden 500 («sin clave de servicio válida») y el
-- resumen de cartera se entrega, pero sin push.
-- ============================================================================

begin;

-- ── 1) La función ───────────────────────────────────────────────────────────
create or replace function public.llamada_de_servicio()
  returns text
  language sql
  stable
  security invoker
  set search_path to 'pg_catalog', 'pg_temp'
as $fn$
  select 'ok'::text;
$fn$;

-- ── 2) Permisos: solo service_role ──────────────────────────────────────────
revoke all on function public.llamada_de_servicio() from public, anon, authenticated;
grant execute on function public.llamada_de_servicio() to service_role;

-- ── 3) Prueba (si falla, no queda nada aplicado) ────────────────────────────
do $prueba$
declare
  v_fn  constant regprocedure := 'public.llamada_de_servicio()'::regprocedure;
  v_rol text;
begin
  foreach v_rol in array array['public', 'anon', 'authenticated'] loop
    if has_function_privilege(v_rol, v_fn, 'execute') then
      raise exception 'Permisos mal puestos: % puede ejecutar llamada_de_servicio.', v_rol using errcode = '42501';
    end if;
  end loop;
  if not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'Permisos mal puestos: service_role no puede ejecutar llamada_de_servicio.' using errcode = '42501';
  end if;
  if exists (select 1 from pg_proc p where p.oid = v_fn and p.prosecdef) then
    raise exception 'llamada_de_servicio no debe ser SECURITY DEFINER.';
  end if;
  if public.llamada_de_servicio() <> 'ok' then
    raise exception 'llamada_de_servicio no devuelve ok.';
  end if;
end $prueba$;

commit;

-- La API recarga su catálogo sola al crear la función; esto lo pide además de forma explícita.
notify pgrst, 'reload schema';
