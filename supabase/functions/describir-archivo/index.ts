// Edge Function: describir-archivo
//
// Genera una descripción de UNA línea (máx 20 palabras) para un archivo del
// proyecto usando Claude Haiku, y la guarda en archivos.descripcion_ia.
// Pensada para llamadas fire-and-forget tras subir un archivo, y para el
// barrido "Generar descripciones faltantes".
//
// POST { archivo_id }
//  ->  { descripcion: string }  |  { skip: true }  |  { error: string }
//
// Requiere: SUPABASE_URL, una clave de servicio (SUPABASE_SERVICE_ROLE_KEY o SUPABASE_SECRET_KEYS), ANTHROPIC_API_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const BUCKET = 'hidivo-archivos';
const MAX_PDF = 30 * 1024 * 1024;   // 30 MB
const MAX_IMG = 5 * 1024 * 1024;    // 5 MB

const MEDIA_IMG: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  gif: 'image/gif', webp: 'image/webp'
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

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

    const { archivo_id } = await req.json();
    if (!archivo_id) return json({ error: 'Falta archivo_id' }, 400);

    const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!anthropicKey) return json({ error: 'ANTHROPIC_API_KEY no configurada' }, 500);

    const s = await servicio();
    if (!s) return json({ error: SIN_CLAVE_DE_SERVICIO }, 500);
    const sb = s.sb;

    // ── Autenticación: cualquier usuario con sesión válida que sea admin
    // global o miembro del proyecto del archivo (cualquier rol sube archivos).
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: 'No autorizado: falta sesión' }, 401);
    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'No autorizado: sesión inválida' }, 401);
    const userId = userData.user.id;

    // ── Leer el archivo ──
    const { data: archivo, error: errArch } = await sb.from('archivos')
      .select('id, url, nombre, tipo, modulo, proyecto_id, descripcion_ia')
      .eq('id', archivo_id).single();
    if (errArch || !archivo) return json({ error: 'Archivo no encontrado' }, 404);

    // Autorización sobre el proyecto del archivo
    const { data: perfil } = await sb.from('perfiles').select('rol').eq('id', userId).maybeSingle();
    let autorizado = perfil?.rol === 'admin';
    if (!autorizado && archivo.proyecto_id) {
      const { data: miembro } = await sb.from('proyecto_miembros')
        .select('rol').eq('usuario_id', userId).eq('proyecto_id', archivo.proyecto_id).maybeSingle();
      autorizado = !!miembro;
      // Admin de empresa: administra los proyectos de su empresa gestora aunque
      // no tenga fila en proyecto_miembros (equivale a rol 'admin' del proyecto).
      if (!autorizado) {
        autorizado = await esAdminDeEmpresaDelProyecto(sb, userId, archivo.proyecto_id);
      }
    }
    if (!autorizado) return json({ error: 'No autorizado para este proyecto' }, 403);

    // Ya tiene descripción: no gastar tokens
    if (archivo.descripcion_ia && String(archivo.descripcion_ia).trim()) {
      return json({ skip: true });
    }

    // ── Tipo compatible ──
    const ext = (archivo.nombre || '').split('.').pop()?.toLowerCase() || '';
    const esPDF = ext === 'pdf' || archivo.tipo === 'application/pdf';
    const mediaImg = MEDIA_IMG[ext];
    if (!esPDF && !mediaImg) return json({ skip: true });

    // ── Descargar del bucket: archivos.url guarda la URL pública completa
    // (getPublicUrl al subir), así que se extrae el path relativo al bucket
    // y se descarga con storage.download — nunca con fetch a la URL.
    const marcador = `/object/public/${BUCKET}/`;
    const idx = (archivo.url || '').indexOf(marcador);
    if (idx < 0) {
      return json({ error: `La URL del archivo no corresponde al bucket ${BUCKET}: ${archivo.url}` }, 500);
    }
    const path = decodeURIComponent(archivo.url.substring(idx + marcador.length));
    const { data: blob, error: dlErr } = await sb.storage.from(BUCKET).download(path);
    if (dlErr || !blob) {
      return json({ error: `No se pudo descargar del bucket (path: ${path}): ${dlErr?.message || 'sin datos'}` }, 500);
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());

    // Límites de tamaño por tipo
    if (esPDF && bytes.byteLength > MAX_PDF) return json({ skip: true });
    if (mediaImg && bytes.byteLength > MAX_IMG) return json({ skip: true });

    // ── Contexto del proyecto para el prompt ──
    let nombreProyecto = '';
    if (archivo.proyecto_id) {
      const { data: proy } = await sb.from('proyectos').select('nombre').eq('id', archivo.proyecto_id).maybeSingle();
      nombreProyecto = proy?.nombre || '';
    }

    const prompt = `Describe este documento o imagen en UNA sola línea de máximo 20 palabras, en español, identificando qué es y su contenido esencial (tipo de documento, partes, fechas, o qué se ve en la foto y dónde, si es identificable). Contexto: pertenece al módulo ${archivo.modulo || 'general'} de un proyecto de obra civil llamado ${nombreProyecto || '(sin nombre)'}. Responde SOLO con la descripción, sin comillas ni preámbulos.`;

    const bloqueArchivo = esPDF
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: bytesToBase64(bytes) } }
      : { type: 'image', source: { type: 'base64', media_type: mediaImg, data: bytesToBase64(bytes) } };

    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 200,
        messages: [{ role: 'user', content: [bloqueArchivo, { type: 'text', text: prompt }] }]
      })
    });

    if (!resp.ok) {
      const detalle = await resp.text();
      console.error('describir-archivo: error Anthropic', resp.status, detalle);
      return json({ error: `Error del servicio de IA (${resp.status})` }, 502);
    }

    const data = await resp.json();
    const descripcion = (data.content || [])
      .filter((b: { type: string }) => b.type === 'text')
      .map((b: { text: string }) => b.text)
      .join(' ')
      .trim();

    if (!descripcion) return json({ error: 'El modelo no devolvió descripción' }, 502);

    // Guardar SOLO si sigue vacía (evita pisar una descripción puesta entre tanto)
    const { error: updErr } = await sb.from('archivos')
      .update({ descripcion_ia: descripcion })
      .eq('id', archivo_id)
      .or('descripcion_ia.is.null,descripcion_ia.eq.""');
    if (updErr) {
      console.error('describir-archivo: error al guardar', updErr.message);
      return json({ error: 'No se pudo guardar la descripción' }, 500);
    }

    return json({ descripcion });

  } catch (err) {
    console.error('describir-archivo:', err);
    return json({ error: (err as Error).message || 'Error interno' }, 500);
  }
});

