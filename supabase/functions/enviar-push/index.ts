// Edge Function: enviar-push
//
// Envía un aviso Web Push a usuarios de la app.
//
// Quién puede llamarla (se comprueba AQUÍ DENTRO; desplegar con --no-verify-jwt):
//   · La app, con la sesión de un usuario que sea admin global, admin de la empresa gestora del
//     proyecto, o fiscalizador o residente del proyecto. Los destinatarios los calcula la
//     función: los residentes de ESE proyecto menos quien avisa. La lista `usuarioIds` que mande
//     la app no cuenta.
//   · Otra función (resumen-cartera), con la clave de servicio: destinatarios = `usuarioIds`.
//   · Cualquier otra llamada: 401 o 403, sin leer ni enviar nada.
//
// La sesión se valida preguntando a Auth con la clave PÚBLICA (la que manda la app en apikey o la
// del entorno) y el token del usuario, igual que hace la propia app; no depende de la clave de
// servicio. El 401 dice el motivo y nunca un valor: sin_credenciales, app_desactualizada (en
// Authorization viene la clave pública y no hay sesión: una página anterior a la v67),
// sesion_no_valida (con lo que respondió Auth) o clave_no_valida. TEMPORAL, para el canario: las
// respuestas a un admin global llevan `diagnostico_sesion` (ver diagnosticoSesion).
//
// Límites: título de 120 caracteres, cuerpo de 300, etiqueta de una lista cerrada y enlace solo a
// pantallas de la app. La respuesta no lleva direcciones de suscripción.
//
// Requiere: SUPABASE_URL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY y la clave de servicio que inyecta
// Supabase (SUPABASE_SERVICE_ROLE_KEY mientras la base la reconozca; después, la de
// SUPABASE_SECRET_KEYS), más la función SQL public.llamada_de_servicio (migración 20261203). Ya
// no usa el secreto manual SERVICE_ROLE_KEY ni lleva escrita la dirección del proyecto.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'https://esm.sh/web-push@3.6.7';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

// ── INICIO clave de servicio (bloque idéntico en resumen-cartera, enviar-push y notificar-observacion) ──
// Supabase retira a principios de 2027 las claves antiguas (anon y service_role). La función
// prueba primero la clave de servicio antigua (SUPABASE_SERVICE_ROLE_KEY), que es la que usan hoy
// todas las funciones del proyecto, y después la secreta nueva (SUPABASE_SECRET_KEYS: un JSON
// {nombre: clave}; se usa «default»), y se queda con la primera que la base reconoce como de
// servicio: la que puede ejecutar public.llamada_de_servicio() (migración 20261203). No se compara
// ninguna cadena ni se mira el formato de la clave. Cuando Supabase desactive la antigua, la base
// dejará de reconocerla y la función pasará sola a la nueva.
const OPCIONES_CLIENTE = { auth: { persistSession: false, autoRefreshToken: false } };

function clavesDeServicio(): { clave: string; origen: string }[] {
  const lista: { clave: string; origen: string }[] = [];
  const antigua = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  if (antigua) lista.push({ clave: antigua, origen: 'antigua' });
  try {
    const nuevas = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || 'null');
    const porDefecto = nuevas && typeof nuevas === 'object' ? nuevas['default'] : null;
    if (typeof porDefecto === 'string' && porDefecto.trim()) lista.push({ clave: porDefecto.trim(), origen: 'nueva' });
  } catch (_e) { /* variable ausente o con otro formato: queda la antigua */ }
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

// ── INICIO quién llama (bloque idéntico en enviar-push y notificar-observacion) ──
// Desplegar con --no-verify-jwt. La puerta de Supabase solo mira que venga ALGUNA clave, y deja
// pasar a cualquiera que tenga la clave pública de la app: el control se hace aquí.
//   · La app manda el token de la SESIÓN en Authorization y la clave pública en apikey.
//   · Otra función manda la clave de servicio en apikey (y también como Bearer).
//   · Una página anterior a la v67 manda la clave pública en Authorization y ninguna sesión: no
//     entra, y el 401 se lo dice (app_desactualizada).
type Llamador =
  | { tipo: 'servicio' }
  | { tipo: 'usuario'; userId: string; validadaCon: string }
  | { tipo: 'nadie'; motivo: string; detalle?: string };

