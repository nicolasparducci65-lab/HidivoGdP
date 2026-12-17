// Edge Function: extraer-contrato
//
// Extrae datos estructurados de un contrato de obra civil en PDF usando Claude.
// Descarga el PDF desde Storage (con service role), lo envía como documento
// base64 a la API de Anthropic y devuelve un objeto JSON con los datos.
//
// POST { proyecto_id, archivo_id }
//  ->  { datos: <objeto estructurado> }
//
// Requiere: SUPABASE_URL, una clave de servicio (SUPABASE_SERVICE_ROLE_KEY o SUPABASE_SECRET_KEYS), ANTHROPIC_API_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const BUCKET = 'hidivo-archivos';

// ── PROMPT DEL EXTRACTOR ──
// Define el esquema JSON EXACTO que se devuelve. El formulario del frontend
// está mapeado contra estas mismas claves. Si se cambia el esquema aquí, hay
// que ajustar el formulario en index.html (abrirModalExtraccion / guardarDatosContrato).
const PROMPT_EXTRACTOR = `Eres un asistente experto en contratos de obra civil pública del Ecuador. Analiza el PDF adjunto (un contrato de construcción/fiscalización) y extrae sus datos en un ÚNICO objeto JSON.

REGLAS ESTRICTAS:
1. Extrae SOLO lo que conste explícitamente en el documento. Si un dato no aparece, usa null. NUNCA inventes montos, fechas, nombres ni cláusulas.
2. Montos como número puro sin símbolos ni separadores de miles (ej. 111555.00, no "$111.555,00").
3. Fechas en formato ISO YYYY-MM-DD. Si solo hay texto ("a los 15 días del mes de marzo de 2024"), conviértelo. Si es ambiguo, usa null.
4. Responde ÚNICAMENTE con el objeto JSON, sin texto adicional, sin explicaciones y sin fences de markdown.

ESQUEMA JSON EXACTO A DEVOLVER:
{
  "descripcion_archivo": string|null,   // UNA sola línea, máx 20 palabras, que identifique el documento: tipo de contrato, partes, monto y fecha de suscripción. Ej.: "Contrato de obra civil SONGA-RINOMAQ, USD 779,535.25, suscrito 17-jun-2026, plazo 8 semanas"
  "proyecto": {
    "nombre": string|null,              // objeto del contrato / nombre de la obra
    "contratante": string|null,         // entidad/municipio que contrata
    "contratista": string|null,         // empresa/persona que ejecuta
    "fiscalizador": string|null,        // fiscalizador o empresa de fiscalización, si consta
    "monto_contrato": number|null,      // valor total del contrato sin IVA si se distingue
    "fecha_inicio": string|null,        // YYYY-MM-DD
    "fecha_fin_planificada": string|null, // YYYY-MM-DD (fecha de término prevista)
    "ubicacion": string|null,           // ciudad/cantón/provincia de la obra
    "descripcion": string|null          // breve descripción del alcance, 1-2 frases
  },
  "anticipo": {
    "porcentaje": number|null,          // % del anticipo (ej. 30 para 30%)
    "monto": number|null,               // valor del anticipo
    "modo_amortizacion": string|null,   // "proporcional" o "manual" si se deduce; si no, null
    "iva_pct": number|null,             // % de IVA si consta (ej. 15)
    "notas": string|null                // condiciones o detalles del anticipo
  },
  "garantias": [                        // una entrada por cada garantía/póliza mencionada
    {
      "tipo": string,                   // uno de: "buen_uso_anticipo","fiel_cumplimiento","buena_calidad_materiales","todo_riesgo","otra"
      "aseguradora": string|null,
      "numero": string|null,            // número de póliza
      "monto": number|null,
      "vigencia_desde": string|null,    // YYYY-MM-DD
      "vigencia_hasta": string|null,    // YYYY-MM-DD
      "notas": string|null
    }
  ],
  "datos_adicionales": {                // referencia, no se guarda en columnas propias
    "plazo": string|null,               // plazo de ejecución (ej. "180 días")
    "multas": string|null,              // régimen de multas por mora
    "clausulas": string|null            // otras cláusulas relevantes, resumidas
  },
  "reajuste_terminos": [                // fórmula polinómica de reajuste, SOLO si el contrato la trae explícita
    {
      "simbolo": string,                // ej. "B1"
      "descripcion": string|null,       // ej. "Cuadrilla tipo"
      "coeficiente": number,            // ej. 0.20
      "indice_base": number             // índice base del componente
    }
  ],
  "datos_no_mapeados": object           // cualquier otro dato relevante del contrato como pares clave/valor
}`;

