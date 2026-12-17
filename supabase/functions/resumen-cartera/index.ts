// Edge Function: resumen-cartera
//
// Agente matinal: arma los indicadores de la cartera (mismos criterios que el
// Panel Cartera del frontend), pide a Claude Haiku un resumen ejecutivo por
// conjunto de proyectos, y lo entrega a cada destinatario como notificación
// persistente (tabla notificaciones, tipo 'resumen_cartera') + Web Push
// (reutilizando la función enviar-push existente).
//
// Invocación: cron (pg_cron + pg_net) con la cabecera x-cron-secret, que se comprueba dentro de
// la base contra el secreto de Vault «resumen_cartera_cron_secret» (función SQL
// public.resumen_cartera_cron_valido, migración 20261202); o manualmente por un usuario admin
// autenticado (Bearer JWT).
//
// Requiere: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY y, para el push, la función
//           SQL public.llamada_de_servicio (migración 20261203).
// Opcional: RESUMEN_CARTERA_DESTINATARIOS = 'equipo' para enviarlo también a los
//           fiscalizadores; sin él (o con otro valor) solo lo reciben los admins.
// El secreto CRON_SECRET de las Edge Functions ya no se lee: la cabecera del cron solo se valida
// contra Vault. Tampoco se lee ya SUPABASE_ANON_KEY: a enviar-push se la llama con la clave de
// servicio (la antigua mientras la base la reconozca; después, la nueva), y la respuesta dice cuál
// se usó («antigua» o «nueva»), nunca su valor.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const PROMPT_RESUMEN = `Eres el asistente matinal de HIDIVO, fiscalizadora de obras. Con los indicadores entregados, escribe un resumen ejecutivo de la cartera en español, máximo 120 palabras, tono directo de ingeniero a ingeniero. Empieza por lo urgente (rojos, vencimientos, suspensiones), luego amarillos, y cierra con una línea de lo que está en verde. Sin saludos, sin markdown, solo el texto. Si no hay nada urgente, dilo en la primera línea.`;