// Claves públicas con las que se puede preguntar a Auth por una sesión: la que mandó la app en
// apikey y, por si no vino, las del entorno (la nueva y la anónima antigua).
function clavesPublicas(apikey: string): string[] {
  const lista: string[] = [];
  if (apikey) lista.push(apikey);
  try {
    const nuevas = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') || 'null');
    const porDefecto = nuevas && typeof nuevas === 'object' ? nuevas['default'] : null;
    if (typeof porDefecto === 'string' && porDefecto.trim()) lista.push(porDefecto.trim());
  } catch (_e) { /* variable ausente o con otro formato */ }
  const antigua = (Deno.env.get('SUPABASE_ANON_KEY') || '').trim();
  if (antigua) lista.push(antigua);
  return [...new Set(lista)];
}

// ¿Es una clave PÚBLICA de la app, la que va escrita en index.html? Lo es si tiene el prefijo de
// las claves publicables de Supabase o si es una de las públicas del entorno (la nueva o la
// anónima antigua). Solo sirve para poner nombre a un rechazo: no da ni quita acceso.
function esClavePublica(valor: string): boolean {
  return !!valor && (valor.startsWith('sb_publishable_') || clavesPublicas('').includes(valor));
}

// Lo que responde Auth cuando se le pregunta de quién es un token, con el cliente que se le pase:
// el id del usuario, o el estado y el código del rechazo (nunca un valor).
// deno-lint-ignore no-explicit-any
async function preguntarASesion(cliente: any, token: string): Promise<{ userId: string | null; detalle: string }> {
  try {
    const { data, error } = await cliente.auth.getUser(token);
    if (!error && data?.user?.id) return { userId: data.user.id, detalle: 'ok' };
    return { userId: null, detalle: 'auth ' + (error?.status ?? 'sin estado') + (error?.code ? ' ' + error.code : '') };
  } catch (_e) {
    return { userId: null, detalle: 'auth no respondió' };
  }
}

// ¿De quién es esta sesión? Se pregunta a Auth igual que lo hace la propia app: con la clave
// PÚBLICA en apikey y el token del usuario en Authorization, que es la única combinación que
// Supabase documenta. El cliente de servicio queda como último recurso: con una clave secreta
// nueva en apikey Supabase no dice qué hace con el token de un usuario, y ese camino no se ha
// probado nunca en producción (el 4-dic-2026 las funciones solo recibieron llamadas de una página
// anterior a la v67, que no mandaba sesión).
// deno-lint-ignore no-explicit-any
async function usuarioDeLaSesion(token: string, apikey: string, sb: any): Promise<{ userId: string | null; validadaCon: string; detalle: string }> {
  let detalle = '';
  for (const clave of clavesPublicas(apikey)) {
    if (clave === token || clave.length < 20 || clave.length > 2048) continue;
    const r = await preguntarASesion(createClient(Deno.env.get('SUPABASE_URL')!, clave, OPCIONES_CLIENTE), token);
    if (r.userId) return { userId: r.userId, validadaCon: 'clave_publica', detalle: 'ok' };
    detalle = r.detalle;
  }
  const r = await preguntarASesion(sb, token);
  if (r.userId) return { userId: r.userId, validadaCon: 'clave_de_servicio', detalle: 'ok' };
  // Lo que se cuenta es lo que respondió Auth por el camino normal (clave pública); si no hubo
  // ninguna clave pública con la que preguntar, lo que respondió al cliente de servicio.
  return { userId: null, validadaCon: 'ninguna', detalle: detalle || r.detalle };
}

