// Edge Function: procesar-observacion-voz
//
// Convierte el dictado informal de una observación de campo en un título y
// descripción formales de fiscalización, detectando reincidencias contra el
// historial reciente del proyecto (observaciones + libro de obra). El
// resultado precarga el formulario de observación existente en el frontend;
// NUNCA se guarda sin revisión del usuario.
//
// POST { proyecto_id, texto_dictado }  (con JWT del usuario)
//  ->  { titulo, descripcion, reincidencia }
//
// Requiere: SUPABASE_URL, una clave de servicio (SUPABASE_SERVICE_ROLE_KEY o SUPABASE_SECRET_KEYS), ANTHROPIC_API_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const PROMPT_VOZ = `Eres el asistente de campo de un fiscalizador de obras civiles en Ecuador. Recibes el dictado informal de una observación hecha en obra y el historial reciente del proyecto. Devuelve SOLO un JSON válido, sin markdown: {"titulo": string (máx 10 palabras, formal), "descripcion": string (redacción formal de fiscalización en tercera persona, 2-5 oraciones, fiel a los hechos dictados sin agregar hechos no mencionados; incluye ubicación si se dictó), "reincidencia": string|null (si el hecho dictado tiene antecedentes en el historial entregado, UNA oración citándolos con su número de observación o registro, ej.: 'Antecedente: hecho similar registrado en Observación N.º 3 y Registro de Libro de Obra N.º 22.'; si no hay antecedentes claros, null — no fuerces coincidencias)}. Registro formal ecuatoriano de obra civil.`;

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

