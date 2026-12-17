// Edge Function: resumen-informe
//
// Redacta el resumen ejecutivo del informe PDF del Libro de Obra a partir de
// un JSON de HECHOS calculados por la app (solo registros aprobados). El modelo
// NO calcula ni inventa: redacta únicamente lo provisto y declara lo que falta.
//
// POST { proyecto_id, hechos }
//  ->  { texto, modelo }
//
// Mismo patrón que extraer-contrato: clave en secrets, validación manual del
// JWT, rol admin/fiscalizador (global o en el proyecto). Modelo pequeño y barato.
// Requiere: SUPABASE_URL, una clave de servicio (SUPABASE_SERVICE_ROLE_KEY o SUPABASE_SECRET_KEYS), ANTHROPIC_API_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const MODELO = 'claude-haiku-4-5';
const MAX_HECHOS_BYTES = 60 * 1024;

const PROMPT_SISTEMA = `Eres el redactor técnico de una fiscalización de obra civil en Ecuador. Redactas el RESUMEN EJECUTIVO del informe periódico del Libro de Obra a partir de un JSON de hechos ya calculados por el sistema.

REGLAS ESTRICTAS
1. Usa ÚNICAMENTE los datos del JSON. No inventes, no supongas, no extrapoles y NO hagas cálculos propios (ni sumas, ni porcentajes, ni promedios, ni fechas): todo número que escribas debe aparecer tal cual en el JSON.
2. Si una sección no tiene datos en el JSON, escríbelo explícitamente ("Sin incidencias registradas en el período", "Sin datos de cronograma para calcular el avance programado").
3. Español técnico, tercera persona, sin adjetivos valorativos ni recomendaciones no sustentadas. Nada de saludos ni cierres.
4. Extensión: unas 200 palabras en total, más las viñetas que hagan falta.
5. Formato de salida (texto plano, sin markdown salvo el guion de las viñetas), con EXACTAMENTE estos siete encabezados en este orden y en mayúsculas:

CONTEXTO
(una o dos frases: proyecto, contratista, período, días con registro aprobado)

AVANCE
(avance físico del período y acumulado real vs programado según la línea base activa; SPI y su lectura; si falta el dato, decirlo)

ACTIVIDADES
(viñetas "- " con los rubros trabajados: código, descripción breve, cantidad y unidad)

INCIDENCIAS
(paralizaciones y novedades registradas; si no hay, decirlo)

OBSERVACIONES
(observaciones de fiscalización abiertas o en proceso; si no hay, decirlo)

ALERTAS
(rubros con ejecución por encima del contrato, órdenes de cambio pendientes; si no hay, decirlo)

PENDIENTES
(registros del período pendientes u observados; si no hay, decirlo)`;

const fmtErr = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

