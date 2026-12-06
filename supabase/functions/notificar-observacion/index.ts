// Edge Function: notificar-observacion
//
// Envía un correo a los residentes de un proyecto avisando de una novedad en una observación,
// una solicitud, una planilla de pago o un registro del libro de obra (según `tipo`).
//
// Quién puede llamarla (se comprueba AQUÍ DENTRO; desplegar con --no-verify-jwt):
//   · La app, con la sesión de un usuario que sea admin global, admin de la empresa gestora del
//     proyecto, o fiscalizador o residente del proyecto.
//   · Otra función, con la clave de servicio.
//   · Cualquier otra llamada: 401 o 403, sin leer ni enviar nada.
//
// Destinatarios: los residentes de ESE proyecto menos quien avisa. Con sesión, quien avisa es el
// usuario de la sesión: el `autorId` que mande la app ya no se lee.
// La sesión se valida preguntando a Auth con la clave PÚBLICA (la que manda la app en apikey o la
// del entorno) y el token del usuario, igual que hace la propia app; no depende de la clave de
// servicio. El 401 dice el motivo y nunca un valor: sin_credenciales, app_desactualizada (en
// Authorization viene la clave pública y no hay sesión: una página anterior a la v67),
// sesion_no_valida (con lo que respondió Auth) o clave_no_valida. TEMPORAL, para el canario: las
// respuestas a un admin global llevan `diagnostico_sesion` (ver diagnosticoSesion).
//
// Límites: `tipo` de una lista cerrada, título de 150 caracteres, mensaje de 1.000 y número de
// 20. Todo lo que llega se escapa antes de meterlo en el HTML del correo. La respuesta no lleva
// direcciones de correo.
//
// Requiere: SUPABASE_URL, RESEND_API_KEY y la clave de servicio que inyecta Supabase
// (SUPABASE_SERVICE_ROLE_KEY mientras la base la reconozca; después, la de SUPABASE_SECRET_KEYS),
// más la función SQL public.llamada_de_servicio (migración 20261203). Ya no usa el secreto manual
// SERVICE_ROLE_KEY ni lleva escrita la dirección del proyecto.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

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