// Si el primer intento de la llamada al modelo tardó más que esto no se reintenta.
const REINTENTO_TOPE_MS = 30000;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

    const { proyecto_id, texto_dictado } = await req.json();
    if (!proyecto_id) return json({ error: 'Falta proyecto_id' }, 400);
    if (!texto_dictado || !String(texto_dictado).trim()) return json({ error: 'Falta texto_dictado' }, 400);

    const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!anthropicKey) return json({ error: 'ANTHROPIC_API_KEY no configurada' }, 500);

    const s = await servicio();
    if (!s) return json({ error: SIN_CLAVE_DE_SERVICIO }, 500);
    const sb = s.sb;

    // ── Auth: mismo patrón que redactar-comunicado, ampliado a residente
    // (los residentes también crean observaciones en la app).
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: 'No autorizado: falta sesión' }, 401);
    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'No autorizado: sesión inválida' }, 401);
    const userId = userData.user.id;

    const { data: perfil } = await sb.from('perfiles').select('rol').eq('id', userId).maybeSingle();
    let autorizado = perfil?.rol === 'admin';
    // Admin de empresa: equivale a 'admin' del proyecto si su empresa es la
    // gestora (prevalece sobre la membresía, igual que sst_rol_en_proyecto).
    if (!autorizado && perfil?.rol === 'admin_empresa') {
      autorizado = await esAdminDeEmpresaDelProyecto(sb, userId, proyecto_id);
    }
    if (!autorizado) {
      const { data: miembro } = await sb.from('proyecto_miembros')
        .select('rol').eq('usuario_id', userId).eq('proyecto_id', proyecto_id).maybeSingle();
      autorizado = ['admin', 'fiscalizador', 'residente'].includes(miembro?.rol);
    }
    if (!autorizado) return json({ error: 'No autorizado para este proyecto' }, 403);

    // ── Contexto del proyecto ──
    const [{ data: proyecto }, { data: obs }, { data: libro }] = await Promise.all([
      sb.from('proyectos').select('nombre,contratista').eq('id', proyecto_id).single(),
      sb.from('observaciones')
        .select('numero,titulo,estado,created_at')
        .eq('proyecto_id', proyecto_id)
        .order('numero', { ascending: false }).limit(15),
      sb.from('libro_obra')
        .select('numero_registro,fecha,actividades_ejecutadas,novedades,resoluciones')
        .eq('proyecto_id', proyecto_id)
        .order('fecha', { ascending: false }).limit(15)
    ]);

    if (!proyecto) return json({ error: 'Proyecto no encontrado' }, 404);

    const L: string[] = [];
    L.push(`Proyecto: ${proyecto.nombre || 'sin nombre'} — Contratista: ${proyecto.contratista || 'no registrado'}`);
    L.push('');
    L.push('OBSERVACIONES RECIENTES:');
    if (obs?.length) {
      obs.forEach(o => L.push(
        `- Observación N.º ${o.numero} (${o.estado}, ${(o.created_at || '').slice(0, 10)}): ${o.titulo}`
      ));
    } else L.push('(ninguna)');
    L.push('');
    L.push('LIBRO DE OBRA RECIENTE:');
    if (libro?.length) {
      libro.forEach(r => {
        const partes = [
          r.actividades_ejecutadas ? `actividades: ${r.actividades_ejecutadas}` : null,
          r.novedades ? `novedades: ${r.novedades}` : null,
          r.resoluciones ? `resoluciones: ${r.resoluciones}` : null
        ].filter(Boolean).join(' | ');
        L.push(`- Registro N.º ${r.numero_registro ?? 's/n'} del ${r.fecha}: ${partes || '(sin detalle)'}`);
      });
    } else L.push('(ninguno)');

    const contenido =
      PROMPT_VOZ +
      '\n\n=====================\nHISTORIAL DEL PROYECTO\n=====================\n' + L.join('\n') +
      '\n\n=====================\nDICTADO DEL FISCALIZADOR\n=====================\n' + String(texto_dictado).trim();

    // Si la respuesta no se puede leer (JSON cortado por max_tokens, mal formado o vacío) se pide
    // UNA vez más, salvo que el primer intento ya haya tardado más de REINTENTO_TOPE_MS.
    const inicio = Date.now();
    // deno-lint-ignore no-explicit-any
    let resultado: any = null;
    for (let intento = 1; intento <= 2 && !resultado; intento++) {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          max_tokens: 1500,
          messages: [{ role: 'user', content: contenido }]
        })
      });

      if (!resp.ok) {
        const detalle = await resp.text();
        console.error('procesar-observacion-voz: error Anthropic', resp.status, detalle.slice(0, 300));
        return json({ error: `Error del servicio de IA (${resp.status})` }, 502);
      }

      const data = await resp.json();
      if (data.stop_reason === 'refusal') return json({ error: 'El modelo declinó procesar este dictado.' }, 422);

      const texto = (data.content || [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text).join('\n').trim();

      const leido = leerJSONDelModelo(texto);
      if (leido.ok) { resultado = leido.datos; break; }
      // Al registro va la FORMA de la respuesta, nunca su contenido (es el dictado y el historial)
      console.error(`procesar-observacion-voz: respuesta del modelo no legible (intento ${intento} de 2): ${leido.motivo}; ${formaDeLaRespuesta(data, texto)}`);
      if (intento === 1 && Date.now() - inicio > REINTENTO_TOPE_MS) {
        console.error('procesar-observacion-voz: no se reintenta, el primer intento tardó demasiado');
        break;
      }
    }
    if (!resultado) return json({ error: 'La respuesta del modelo no fue un JSON válido. Vuelve a intentarlo.' }, 502);

    return json({
      titulo: String(resultado.titulo || '').trim(),
      descripcion: String(resultado.descripcion || '').trim(),
      reincidencia: resultado.reincidencia ? String(resultado.reincidencia).trim() : null
    });

  } catch (err) {
    console.error('procesar-observacion-voz:', err);
    return json({ error: (err as Error).message || 'Error interno' }, 500);
  }
});