// deno-lint-ignore no-explicit-any
async function quienLlama(req: Request, sb: any): Promise<Llamador> {
  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer(\s+|$)/i, '').trim();
  const apikey = (req.headers.get('apikey') || '').trim();
  if (!bearer && !apikey) return { tipo: 'nadie', motivo: 'sin_credenciales' };
  // Sesión de usuario: un token con forma de JWT que no sea la misma clave que viene en apikey
  const pareceSesion = !!bearer && bearer !== apikey && bearer.split('.').length === 3;
  let detalle = '';
  if (pareceSesion) {
    const s = await usuarioDeLaSesion(bearer, apikey, sb);
    if (s.userId) return { tipo: 'usuario', userId: s.userId, validadaCon: s.validadaCon };
    detalle = s.detalle;
  }
  // Clave de servicio: la de apikey y, si no lo es, la del Bearer
  if (apikey && await esClaveDeServicio(apikey)) return { tipo: 'servicio' };
  if (bearer && bearer !== apikey && await esClaveDeServicio(bearer)) return { tipo: 'servicio' };
  // Nadie que pueda entrar. El motivo dice por qué, de lo más concreto a lo más general:
  //   · app_desactualizada: en Authorization viene la clave pública y no hay sesión. Es lo que
  //     manda una página anterior a la v67, y lo que recibieron las funciones el 4-dic-2026.
  //   · sesion_no_valida: un token de sesión que Auth no dio por bueno (con lo que respondió Auth).
  //   · clave_no_valida: cualquier otra cosa.
  if (esClavePublica(bearer)) return { tipo: 'nadie', motivo: 'app_desactualizada' };
  return pareceSesion ? { tipo: 'nadie', motivo: 'sesion_no_valida', detalle } : { tipo: 'nadie', motivo: 'clave_no_valida' };
}

// Texto del 401. Una página anterior a la v67 solo escribe en su consola el campo `error`: por
// eso el rechazo a una app desactualizada lo dice ahí mismo, además de en `motivo`.
function textoDelRechazo(motivo: string): string {
  return motivo === 'app_desactualizada'
    ? 'App desactualizada: esta página de HIDIVO es de una versión anterior y no manda tu sesión. Recárgala para que salgan los avisos.'
    : 'No autorizado';
}

// TEMPORAL, para el canario: dice, SIN ningún valor, con qué se validó la sesión, qué clave de
// servicio usa la función y qué responde Auth cuando se le pregunta por esa misma sesión con cada
// clave de servicio del entorno (la antigua y la nueva), que es lo que Supabase no documenta.
// Solo se calcula cuando avisa un admin global. Se quita después del canario.
async function diagnosticoSesion(req: Request, validadaCon: string): Promise<Record<string, unknown>> {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer(\s+|$)/i, '').trim();
  const s = await servicio();
  const d: Record<string, unknown> = { validada_con: validadaCon, clave_de_servicio: s ? s.origen : 'ninguna' };
  for (const c of clavesDeServicio()) {
    const r = await preguntarASesion(createClient(Deno.env.get('SUPABASE_URL')!, c.clave, OPCIONES_CLIENTE), token);
    d['sesion_con_clave_' + c.origen] = r.detalle;
  }
  return d;
}

// Roles de proyecto que tienen en la app las pantallas desde las que se avisa.
const ROLES_QUE_AVISAN = ['fiscalizador', 'residente'];