// Lo que llega de fuera (y los nombres que salen de la base) se escapa antes de entrar en el HTML.
function html(t: unknown): string {
  return String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const TEXTOS: Record<string, { emoji: string; encabezado: string; introduccion: string; botonTexto: string; asuntoPrefijo: string }> = {
  observacion: {
    emoji: '🔍',
    encabezado: 'Novedad en Observaciones',
    introduccion: 'hay una actualización en una observación del proyecto:',
    botonTexto: 'Revisar Observaciones',
    asuntoPrefijo: 'Observación'
  },
  solicitud: {
    emoji: '📋',
    encabezado: 'Novedad en Solicitudes',
    introduccion: 'hay una actualización en una solicitud del proyecto:',
    botonTexto: 'Revisar Solicitudes',
    asuntoPrefijo: 'Solicitud'
  },
  planilla: {
    emoji: '📊',
    encabezado: 'Novedad en Planillas de Pago',
    introduccion: 'hay una actualización en una planilla de pago del proyecto:',
    botonTexto: 'Revisar Planillas',
    asuntoPrefijo: 'Planilla'
  },
  libro: {
    emoji: '📖',
    encabezado: 'Novedad en el Libro de Obra',
    introduccion: 'hay una actualización en un registro del libro de obra del proyecto:',
    botonTexto: 'Revisar Libro de Obra',
    asuntoPrefijo: 'Libro de Obra — Registro'
  }
};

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

    const proyectoId = typeof pedido.proyectoId === 'string' ? pedido.proyectoId.trim() : '';
    const titulo = texto(pedido.titulo, 150);
    if (!UUID.test(proyectoId) || !titulo) return json({ error: 'proyectoId y titulo son obligatorios' }, 400);

    const tipo = typeof pedido.tipo === 'string' ? pedido.tipo : '';
    if (!Object.prototype.hasOwnProperty.call(TEXTOS, tipo)) return json({ error: 'tipo no válido' }, 400);
    const textos = TEXTOS[tipo];

    if (quien.tipo === 'usuario') {
      const rol = await rolParaAvisar(sb, quien.userId, proyectoId);
      if (!rol) {
        return json({ error: 'No autorizado: no puedes enviar avisos de este proyecto', motivo: 'sin_permiso_en_el_proyecto' }, 403);
      }
      if (rol === 'admin') diagnostico = await diagnosticoSesion(req, quien.validadaCon);
    }

    const mensaje = texto(pedido.mensaje, 1000, true);
    const numero = texto(pedido.numero, 20);
    // Quien avisa no se avisa a sí mismo. Con sesión es el usuario de la sesión, diga lo que diga
    // el cuerpo; solo otra función (clave de servicio) puede indicar un autor.
    const autorId = quien.tipo === 'usuario' ? quien.userId : (typeof pedido.autorId === 'string' ? pedido.autorId : null);

    // 1. Nombre del proyecto
    const { data: proyecto, error: errProy } = await sb.from('proyectos').select('id, nombre').eq('id', proyectoId).maybeSingle();
    if (errProy) throw new Error('No se pudo leer el proyecto');
    if (!proyecto) return json({ ok: true, mensaje: 'Proyecto no encontrado', enviados: 0, ...conDiagnostico() });

    // 2. Miembros con rol 'residente' en ese proyecto, menos quien avisa
    const { data: miembros, error: errMiembros } = await sb.from('proyecto_miembros')
      .select('usuario_id').eq('proyecto_id', proyectoId).eq('rol', 'residente');
    if (errMiembros) throw new Error('No se pudo leer los residentes del proyecto');
    if (!miembros || !miembros.length) return json({ ok: true, mensaje: 'Sin residentes asignados', enviados: 0, ...conDiagnostico() });

    const ids: string[] = miembros.map((m: { usuario_id: string }) => m.usuario_id);
    const idsResidentes = [...new Set(ids)].filter(id => id && id !== autorId);
    if (!idsResidentes.length) return json({ ok: true, mensaje: 'Sin destinatarios (autor es el unico residente)', enviados: 0, ...conDiagnostico() });

    // 3. Correos y nombres de esos residentes
    const { data: perfiles, error: errPerfiles } = await sb.from('perfiles').select('id, email, nombre').in('id', idsResidentes);
    if (errPerfiles) throw new Error('No se pudo leer los perfiles de los residentes');

    const RESEND_KEY = Deno.env.get('RESEND_API_KEY');
    if (!RESEND_KEY) return json({ error: 'RESEND_API_KEY no configurada' }, 500);

    const tituloMostrar = numero ? `N°${numero} — ${titulo}` : titulo;
    const asunto = texto(`${textos.emoji} ${textos.asuntoPrefijo} ${tituloMostrar}`, 200);

    let enviados = 0;
    const errores: string[] = [];

    for (const perfil of (perfiles || [])) {
      if (!perfil.email) continue;

      const cuerpoHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background-color: #ffffff;">
        <div style="text-align: center; margin-bottom: 24px;">
          <span style="font-size: 28px; font-weight: 800; color: #0073ea; letter-spacing: -0.5px;">HiDiVO</span>
          <div style="font-size: 11px; color: #8c8fa3; letter-spacing: 1px; margin-top: 2px;">CONSTRUYENDO FUTURO DISEÑANDO EXCELENCIA</div>
        </div>
        <hr style="border: none; border-top: 1px solid #e6e9ef; margin: 0 0 24px 0;">
        <h2 style="color: #323338; font-size: 20px; margin: 0 0 12px 0;">${textos.emoji} ${textos.encabezado}</h2>
        <p style="color: #676879; font-size: 14px; line-height: 1.6; margin: 0 0 16px 0;">
          Hola ${html(perfil.nombre || '')}, ${textos.introduccion}
        </p>
        <p style="color: #0073ea; font-size: 15px; font-weight: 700; margin: 0 0 8px 0;">
          ${html(proyecto.nombre)}
        </p>
        <div style="background-color:#f5f6f8; border-radius:8px; padding:14px 16px; margin: 0 0 20px 0;">
          <p style="color: #323338; font-size: 14px; font-weight: 700; margin: 0 0 6px 0;">${html(tituloMostrar)}</p>
          ${mensaje ? `<p style="color: #676879; font-size: 13px; margin: 0; white-space:pre-line;">${html(mensaje)}</p>` : ''}
        </div>
        <div style="text-align: center; margin: 28px 0;">
          <a href="https://nicolasparducci65-lab.github.io/HidivoGdP/"
             style="background-color: #0073ea; color: #ffffff; text-decoration: none;
                    padding: 14px 32px; border-radius: 8px; font-size: 15px; font-weight: 700;
                    display: inline-block;">
            ${textos.botonTexto}
          </a>
        </div>
        <hr style="border: none; border-top: 1px solid #e6e9ef; margin: 28px 0 16px 0;">
        <p style="color: #c5c7d4; font-size: 11px; text-align: center; margin: 0;">
          HIDIVO — Gestión de proyectos de obras civiles
        </p>
      </div>`;

      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${RESEND_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: 'HIDIVO <notificaciones@hidivo.com>',
          to: perfil.email,
          subject: asunto,
          html: cuerpoHtml
        })
      });

      // Sin direcciones de correo: de cada fallo solo sale el código que dio Resend
      if (resp.ok) enviados++;
      else errores.push(`Resend ${resp.status}`);
    }

    return json({ ok: true, enviados, total: (perfiles || []).length, errores, ...conDiagnostico() });

  } catch (err) {
    console.error('notificar-observacion:', (err as Error).message);
    return json({ error: String((err as Error).message || 'Error interno').slice(0, 200) }, 500);
  }
});