// Réplica en la Edge Function de la regla de public.sst_rol_en_proyecto(pid)
// para el rol «admin de empresa»: devuelve true SOLO si se cumple todo esto:
//   - perfiles.rol = 'admin_empresa' y perfiles.empresa_id no es nulo;
//   - el proyecto existe y proyectos.empresa_id = perfiles.empresa_id;
//   - esa empresa tiene es_gestora = true y activa = true.
// Cualquier error de consulta (p. ej. base sin migrar: columnas es_gestora /
// activa inexistentes) o fila ausente devuelve false: se deniega por esta vía
// sin lanzar excepción y la función sigue con la membresía de siempre.
// Nunca concede acceso a proyectos de otra empresa ni a otros roles.
async function esAdminDeEmpresaDelProyecto(
  sb: ReturnType<typeof createClient>,
  userId: string,
  proyectoId: string
): Promise<boolean> {
  try {
    if (!userId || !proyectoId) return false;

    const { data: perfil, error: errPerfil } = await sb.from('perfiles')
      .select('rol,empresa_id').eq('id', userId).maybeSingle();
    if (errPerfil || !perfil) return false;
    if (perfil.rol !== 'admin_empresa' || !perfil.empresa_id) return false;

    const { data: proyecto, error: errProyecto } = await sb.from('proyectos')
      .select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (errProyecto || !proyecto || !proyecto.empresa_id) return false;
    if (proyecto.empresa_id !== perfil.empresa_id) return false;

    const { data: empresa, error: errEmpresa } = await sb.from('empresas')
      .select('es_gestora,activa').eq('id', perfil.empresa_id).maybeSingle();
    if (errEmpresa || !empresa) return false;

    return empresa.es_gestora === true && empresa.activa === true;
  } catch (_e) {
    return false;
  }
}

// ── INICIO JSON del modelo (bloque idéntico en extraer-contrato y procesar-observacion-voz) ──
// El modelo debe responder con un único objeto JSON, pero a veces lo envuelve en un bloque de
// código (```json … ```), le pone texto alrededor o no llega a terminarlo (respuesta cortada por
// max_tokens). limpiarJSON se queda con lo que hay entre la primera «{» y la última «}», así que
// el envoltorio y el texto de alrededor no estorban; lo que no tiene arreglo es un JSON cortado o
// mal formado, y para eso quien llama vuelve a pedirlo una vez.
function limpiarJSON(t: string): string {
  let s = String(t ?? '').replace(/^\uFEFF/, '').trim();
  // Quitar ```json ... ``` o ``` ... ```
  s = s.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim();
  // Recortar a las llaves externas por si quedó texto envolvente
  const ini = s.indexOf('{');
  const fin = s.lastIndexOf('}');
  if (ini >= 0 && fin > ini) s = s.substring(ini, fin + 1);
  return s;
}

// Lee el objeto JSON de la respuesta del modelo. Devuelve los datos, o el motivo por el que no se
// pudo (sin ningún trozo del texto: puede llevar datos del contrato o del dictado).
// deno-lint-ignore no-explicit-any
function leerJSONDelModelo(texto: string): { ok: true; datos: any } | { ok: false; motivo: string } {
  const limpio = limpiarJSON(texto);
  if (!limpio) return { ok: false, motivo: 'respuesta vacía' };
  try {
    const datos = JSON.parse(limpio);
    if (!datos || typeof datos !== 'object' || Array.isArray(datos)) return { ok: false, motivo: 'el JSON no es un objeto' };
    return { ok: true, datos };
  } catch (_e) {
    return { ok: false, motivo: 'JSON no válido' };
  }
}

// Qué devolvió el modelo, para el registro, SIN su contenido: por qué paró, cuánto escribió y qué
// forma tiene. «max_tokens» en stop_reason quiere decir que la respuesta salió cortada.
// deno-lint-ignore no-explicit-any
function formaDeLaRespuesta(data: any, texto: string): string {
  const t = String(texto ?? '').trim();
  return [
    'stop_reason=' + String(data?.stop_reason ?? 'desconocido'),
    'tokens de salida=' + String(data?.usage?.output_tokens ?? 'desconocido'),
    'caracteres=' + t.length,
    'empieza con bloque de código=' + (t.startsWith('```') ? 'sí' : 'no'),
    'termina en llave o cierre de bloque=' + (/[}]\s*(```)?$/.test(t) ? 'sí' : 'no')
  ].join(', ');
}
// ── FIN JSON del modelo ──
