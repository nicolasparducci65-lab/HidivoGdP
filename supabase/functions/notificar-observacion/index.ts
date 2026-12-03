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
// Límites: `tipo` de una lista cerrada, título de 150 caracteres, mensaje de 1.000 y número de
// 20. Todo lo que llega se escapa antes de meterlo en el HTML del correo. La respuesta no lleva
// direcciones de correo.
//
// Requiere: SUPABASE_URL, RESEND_API_KEY y la clave de servicio que inyecta Supabase
// (SUPABASE_SECRET_KEYS o, mientras exista, SUPABASE_SERVICE_ROLE_KEY), más la función SQL
// public.llamada_de_servicio (migración 20261203). Ya no usa el secreto manual SERVICE_ROLE_KEY
// ni lleva escrita la dirección del proyecto.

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
// prueba primero la clave secreta nueva (SUPABASE_SECRET_KEYS: un JSON {nombre: clave}; se usa
// «default») y después la antigua (SUPABASE_SERVICE_ROLE_KEY), y se queda con la primera que la
// base reconoce como de servicio: la que puede ejecutar public.llamada_de_servicio() (migración
// 20261203). No se compara ninguna cadena ni se mira el formato de la clave.
const OPCIONES_CLIENTE = { auth: { persistSession: false, autoRefreshToken: false } };

function clavesDeServicio(): { clave: string; origen: string }[] {
  const lista: { clave: string; origen: string }[] = [];
  try {
    const nuevas = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || 'null');
    const porDefecto = nuevas && typeof nuevas === 'object' ? nuevas['default'] : null;
    if (typeof porDefecto === 'string' && porDefecto.trim()) lista.push({ clave: porDefecto.trim(), origen: 'nueva' });
  } catch (_e) { /* variable ausente o con otro formato: queda la antigua */ }
  const antigua = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  if (antigua) lista.push({ clave: antigua, origen: 'antigua' });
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
//   · La app manda el token de la SESIÓN en Authorization (y la clave pública en apikey).
//   · Otra función manda la clave de servicio en apikey (y también como Bearer).
type Llamador = { tipo: 'servicio' } | { tipo: 'usuario'; userId: string } | { tipo: 'nadie'; motivo: string };

// deno-lint-ignore no-explicit-any
async function quienLlama(req: Request, sb: any): Promise<Llamador> {
  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer(\s+|$)/i, '').trim();
  const apikey = (req.headers.get('apikey') || '').trim();
  if (!bearer && !apikey) return { tipo: 'nadie', motivo: 'sin_credenciales' };
  // Sesión de usuario: un token con forma de JWT que no sea la misma clave que viene en apikey
  if (bearer && bearer !== apikey && bearer.split('.').length === 3) {
    try {
      const { data, error } = await sb.auth.getUser(bearer);
      if (!error && data?.user?.id) return { tipo: 'usuario', userId: data.user.id };
    } catch (_e) { /* no es una sesión: se mira si es una clave de servicio */ }
  }
  // Clave de servicio: la de apikey y, si no lo es, la del Bearer
  if (apikey && await esClaveDeServicio(apikey)) return { tipo: 'servicio' };
  if (bearer && bearer !== apikey && await esClaveDeServicio(bearer)) return { tipo: 'servicio' };
  return { tipo: 'nadie', motivo: 'credenciales_no_validas' };
}

// Roles de proyecto que tienen en la app las pantallas desde las que se avisa.
const ROLES_QUE_AVISAN = ['fiscalizador', 'residente'];

// ¿Puede esta persona disparar avisos de este proyecto? Admin global, admin de la empresa gestora
// del proyecto (la misma regla que el resto de funciones) o miembro con uno de esos roles.
// deno-lint-ignore no-explicit-any
async function puedeAvisar(sb: any, userId: string, proyectoId: string): Promise<boolean> {
  const { data: perfil, error: errPerfil } = await sb.from('perfiles').select('rol, empresa_id').eq('id', userId).maybeSingle();
  if (errPerfil) throw new Error('No se pudo leer el perfil de quien avisa');
  if (perfil?.rol === 'admin') return true;
  if (perfil?.rol === 'admin_empresa' && perfil.empresa_id) {
    const { data: proyecto } = await sb.from('proyectos').select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (proyecto?.empresa_id && proyecto.empresa_id === perfil.empresa_id) {
      const { data: empresa } = await sb.from('empresas').select('es_gestora, activa').eq('id', perfil.empresa_id).maybeSingle();
      if (empresa?.es_gestora === true && empresa?.activa === true) return true;
    }
  }
  const { data: membresias, error: errMiembro } = await sb.from('proyecto_miembros').select('rol').eq('usuario_id', userId).eq('proyecto_id', proyectoId);
  if (errMiembro) throw new Error('No se pudo leer la membresía de quien avisa');
  return (membresias || []).some((m: { rol: string }) => ROLES_QUE_AVISAN.includes(m.rol));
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
    if (quien.tipo === 'nadie') return json({ error: 'No autorizado', motivo: quien.motivo }, 401);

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

    if (quien.tipo === 'usuario' && !(await puedeAvisar(sb, quien.userId, proyectoId))) {
      return json({ error: 'No autorizado: no puedes enviar avisos de este proyecto', motivo: 'sin_permiso_en_el_proyecto' }, 403);
    }

    const mensaje = texto(pedido.mensaje, 1000, true);
    const numero = texto(pedido.numero, 20);
    // Quien avisa no se avisa a sí mismo. Con sesión es el usuario de la sesión, diga lo que diga
    // el cuerpo; solo otra función (clave de servicio) puede indicar un autor.
    const autorId = quien.tipo === 'usuario' ? quien.userId : (typeof pedido.autorId === 'string' ? pedido.autorId : null);

    // 1. Nombre del proyecto
    const { data: proyecto, error: errProy } = await sb.from('proyectos').select('id, nombre').eq('id', proyectoId).maybeSingle();
    if (errProy) throw new Error('No se pudo leer el proyecto');
    if (!proyecto) return json({ ok: true, mensaje: 'Proyecto no encontrado', enviados: 0 });

    // 2. Miembros con rol 'residente' en ese proyecto, menos quien avisa
    const { data: miembros, error: errMiembros } = await sb.from('proyecto_miembros')
      .select('usuario_id').eq('proyecto_id', proyectoId).eq('rol', 'residente');
    if (errMiembros) throw new Error('No se pudo leer los residentes del proyecto');
    if (!miembros || !miembros.length) return json({ ok: true, mensaje: 'Sin residentes asignados', enviados: 0 });

    const ids: string[] = miembros.map((m: { usuario_id: string }) => m.usuario_id);
    const idsResidentes = [...new Set(ids)].filter(id => id && id !== autorId);
    if (!idsResidentes.length) return json({ ok: true, mensaje: 'Sin destinatarios (autor es el unico residente)', enviados: 0 });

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

    return json({ ok: true, enviados, total: (perfiles || []).length, errores });

  } catch (err) {
    console.error('notificar-observacion:', (err as Error).message);
    return json({ error: String((err as Error).message || 'Error interno').slice(0, 200) }, 500);
  }
});
