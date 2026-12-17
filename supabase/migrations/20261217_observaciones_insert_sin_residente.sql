-- ============================================================================
-- Observaciones: el residente deja de poder crearlas (política de inserción)
-- ============================================================================
-- Desde la app v70 el residente ya no ve «Nueva observación», «Por voz» ni el «Pin» de los planos:
-- las observaciones las crea la fiscalización (admin y fiscalizador del proyecto) y el residente
-- las recibe y las responde. Eso era solo el control de la app. Esta migración lo cierra en la
-- base: la política de inserción de public.observaciones deja de admitir el rol «residente».
--
-- Qué cambia: SOLO la condición (WITH CHECK) de la política «ola2_insert» de public.observaciones.
--   antes:   admin global, o rol en el proyecto = admin | fiscalizador | residente
--   después: admin global, o rol en el proyecto = admin | fiscalizador
--
-- Qué NO cambia: leer, actualizar y borrar observaciones; las respuestas (observacion_respuestas)
-- y las fotos; las observaciones que ya existen, las haya creado quien las haya creado.
--
-- Efectos a tener presentes:
--   · Una página abierta con una versión anterior a la v70 sigue enseñando los botones al
--     residente; al guardar recibirá el error de la base («new row violates row-level security
--     policy») y la observación no se crea.
--   · Una observación que un residente tuviera guardada SIN SEÑAL y pendiente de sincronizar ya
--     no podrá subirse: se queda en la cola de ese dispositivo, reintentando sin éxito.
--
-- Se puede repetir: si la política ya no admite al residente, no hace nada. Si la política no
-- existe o no tiene la forma esperada, no cambia nada y lo dice.
--
-- VUELTA ATRÁS:
--   alter policy ola2_insert on public.observaciones
--     with check ((select public.sst_es_admin_global())
--                 or public.sst_rol_en_proyecto(proyecto_id) = any (array['admin','fiscalizador','residente']));
-- ============================================================================

begin;

do $migracion$
declare
  v_check   text;
  v_roles   text;
  v_otras   text;
  v_despues text;
begin
  if to_regclass('public.observaciones') is null then
    raise exception 'No existe public.observaciones: no se aplica nada.';
  end if;
  if to_regprocedure('public.sst_es_admin_global()') is null or to_regprocedure('public.sst_rol_en_proyecto(uuid)') is null then
    raise exception 'Faltan las funciones sst_es_admin_global() o sst_rol_en_proyecto(uuid): no se aplica nada.';
  end if;

  select with_check, roles::text into v_check, v_roles
    from pg_policies
   where schemaname = 'public' and tablename = 'observaciones' and policyname = 'ola2_insert' and cmd = 'INSERT';
  if v_check is null then
    raise exception 'No existe la política ola2_insert (INSERT) en public.observaciones: no se aplica nada.';
  end if;

  -- Las demás políticas de la tabla, para comprobar al final que no se tocaron
  select string_agg(policyname || '|' || cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' order by policyname)
    into v_otras
    from pg_policies
   where schemaname = 'public' and tablename = 'observaciones' and policyname <> 'ola2_insert';

  if v_check !~ 'sst_es_admin_global' or v_check !~ 'sst_rol_en_proyecto' or v_check !~ '''admin''' or v_check !~ '''fiscalizador''' then
    raise exception 'La política ola2_insert no tiene la forma esperada (admin global o rol en el proyecto): no se cambia nada.';
  end if;

  if v_check !~ '''residente''' then
    raise notice 'La política ola2_insert ya no admite al residente: no se cambia nada';
  else
    alter policy ola2_insert on public.observaciones
      with check ((select public.sst_es_admin_global())
                  or public.sst_rol_en_proyecto(proyecto_id) = any (array['admin', 'fiscalizador']));
    raise notice 'Política ola2_insert de public.observaciones: el residente ya no puede crear observaciones';
  end if;

  -- ── Comprobación dentro de la transacción: si algo queda mal, no se aplica nada ──
  select with_check into v_check
    from pg_policies
   where schemaname = 'public' and tablename = 'observaciones' and policyname = 'ola2_insert' and cmd = 'INSERT';
  if v_check ~ '''residente''' or v_check !~ 'sst_es_admin_global' or v_check !~ 'sst_rol_en_proyecto'
     or v_check !~ '''admin''' or v_check !~ '''fiscalizador''' then
    raise exception 'La política ola2_insert no quedó como se esperaba.';
  end if;
  if (select roles::text from pg_policies where schemaname = 'public' and tablename = 'observaciones' and policyname = 'ola2_insert') is distinct from v_roles then
    raise exception 'Cambiaron los roles a los que se aplica la política ola2_insert.';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.observaciones'::regclass) then
    raise exception 'public.observaciones no tiene activada la seguridad por filas.';
  end if;
  select string_agg(policyname || '|' || cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' order by policyname)
    into v_despues
    from pg_policies
   where schemaname = 'public' and tablename = 'observaciones' and policyname <> 'ola2_insert';
  if v_despues is distinct from v_otras then
    raise exception 'Cambió otra política de public.observaciones: no se aplica nada.';
  end if;
end $migracion$;

commit;