const fmtErr = (body: unknown, status = 200) =>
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

// Margen para la respuesta del modelo: un contrato largo, con muchos datos sin columna propia, puede
// pasar de 4.000 tokens de salida (el tope anterior) y quedar cortado. Solo se paga lo que se escribe.
const MAX_TOKENS = 8000;
// Si el primer intento tardó más que esto no se reintenta (ver la llamada al modelo).
const REINTENTO_TOPE_MS = 60000;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    if (req.method !== 'POST') return fmtErr({ error: 'Método no permitido' }, 405);

    const { proyecto_id, archivo_id } = await req.json();
    if (!proyecto_id) return fmtErr({ error: 'Falta proyecto_id' }, 400);
    if (!archivo_id) return fmtErr({ error: 'Falta archivo_id' }, 400);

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
    // Admin de la empresa gestora del proyecto: equivale a admin del proyecto
    if (!autorizado) autorizado = await esAdminDeEmpresaDelProyecto(sb, userId, proyecto_id);
    if (!autorizado) {
      const { data: miembro } = await sb.from('proyecto_miembros')
        .select('rol').eq('usuario_id', userId).eq('proyecto_id', proyecto_id).maybeSingle();
      autorizado = ['admin', 'fiscalizador'].includes(miembro?.rol);
    }
    if (!autorizado) return fmtErr({ error: 'No autorizado: se requiere rol admin o fiscalizador en el proyecto' }, 403);

    // ── Buscar el archivo y descargar el PDF ──
    const { data: archivo, error: errArch } = await sb.from('archivos')
      .select('id, url, nombre, tipo, proyecto_id').eq('id', archivo_id).single();

    if (errArch || !archivo) return fmtErr({ error: 'Archivo no encontrado' }, 404);
    if (archivo.proyecto_id !== proyecto_id) return fmtErr({ error: 'El archivo no pertenece a este proyecto' }, 400);

    // El path de Storage se deriva de la URL pública: .../object/public/<bucket>/<path>
    const marcador = `/object/public/${BUCKET}/`;
    const idx = (archivo.url || '').indexOf(marcador);
    let pdfBytes: Uint8Array | null = null;

    if (idx >= 0) {
      const path = decodeURIComponent(archivo.url.substring(idx + marcador.length));
      const { data: blob, error: dlErr } = await sb.storage.from(BUCKET).download(path);
      if (!dlErr && blob) pdfBytes = new Uint8Array(await blob.arrayBuffer());
    }
    // Respaldo: descargar directamente desde la URL pública
    if (!pdfBytes && archivo.url) {
      const r = await fetch(archivo.url);
      if (r.ok) pdfBytes = new Uint8Array(await r.arrayBuffer());
    }
    if (!pdfBytes) return fmtErr({ error: 'No se pudo descargar el PDF desde Storage' }, 502);

    // Guardas de tamaño (la API acepta PDFs de hasta ~32 MB en base64)
    if (pdfBytes.byteLength > 30 * 1024 * 1024) {
      return fmtErr({ error: 'El PDF es demasiado grande (máx. 30 MB)' }, 413);
    }

    const base64 = bytesToBase64(pdfBytes);

    // ── Llamada a Anthropic con el PDF como documento, y lectura de su JSON ──
    // Si la respuesta no se puede leer (JSON cortado por max_tokens, mal formado o vacío) se pide
    // UNA vez más, salvo que el primer intento ya haya tardado más de REINTENTO_TOPE_MS: dos
    // intentos largos no caben en el tiempo de una Edge Function.
    const inicio = Date.now();
    // deno-lint-ignore no-explicit-any
    let datos: any = null;
    let cortada = false;
    for (let intento = 1; intento <= 2 && !datos; intento++) {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          max_tokens: MAX_TOKENS,
          messages: [{
            role: 'user',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
              { type: 'text', text: PROMPT_EXTRACTOR }
            ]
          }]
        })
      });

      if (!resp.ok) {
        const detalle = await resp.text();
        console.error('Error Anthropic', resp.status, detalle.slice(0, 300));
        return fmtErr({ error: `Error del servicio de IA (${resp.status})` }, 502);
      }

      const data = await resp.json();
      if (data.stop_reason === 'refusal') {
        return fmtErr({ error: 'El modelo declinó procesar este documento.' }, 422);
      }

      const texto = (data.content || [])
        .filter((b: { type: string }) => b.type === 'text')
        .map((b: { text: string }) => b.text)
        .join('\n')
        .trim();

      const leido = leerJSONDelModelo(texto);
      if (leido.ok) { datos = leido.datos; break; }
      cortada = data.stop_reason === 'max_tokens';
      // Al registro va la FORMA de la respuesta, nunca su contenido (son datos del contrato)
      console.error(`extraer-contrato: respuesta del modelo no legible (intento ${intento} de 2): ${leido.motivo}; ${formaDeLaRespuesta(data, texto)}`);
      if (intento === 1 && Date.now() - inicio > REINTENTO_TOPE_MS) {
        console.error('extraer-contrato: no se reintenta, el primer intento tardó demasiado');
        break;
      }
    }
    if (!datos) {
      return fmtErr({ error: cortada
        ? 'El modelo no terminó de escribir los datos del contrato (respuesta cortada). Vuelve a intentarlo.'
        : 'La respuesta del modelo no fue un JSON válido. Vuelve a intentarlo.' }, 502);
    }

    return fmtErr({ datos });

  } catch (err) {
    console.error('extraer-contrato:', err);
    return fmtErr({ error: (err as Error).message || 'Error interno' }, 500);
  }
});