// ¿Con qué rol puede esta persona disparar avisos de este proyecto? 'admin' (admin global),
// 'admin_empresa' (admin de la empresa gestora del proyecto: la misma regla que el resto de
// funciones), el rol de su membresía si es uno de los que avisan, o null si no puede.
// deno-lint-ignore no-explicit-any
async function rolParaAvisar(sb: any, userId: string, proyectoId: string): Promise<string | null> {
  const { data: perfil, error: errPerfil } = await sb.from('perfiles').select('rol, empresa_id').eq('id', userId).maybeSingle();
  if (errPerfil) throw new Error('No se pudo leer el perfil de quien avisa');
  if (perfil?.rol === 'admin') return 'admin';
  if (perfil?.rol === 'admin_empresa' && perfil.empresa_id) {
    const { data: proyecto } = await sb.from('proyectos').select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (proyecto?.empresa_id && proyecto.empresa_id === perfil.empresa_id) {
      const { data: empresa } = await sb.from('empresas').select('es_gestora, activa').eq('id', perfil.empresa_id).maybeSingle();
      if (empresa?.es_gestora === true && empresa?.activa === true) return 'admin_empresa';
    }
  }
  const { data: membresias, error: errMiembro } = await sb.from('proyecto_miembros').select('rol').eq('usuario_id', userId).eq('proyecto_id', proyectoId);
  if (errMiembro) throw new Error('No se pudo leer la membresía de quien avisa');
  const membresia = (membresias || []).find((m: { rol: string }) => ROLES_QUE_AVISAN.includes(m.rol));
  return membresia ? membresia.rol : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Texto acotado: sin caracteres de control (los saltos de línea solo si se piden) y recortado a
// `max` caracteres contando por puntos de código, para no partir un emoji.
function texto(valor: unknown, max: number, conSaltos = false): string {
  if (typeof valor !== 'string' && typeof valor !== 'number') return '';
  const limpio = String(valor).replace(conSaltos ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, ' ').trim();
  const puntos = Array.from(limpio);
  return puntos.length > max ? puntos.slice(0, max - 1).join('') + '…' : limpio;
}
// ── FIN quién llama ──

// Etiquetas que la app y resumen-cartera usan para agrupar avisos; cualquier otra se descarta.
const ETIQUETAS = ['observacion', 'solicitud', 'planilla', 'libro', 'resumen_cartera'];
const MAX_DESTINATARIOS = 500;

// Un aviso solo puede llevar a pantallas de la app (el mismo filtro que aplica el service
// worker). Aquí solo se aceptan rutas: cualquier dirección completa, de cualquier sitio, o una
// ruta fuera de /HidivoGdP/ se cambia por la portada.
const ORIGEN_DE_REFERENCIA = 'https://app.invalid';
function rutaDeLaApp(url: unknown): string {
  try {
    const u = new URL(typeof url === 'string' && url ? url : '/HidivoGdP/', ORIGEN_DE_REFERENCIA);
    if (u.origin === ORIGEN_DE_REFERENCIA && u.pathname.startsWith('/HidivoGdP/')) return u.pathname + u.search + u.hash;
  } catch (_e) { /* dirección mal formada: a la portada */ }
  return '/HidivoGdP/';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

    const s = await servicio();
    if (!s) return json({ error: 'La función no tiene una clave de servicio válida' }, 500);
    const sb = s.sb;

    // ── Quién llama (antes de leer nada) ──
    const quien = await quienLlama(req, sb);
    if (quien.tipo === 'nadie') {
      return json({ error: textoDelRechazo(quien.motivo), motivo: quien.motivo, ...(quien.detalle ? { detalle: quien.detalle } : {}) }, 401);
    }
    // TEMPORAL: diagnóstico de la sesión (ver diagnosticoSesion); va en las respuestas al admin
    let diagnostico: Record<string, unknown> | null = null;
    const conDiagnostico = () => (diagnostico ? { diagnostico_sesion: diagnostico } : {});

    // deno-lint-ignore no-explicit-any
    let pedido: any = null;
    try { pedido = await req.json(); } catch (_e) { /* cuerpo vacío o que no es JSON */ }
    if (!pedido || typeof pedido !== 'object' || Array.isArray(pedido)) return json({ error: 'El cuerpo debe ser un objeto JSON' }, 400);

    const titulo = texto(pedido.titulo, 120);
    const cuerpo = texto(pedido.cuerpo, 300);
    const url = rutaDeLaApp(pedido.url);
    const tag = ETIQUETAS.includes(pedido.tag) ? pedido.tag : undefined;

    // ── Destinatarios ──
    let usuarioIds: string[] = [];
    if (quien.tipo === 'servicio') {
      const lista: unknown[] = Array.isArray(pedido.usuarioIds) ? pedido.usuarioIds : [];
      usuarioIds = [...new Set(lista.filter((id): id is string => typeof id === 'string' && UUID.test(id)))];
      if (!usuarioIds.length || !titulo) return json({ error: 'usuarioIds (array) y titulo son obligatorios' }, 400);
      if (usuarioIds.length > MAX_DESTINATARIOS) return json({ error: `Demasiados destinatarios (máximo ${MAX_DESTINATARIOS})` }, 400);
    } else {
      const proyectoId = typeof pedido.proyectoId === 'string' ? pedido.proyectoId.trim() : '';
      if (!UUID.test(proyectoId) || !titulo) return json({ error: 'proyectoId y titulo son obligatorios' }, 400);
      const rol = await rolParaAvisar(sb, quien.userId, proyectoId);
      if (!rol) {
        return json({ error: 'No autorizado: no puedes enviar avisos de este proyecto', motivo: 'sin_permiso_en_el_proyecto' }, 403);
      }
      if (rol === 'admin') diagnostico = await diagnosticoSesion(req, quien.validadaCon);
      // Los residentes de ESE proyecto menos quien avisa: la lista que mande la app no cuenta
      const { data: residentes, error: errRes } = await sb.from('proyecto_miembros')
        .select('usuario_id').eq('proyecto_id', proyectoId).eq('rol', 'residente');
      if (errRes) throw new Error('No se pudo leer los residentes del proyecto');
      const ids: string[] = (residentes || []).map((m: { usuario_id: string }) => m.usuario_id);
      usuarioIds = [...new Set(ids)].filter(id => id && id !== quien.userId);
      if (!usuarioIds.length) return json({ ok: true, mensaje: 'Sin destinatarios', enviados: 0, ...conDiagnostico() });
    }

    const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY');
    const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY');
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return json({ error: 'Claves VAPID no configuradas' }, 500);
    webpush.setVapidDetails('mailto:notificaciones@hidivo.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

    const { data: subs, error: errSubs } = await sb.from('push_subscripciones')
      .select('endpoint, p256dh, auth').in('usuario_id', usuarioIds);
    if (errSubs) throw new Error('No se pudo leer las suscripciones');
    if (!subs || !subs.length) return json({ ok: true, mensaje: 'Sin suscripciones activas para estos usuarios', enviados: 0, ...conDiagnostico() });

    const payload = JSON.stringify({ titulo, cuerpo, url, tag });

    let enviados = 0;
    const errores: string[] = [];
    const endpointsInvalidos: string[] = [];

    for (const sub of subs) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        enviados++;
      } catch (err) {
        const codigo = (err as { statusCode?: number }).statusCode;
        // 410/404 = la suscripción ya no es válida (el usuario desinstaló, revocó el permiso, etc.)
        if (codigo === 410 || codigo === 404) endpointsInvalidos.push(sub.endpoint);
        else errores.push(codigo ? `HTTP ${codigo}` : 'sin respuesta del servicio de push');
      }
    }

    // Limpiar suscripciones muertas para no reintentarlas en el futuro
    if (endpointsInvalidos.length) {
      await sb.from('push_subscripciones').delete().in('endpoint', endpointsInvalidos);
    }

    // Sin direcciones de suscripción: de cada fallo solo sale el código
    return json({ ok: true, enviados, total: subs.length, errores, limpiadas: endpointsInvalidos.length, ...conDiagnostico() });

  } catch (err) {
    console.error('enviar-push:', (err as Error).message);
    return json({ error: String((err as Error).message || 'Error interno').slice(0, 200) }, 500);
  }
});