// ¿El usuario es «admin de empresa» de la empresa gestora del proyecto?
// Réplica de public.sst_rol_en_proyecto(pid) en la base: devuelve true solo si
//   · perfiles.rol = 'admin_empresa' y perfiles.empresa_id no es nulo,
//   · proyectos.empresa_id coincide con esa empresa, y
//   · la fila de empresas tiene es_gestora = true y activa = true.
// Cualquier otra situación (proyecto inexistente o sin empresa, empresa de
// otro, empresa no gestora o inactiva, error de consulta — p. ej. base sin las
// migraciones multiempresa, donde es_gestora/activa no existen —) devuelve
// false: se deniega por esta vía, sin lanzar excepción.
async function esAdminDeEmpresaDelProyecto(
  // deno-lint-ignore no-explicit-any
  sb: any,
  userId: string,
  proyectoId: string | null | undefined
): Promise<boolean> {
  try {
    if (!userId || !proyectoId) return false;

    const { data: perfil, error: errPerfil } = await sb.from('perfiles')
      .select('rol, empresa_id').eq('id', userId).maybeSingle();
    if (errPerfil || !perfil) return false;
    if (perfil.rol !== 'admin_empresa' || !perfil.empresa_id) return false;

    const { data: proy, error: errProy } = await sb.from('proyectos')
      .select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (errProy || !proy || !proy.empresa_id) return false;
    if (proy.empresa_id !== perfil.empresa_id) return false;

    const { data: empresa, error: errEmp } = await sb.from('empresas')
      .select('id, es_gestora, activa').eq('id', perfil.empresa_id).maybeSingle();
    if (errEmp || !empresa) return false;
    return empresa.es_gestora === true && empresa.activa === true;
  } catch (_e) {
    return false;
  }
}

// Conversión a base64 en chunks (evita desbordar el stack con archivos grandes)
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