// ── Rol «admin de empresa» (réplica de public.sst_rol_en_proyecto) ──
// Devuelve true solo si se cumple TODO lo siguiente:
//   · perfiles.rol del usuario es 'admin_empresa' y tiene empresa_id;
//   · el proyecto existe y su empresa_id es exactamente el del perfil;
//   · esa empresa es gestora y está activa (es_gestora = true, activa = true).
// Ante cualquier error de consulta (p. ej. base sin migrar, columnas
// inexistentes) o fila ausente devuelve false: se deniega por esta vía sin
// lanzar excepción y la función sigue con la membresía en proyecto_miembros.
// deno-lint-ignore no-explicit-any
async function esAdminDeEmpresaDelProyecto(sb: any, userId: string, proyectoId: string): Promise<boolean> {
  try {
    if (!userId || !proyectoId) return false;

    const { data: perfil, error: errPerfil } = await sb.from('perfiles')
      .select('rol, empresa_id').eq('id', userId).maybeSingle();
    if (errPerfil || !perfil) return false;
    if (perfil.rol !== 'admin_empresa' || !perfil.empresa_id) return false;

    const { data: proyecto, error: errProy } = await sb.from('proyectos')
      .select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (errProy || !proyecto || !proyecto.empresa_id) return false;
    if (proyecto.empresa_id !== perfil.empresa_id) return false;

    const { data: empresa, error: errEmp } = await sb.from('empresas')
      .select('es_gestora, activa').eq('id', perfil.empresa_id).maybeSingle();
    if (errEmp || !empresa) return false;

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

// Conversión a base64 en chunks (evita desbordar el stack con PDFs grandes)
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