// Fecha YYYY-MM-DD en Ecuador (mismo criterio que hoyEcuador() del frontend)
function hoyEcuador(desplazamientoDias = 0): string {
  const d = new Date(Date.now() + desplazamientoDias * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil' }).format(d);
}

// Lee TODAS las filas de una tabla, por páginas de 1.000 con .range() y un orden estable (por
// defecto, id): PostgREST corta cada respuesta en max-rows (1.000) SIN avisar, y con la cartera
// completa varias de estas tablas ya pasan de esa cifra. `filtrar` añade los filtros de la
// lectura (.eq, .in…). Si una página devuelve error LANZA con el nombre de la tabla: el resumen
// no se calcula con datos parciales (la función responde 500).
// deno-lint-ignore no-explicit-any
async function leerPaginado(sb: any, tabla: string, columnas: string, filtrar?: ((q: any) => any) | null, orden: string[] = ['id'], tam = 1000): Promise<any[]> {
  // deno-lint-ignore no-explicit-any
  const filas: any[] = [];
  for (let desde = 0; ; desde += tam) {
    let q = sb.from(tabla).select(columnas);
    if (filtrar) q = filtrar(q);
    for (const columna of orden) q = q.order(columna);
    const { data, error } = await q.range(desde, desde + tam - 1);
    if (error) throw new Error(`No se pudo leer la tabla ${tabla}: ${error.message || String(error)}`);
    filas.push(...(data || []));
    if (!data || data.length < tam) break;
  }
  return filas;
}

function fechaLegibleEcuador(): string {
  return new Intl.DateTimeFormat('es-EC', {
    timeZone: 'America/Guayaquil', weekday: 'long', day: 'numeric', month: 'long'
  }).format(new Date());
}

// Estados que puede devolver public.resumen_cartera_cron_valido (cualquier otra cosa es error_rpc).
const ESTADOS_CRON = ['ok', 'no_coincide', 'sin_cabecera', 'sin_secreto', 'sin_vault'];

// ── INICIO clave de servicio (bloque idéntico en todas las funciones) ──
// De dónde sale la clave de servicio con la que la función lee la base. Primero la variable
// SUPABASE_SERVICE_ROLE_KEY, si existe; después TODAS las claves de SUPABASE_SECRET_KEYS (un JSON
// {nombre: clave}): «default» primero, si la hay, y luego las demás por nombre, porque la clave de
// un proyecto no tiene por qué llamarse «default». Se queda con la primera que la base reconoce
// como de servicio: la que puede ejecutar public.llamada_de_servicio() (migración 20261203). No se
// compara ninguna cadena ni se mira el formato de la clave. «antigua» y «nueva» dicen de qué
// VARIABLE salió la clave, no qué formato tiene. Si Supabase retira SUPABASE_SERVICE_ROLE_KEY, o
// la base deja de reconocer su clave, la función pasa sola a las de SUPABASE_SECRET_KEYS; si no
// queda ninguna válida, responde 500 con SIN_CLAVE_DE_SERVICIO.
const OPCIONES_CLIENTE = { auth: { persistSession: false, autoRefreshToken: false } };
const SIN_CLAVE_DE_SERVICIO = 'Función sin clave de servicio: la base no reconoce la de SUPABASE_SERVICE_ROLE_KEY ni ninguna de SUPABASE_SECRET_KEYS';

function clavesDeServicio(): { clave: string; origen: string }[] {
  const lista: { clave: string; origen: string }[] = [];
  const anadir = (valor: unknown, origen: string) => {
    const clave = typeof valor === 'string' ? valor.trim() : '';
    if (clave && !lista.some(c => c.clave === clave)) lista.push({ clave, origen });
  };
  anadir(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), 'antigua');
  try {
    const nuevas = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || 'null');
    if (nuevas && typeof nuevas === 'object' && !Array.isArray(nuevas)) {
      const nombres = Object.keys(nuevas).sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a < b ? -1 : a > b ? 1 : 0));
      for (const nombre of nombres) anadir(nuevas[nombre], 'nueva');
    }
  } catch (_e) { /* variable ausente o con otro formato: queda la de SUPABASE_SERVICE_ROLE_KEY */ }
  return lista;
}

// ¿Esta clave es de servicio? Se usa esa misma clave para llamar a public.llamada_de_servicio():
// solo responde 'ok' si la API la acepta y la base la trata como service_role. Con la clave
// pública de la app o con la sesión de un usuario la base responde «permission denied».
async function esClaveDeServicio(clave: string): Promise<boolean> {
  if (!clave || clave.length < 20 || clave.length > 2048) return false;
  try {
    const cliente = createClient(Deno.env.get('SUPABASE_URL')!, clave, OPCIONES_CLIENTE);
    const { data, error } = await cliente.rpc('llamada_de_servicio');
    return !error && data === 'ok';
  } catch (_e) {
    return false;
  }
}