// ── Admin de empresa (réplica de public.sst_rol_en_proyecto) ──
// Devuelve true SOLO si se cumplen todas estas condiciones a la vez:
//   · perfiles.rol === 'admin_empresa' y perfiles.empresa_id no es nulo,
//   · el proyecto existe y proyectos.empresa_id === perfiles.empresa_id,
//   · esa empresa tiene es_gestora === true y activa === true.
// En ese caso el usuario actúa como 'admin' del proyecto aunque no tenga fila
// en proyecto_miembros. Cualquier error de consulta (p. ej. base sin migrar:
// columnas es_gestora/activa inexistentes) o fila ausente se trata como "no
// cumple": nunca lanza y nunca concede acceso por defecto.
async function esAdminDeEmpresaDelProyecto(
  sb: ReturnType<typeof createClient>,
  userId: string,
  proyectoId: unknown
): Promise<boolean> {
  try {
    if (!userId || typeof proyectoId !== 'string' || !proyectoId) return false;

    const { data: perfil, error: perfilErr } = await sb.from('perfiles')
      .select('rol, empresa_id').eq('id', userId).maybeSingle();
    if (perfilErr || !perfil) return false;
    if (perfil.rol !== 'admin_empresa' || !perfil.empresa_id) return false;

    const { data: proyecto, error: proyErr } = await sb.from('proyectos')
      .select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (proyErr || !proyecto || !proyecto.empresa_id) return false;
    if (proyecto.empresa_id !== perfil.empresa_id) return false;

    const { data: empresa, error: empErr } = await sb.from('empresas')
      .select('es_gestora, activa').eq('id', perfil.empresa_id).maybeSingle();
    if (empErr || !empresa) return false;
    return empresa.es_gestora === true && empresa.activa === true;
  } catch (_e) {
    return false;
  }
}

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
    if (req.method !== 'POST') return fmtErr({ error: 'Método no permitido' }, 405);

    const { proyecto_id, hechos } = await req.json();
    if (!proyecto_id) return fmtErr({ error: 'Falta proyecto_id' }, 400);
    if (!hechos || typeof hechos !== 'object') return fmtErr({ error: 'Faltan los hechos del informe' }, 400);
    const hechosJSON = JSON.stringify(hechos);
    if (hechosJSON.length > MAX_HECHOS_BYTES) return fmtErr({ error: 'Los hechos del informe superan el tamaño máximo' }, 413);

    const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!anthropicKey) return fmtErr({ error: 'ANTHROPIC_API_KEY no configurada' }, 500);

    const s = await servicio();
    if (!s) return fmtErr({ error: SIN_CLAVE_DE_SERVICIO }, 500);
    const sb = s.sb;

    // ── Autenticación y autorización (admin global o admin/fiscalizador del proyecto) ──
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return fmtErr({ error: 'No autorizado: falta sesión' }, 401);

    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) return fmtErr({ error: 'No autorizado: sesión inválida' }, 401);
    const userId = userData.user.id;

    const { data: perfil } = await sb.from('perfiles').select('rol').eq('id', userId).maybeSingle();
    let autorizado = perfil?.rol === 'admin';
    // Admin de la empresa gestora del proyecto: equivale a 'admin' del proyecto
    // y prevalece sobre la membresía (normalmente no tiene fila en proyecto_miembros).
    if (!autorizado) autorizado = await esAdminDeEmpresaDelProyecto(sb, userId, proyecto_id);
    if (!autorizado) {
      const { data: miembro } = await sb.from('proyecto_miembros')
        .select('rol').eq('usuario_id', userId).eq('proyecto_id', proyecto_id).maybeSingle();
      autorizado = ['admin', 'fiscalizador'].includes(miembro?.rol);
    }
    if (!autorizado) return fmtErr({ error: 'No autorizado: se requiere rol admin o fiscalizador en el proyecto' }, 403);

    // ── Llamada a Anthropic ──
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: 1500,
        temperature: 0.2,
        system: PROMPT_SISTEMA,
        messages: [{
          role: 'user',
          content: `Hechos del informe (JSON):\n${hechosJSON}\n\nRedacta el resumen ejecutivo siguiendo las reglas.`
        }]
      })
    });

    if (!resp.ok) {
      const detalle = await resp.text();
      console.error('Error Anthropic', resp.status, detalle);
      return fmtErr({ error: `Error del servicio de IA (${resp.status})` }, 502);
    }

    const data = await resp.json();
    if (data.stop_reason === 'refusal') return fmtErr({ error: 'El modelo declinó redactar este resumen.' }, 422);

    const texto = (data.content || [])
      .filter((b: { type: string }) => b.type === 'text')
      .map((b: { text: string }) => b.text)
      .join('\n')
      .trim();
    if (!texto) return fmtErr({ error: 'El modelo no devolvió contenido.' }, 502);
    if (data.stop_reason === 'max_tokens') console.warn('resumen-informe: salida truncada por max_tokens');

    return fmtErr({ texto, modelo: data.model || MODELO, truncado: data.stop_reason === 'max_tokens' });

  } catch (err) {
    console.error('resumen-informe:', err);
    return fmtErr({ error: (err as Error).message || 'Error interno' }, 500);
  }
});