// La clave de servicio de esta función y su cliente. Se recuerda cinco minutos: si la clave se
// rota o se desactiva, la función vuelve a elegir sin esperar a que Supabase la reinicie.
// deno-lint-ignore no-explicit-any
let _servicio: { sb: any; clave: string; origen: string; caduca: number } | null = null;
async function servicio() {
  if (_servicio && Date.now() < _servicio.caduca) return _servicio;
  _servicio = null;
  for (const c of clavesDeServicio()) {
    if (await esClaveDeServicio(c.clave)) {
      _servicio = {
        sb: createClient(Deno.env.get('SUPABASE_URL')!, c.clave, OPCIONES_CLIENTE),
        clave: c.clave, origen: c.origen, caduca: Date.now() + 5 * 60 * 1000
      };
      return _servicio;
    }
  }
  return null;
}
// ── FIN clave de servicio ──

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

    const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!anthropicKey) return json({ error: 'ANTHROPIC_API_KEY no configurada' }, 500);

    const sPropio = await servicio();
    if (!sPropio) return json({ error: SIN_CLAVE_DE_SERVICIO }, 500);
    const sb = sPropio.sb;

    // ── Autorización: cron (x-cron-secret comprobado contra Vault) o admin autenticado ──
    // La cabecera se valida DENTRO de la base, con public.resumen_cartera_cron_valido (solo para
    // service_role), contra el mismo secreto de Vault del que la lee el job: el valor vive en un
    // solo sitio. La función SQL devuelve un estado, nunca el secreto; sin cabecera ni se llama.
    const headerSecret = req.headers.get('x-cron-secret') || '';
    let motivo = 'sin_cabecera';
    if (headerSecret) {
      motivo = 'error_rpc';
      try {
        const { data: estado, error: errCron } = await sb.rpc('resumen_cartera_cron_valido', { p_candidato: headerSecret });
        if (errCron) console.error('resumen-cartera: no se pudo validar x-cron-secret (código ' + (errCron.code || 'sin código') + ')');
        else if (typeof estado === 'string' && ESTADOS_CRON.includes(estado)) motivo = estado;
      } catch (_e) {
        console.error('resumen-cartera: no se pudo validar x-cron-secret (la base no respondió)');
      }
    }
    let autorizado = motivo === 'ok';

    if (!autorizado) {
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      if (token) {
        const { data: userData } = await sb.auth.getUser(token);
        if (userData?.user) {
          const { data: perfil } = await sb.from('perfiles').select('rol').eq('id', userData.user.id).maybeSingle();
          autorizado = perfil?.rol === 'admin';
        }
      }
    }
    // El motivo dice por qué no pasó la cabecera del cron; no lleva ningún valor.
    if (!autorizado) return json({ error: 'No autorizado', motivo }, 401);

    // ── Proyectos activos (excluye liquidados; incluye estado_cierre null) ──
    const { data: proyectos, error: errProy } = await sb.from('proyectos')
      .select('id,nombre,estado,estado_cierre')
      .or('estado_cierre.is.null,estado_cierre.neq.liquidado');
    if (errProy) return json({ error: 'Proyectos: ' + errProy.message }, 500);
    const activos = proyectos || [];
    if (!activos.length) return json({ ok: true, mensaje: 'Sin proyectos activos' });
    const ids = activos.map(p => p.id);

    // ── Destinatarios: admins (cartera completa) y fiscalizadores (sus proyectos) ──
    // Las lecturas van paginadas; si alguna falla, leerPaginado lanza y la función responde 500
    // con el nombre de la tabla (catch del final), sin enviar un resumen incompleto.
    // Mientras no esté la fase 2 (mismas reglas que el Panel Cartera) el resumen va SOLO a los
    // admins globales, lo dispare el cron o «Generar ahora». Se abre a los fiscalizadores con el
    // secreto RESUMEN_CARTERA_DESTINATARIOS=equipo (cualquier otro valor, o ninguno: solo admins);
    // en modo solo admins proyecto_miembros ni se lee.
    const soloAdmins = (Deno.env.get('RESUMEN_CARTERA_DESTINATARIOS') || '').trim().toLowerCase() !== 'equipo';
    const [admins, miembrosFis] = await Promise.all([
      leerPaginado(sb, 'perfiles', 'id', q => q.eq('rol', 'admin')),
      soloAdmins ? Promise.resolve([]) : leerPaginado(sb, 'proyecto_miembros', 'usuario_id,proyecto_id', q => q.eq('rol', 'fiscalizador').in('proyecto_id', ids))
    ]);

    const proyectosPorUsuario = new Map<string, Set<string>>();
    admins.forEach(a => proyectosPorUsuario.set(a.id, new Set(ids)));
    miembrosFis.forEach(m => {
      if (proyectosPorUsuario.has(m.usuario_id)) return; // admin ya tiene todo
      if (!proyectosPorUsuario.get(m.usuario_id)) proyectosPorUsuario.set(m.usuario_id, new Set());
      proyectosPorUsuario.get(m.usuario_id)!.add(m.proyecto_id);
    });
    // Sin proyectos activos → no se envía nada
    for (const [uid, set] of proyectosPorUsuario) if (!set.size) proyectosPorUsuario.delete(uid);
    const destinatarios = soloAdmins ? 'admins' : 'equipo';
    if (!proyectosPorUsuario.size) return json({ ok: true, mensaje: 'Sin destinatarios', destinatarios });

    // ── Indicadores por proyecto (mismos criterios que cargarCartera del frontend) ──
    const hoyStr = hoyEcuador();
    const limite5 = hoyEcuador(5);
    const hoyMs = new Date(hoyStr + 'T00:00:00').getTime();

    // Siete lecturas por proyecto, todas completas (paginadas, orden estable por id; el cronograma
    // por creación e id, que fija cuál es la última fila de cada rubro).
    const [rubros, cronTodo, lineasBase, planillas, garantias, observaciones, solicitudes] = await Promise.all([
      leerPaginado(sb, 'rubros', 'id,proyecto_id,monto_contrato,total_produccion', q => q.in('proyecto_id', ids)),
      leerPaginado(sb, 'cronograma_rubros', 'proyecto_id,rubro_id,fecha_inicio,fecha_fin,linea_base_id', q => q.in('proyecto_id', ids), ['created_at', 'id']),
      leerPaginado(sb, 'lineas_base', 'id,proyecto_id', q => q.eq('activa', true).in('proyecto_id', ids)),
      leerPaginado(sb, 'planillas_pago', 'proyecto_id,estado', q => q.in('estado', ['enviada', 'en_revision']).in('proyecto_id', ids)),
      leerPaginado(sb, 'garantias', 'proyecto_id,vigencia_hasta', q => q.eq('estado', 'vigente').in('proyecto_id', ids)),
      leerPaginado(sb, 'observaciones', 'proyecto_id,created_at', q => q.eq('estado', 'abierta').in('proyecto_id', ids)),
      leerPaginado(sb, 'solicitudes', 'proyecto_id', q => q.in('estado', ['pendiente', 'en_revision']).in('proyecto_id', ids))
    ]);

    // Una fila de cronograma cuenta solo si su LB es la activa DEL PROYECTO de la
    // fila (igual que Curva S y Dashboard). Antes bastaba con que fuera cualquier
    // LB activa de la cartera: 89 filas de Hospitalización colgadas de la LB de
    // Parqueadero se sumaban dos veces. Sin LB activa, se leen todas (como en la app).
    const lbPorProyecto: Record<string, string> = {};
    lineasBase.forEach(l => { lbPorProyecto[l.proyecto_id] = l.id; });
    const cron = cronTodo.filter(c => {
      const lbActiva = lbPorProyecto[c.proyecto_id];
      return lbActiva ? c.linea_base_id === lbActiva : true;
    });

    type Ind = {
      nombre: string; estado: string; vigente: number; ejecutado: number; plan: number; ev: number;
      garVencidas: number; garPorVencer: number; obs: number; obsDiasMax: number;
      planillasRev: number; sol: number;
    };
    const porP: Record<string, Ind> = {};
    activos.forEach(p => porP[p.id] = {
      nombre: p.nombre || 'Proyecto', estado: p.estado || '', vigente: 0, ejecutado: 0, plan: 0, ev: 0,
      garVencidas: 0, garPorVencer: 0, obs: 0, obsDiasMax: 0, planillasRev: 0, sol: 0
    });
    const montoRubro: Record<string, number> = {};
    const produccionRubro: Record<string, number> = {};
    rubros.forEach(r => {
      const p = porP[r.proyecto_id]; if (!p) return;
      p.vigente += (r.monto_contrato || 0); p.ejecutado += (r.total_produccion || 0);
      montoRubro[r.id] = r.monto_contrato || 0;
      produccionRubro[r.id] = r.total_produccion || 0;
    });
    cron.forEach(c => {
      const p = porP[c.proyecto_id]; if (!p || !c.fecha_inicio || !c.fecha_fin) return;
      const ini = new Date(c.fecha_inicio + 'T00:00:00').getTime();
      const fin = new Date(c.fecha_fin + 'T00:00:00').getTime();
      const frac = fin <= ini ? (hoyMs >= fin ? 1 : 0) : Math.max(0, Math.min(1, (hoyMs - ini) / (fin - ini)));
      const peso = p.vigente > 0 ? ((montoRubro[c.rubro_id] || 0) / p.vigente * 100) : 0;
      p.plan += peso * frac;
      // EV del SPI: mismo universo que el núcleo EVM de la app — solo los
      // rubros con cronograma en la línea base activa (p.ejecutado, que suma
      // todos los rubros, se sigue usando para el texto de avance real).
      p.ev += p.vigente > 0 ? (produccionRubro[c.rubro_id] || 0) / p.vigente * 100 : 0;
    });
    planillas.forEach(pl => { if (porP[pl.proyecto_id]) porP[pl.proyecto_id].planillasRev++; });
    garantias.forEach(g => {
      const p = porP[g.proyecto_id]; if (!p || !g.vigencia_hasta) return; // fechas null se ignoran
      if (g.vigencia_hasta < hoyStr) p.garVencidas++;
      else if (g.vigencia_hasta <= limite5) p.garPorVencer++;
    });
    observaciones.forEach(o => {
      const p = porP[o.proyecto_id]; if (!p) return;
      p.obs++;
      if (o.created_at) {
        const dias = Math.floor((Date.now() - new Date(o.created_at).getTime()) / 86400000);
        if (dias > p.obsDiasMax) p.obsDiasMax = dias;
      }
    });
    solicitudes.forEach(s => { if (porP[s.proyecto_id]) porP[s.proyecto_id].sol++; });

    // Semáforo, SPI y atraso — misma fórmula que el Panel Cartera
    const lineaProyecto = (pid: string): string => {
      const d = porP[pid];
      const real = d.vigente > 0 ? d.ejecutado / d.vigente * 100 : 0;
      const spi = d.plan > 0.5 ? (d.ev / d.plan) : null;
      let atraso = 0;
      if (spi && spi < 1) {
        const crons = cron.filter(c => c.proyecto_id === pid && c.fecha_inicio);
        if (crons.length) {
          const iniMin = Math.min(...crons.map(c => new Date(c.fecha_inicio + 'T00:00:00').getTime()));
          const diasTrans = Math.max(0, (hoyMs - iniMin) / 86400000);
          atraso = Math.round(diasTrans * (1 / spi - 1));
        }
      }
      const pend = d.obs + d.sol + d.planillasRev;
      let sem = 'VERDE';
      if ((spi !== null && spi < 0.85) || d.garVencidas > 0 || atraso > 30) sem = 'ROJO';
      else if ((spi !== null && spi < 0.95) || d.garPorVencer > 0 || pend > 5) sem = 'AMARILLO';
      const partes = [
        `avance ${real.toFixed(1)}% vs plan ${d.plan.toFixed(1)}%`,
        spi !== null ? `SPI ${spi.toFixed(2)}` : 'sin cronograma',
        atraso > 0 ? `~${atraso} días de atraso` : null,
        d.garVencidas ? `${d.garVencidas} garantía(s) VENCIDA(S)` : null,
        d.garPorVencer ? `${d.garPorVencer} garantía(s) por vencer en ≤5 días` : null,
        d.obs ? `${d.obs} observación(es) abierta(s)${d.obsDiasMax ? ` (la más antigua lleva ${d.obsDiasMax} días sin responder)` : ''}` : null,
        d.planillasRev ? `${d.planillasRev} planilla(s) en revisión` : null,
        d.sol ? `${d.sol} solicitud(es) pendiente(s)` : null,
        d.estado === 'pausado' ? 'PROYECTO SUSPENDIDO/PAUSADO' : null
      ].filter(Boolean).join('; ');
      return `- [${sem}] ${d.nombre}: ${partes}`;
    };

    // ── Agrupar usuarios por conjunto de proyectos (una llamada IA por grupo) ──
    const grupos = new Map<string, { proyectoIds: string[]; usuarios: string[] }>();
    for (const [uid, set] of proyectosPorUsuario) {
      const clave = [...set].sort().join(',');
      if (!grupos.has(clave)) grupos.set(clave, { proyectoIds: [...set], usuarios: [] });
      grupos.get(clave)!.usuarios.push(uid);
    }

    const fechaLegible = fechaLegibleEcuador();
    const titulo = `Resumen de cartera — ${fechaLegible}`;
    const supaUrl = Deno.env.get('SUPABASE_URL')!;
    const errores: string[] = [];
    let entregados = 0;
    // Qué clave de servicio se usó para llamar a enviar-push: 'nueva', 'antigua' o null (ninguna
    // válida, o no hubo push). Nunca el valor.
    let claveDePush: string | null = null;

    for (const [, grupo] of grupos) {
      try {
        const indicadores = grupo.proyectoIds.map(lineaProyecto).join('\n');

        const resp = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'claude-haiku-4-5',
            max_tokens: 500,
            messages: [{ role: 'user', content: `${PROMPT_RESUMEN}\n\nINDICADORES DE HOY (${hoyStr}):\n${indicadores}` }]
          })
        });
        if (!resp.ok) throw new Error(`Anthropic ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
        const data = await resp.json();
        const resumen = (data.content || []).filter((b: { type: string }) => b.type === 'text')
          .map((b: { text: string }) => b.text).join('\n').trim();
        if (!resumen) throw new Error('El modelo no devolvió texto');

        // Notificación persistente por usuario (errores individuales no abortan el grupo).
        // Esquema real de la tabla existente: perfil_id / mensaje / url_destino / created_at.
        for (const uid of grupo.usuarios) {
          const { error: insErr } = await sb.from('notificaciones').insert({
            perfil_id: uid, tipo: 'resumen_cartera', titulo, mensaje: resumen, url_destino: '/HidivoGdP/'
          });
          if (insErr) { errores.push(`notif ${uid}: ${insErr.message}`); continue; }
          entregados++;
        }

        // Web Push del grupo completo, reutilizando enviar-push. Esa función solo acepta la sesión
        // de un usuario o una clave de servicio: aquí va la clave de servicio, en apikey y, por
        // compatibilidad con la puerta de Supabase, también como Bearer.
        try {
          const s = await servicio();
          if (!s) throw new Error('sin clave de servicio válida');
          claveDePush = s.origen;
          const pushResp = await fetch(`${supaUrl}/functions/v1/enviar-push`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'apikey': s.clave, 'Authorization': `Bearer ${s.clave}` },
            body: JSON.stringify({
              usuarioIds: grupo.usuarios,
              titulo: `🌅 ${titulo}`,
              cuerpo: resumen.split('\n')[0].slice(0, 140),
              url: '/HidivoGdP/',
              tag: 'resumen_cartera'
            })
          });
          if (!pushResp.ok) errores.push(`push grupo: HTTP ${pushResp.status}`);
        } catch (e) { errores.push('push grupo: ' + (e as Error).message); }

      } catch (e) {
        errores.push('grupo: ' + (e as Error).message);
        console.error('resumen-cartera grupo:', e);
      }
    }

    return json({ ok: true, proyectos: activos.length, grupos: grupos.size, entregados, destinatarios, errores, clave_de_servicio: claveDePush });

  } catch (err) {
    console.error('resumen-cartera:', err);
    return json({ error: (err as Error).message || 'Error interno' }, 500);
  }
});
