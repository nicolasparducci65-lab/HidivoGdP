// Edge Function: redactar-comunicado
//
// Genera el borrador de una comunicación formal de Fiscalización Externa
// (suspensión, llamado de atención, requerimiento, multa, reinicio, informe)
// a partir de los datos reales del proyecto: contrato/anticipo, garantías,
// observaciones abiertas y últimos registros del libro de obra.
//
// POST { proyecto_id, tipo_comunicado, instrucciones_adicionales }
//  ->  { borrador: "<texto plano listo para pegar en Word>", truncado?: true }
//      truncado=true si el modelo agotó max_tokens y la carta salió incompleta
//
// Requiere las variables de entorno:
//   SUPABASE_URL, una clave de servicio (SUPABASE_SERVICE_ROLE_KEY o SUPABASE_SECRET_KEYS), ANTHROPIC_API_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

// ── PROMPT DEL AGENTE ──
// {{EMISOR}} se sustituye por el emisor documental del proyecto (multiempresa): la razón
// social o el nombre de proyectos.emisor_empresa_id o, si está vacío, de la gestora.
const EMISOR_POR_DEFECTO = Deno.env.get('EMISOR_POR_DEFECTO') || 'HIDIVO';
const PROMPT_AGENTE = `Eres el asistente de redacción de la Fiscalización Externa de {{EMISOR}}, empresa fiscalizadora de obras civiles en Ecuador. Redactas comunicaciones formales dirigidas a contratistas o al Administrador del Contrato.

REGLAS ESTRICTAS:
1. Usa ÚNICAMENTE los datos del contrato y los hechos proporcionados. NUNCA inventes cláusulas, montos, fechas, nombres ni hechos no indicados. Si falta un dato necesario, deja un marcador entre corchetes, p. ej. [FECHA].
2. Cada incumplimiento citado debe vincularse a la cláusula o numeral contractual que lo sustenta, según los datos entregados.
3. Registro formal jurídico-técnico ecuatoriano de obra civil: "LA CONTRATISTA", "LA CONTRATANTE", "esta Fiscalización", "se deja expresa constancia", "sin perjuicio de".
4. Estructura de la carta:
   - Ciudad y fecha ([CIUDAD], [FECHA] si no se indican)
   - Destinatario (empresa, representante, cargo)
   - Ref.: en mayúsculas, tipo de comunicado + nombre del contrato
   - Saludo: "De nuestra consideración:"
   - Párrafo de fundamento: calidad de Fiscalización Externa + cláusulas que facultan la acción
   - Incumplimientos o hechos en lista numerada, cada uno con su sustento contractual
   - Disposiciones o requerimientos en lista numerada (qué debe hacer el contratista)
   - Reservas: efectos sobre plazo, multas, garantías y demás acciones, SOLO si los datos del contrato lo sustentan
   - Cierre: "Atentamente," + bloque de firma "Ing. [NOMBRE] / Fiscalización Externa – {{EMISOR}} / Proyecto: [nombre]"
   - c.c.: Administrador del Contrato si consta en los datos
5. Aplica las instrucciones adicionales del usuario si las hay.
6. Extensión objetivo: 1 a 2 páginas. Sin encabezados markdown (#), sin negritas con asteriscos: solo texto plano listo para pegar en Word.
7. Responde SOLO con el texto de la carta, sin preámbulos ni comentarios.`;

const TIPOS_COMUNICADO: Record<string, string> = {
  suspension_temporal:  'SUSPENSIÓN TEMPORAL DE LOS TRABAJOS',
  llamado_atencion:     'LLAMADO DE ATENCIÓN',
  requerimiento:        'REQUERIMIENTO DE SUBSANACIÓN',
  notificacion_multa:   'NOTIFICACIÓN DE APLICACIÓN DE MULTA',
  autorizacion_reinicio:'AUTORIZACIÓN DE REINICIO DE TRABAJOS',
  informe_administrador:'INFORME AL ADMINISTRADOR DEL CONTRATO'
};

const fmtMonto = (v: number | null | undefined) =>
  v == null ? 'no registrado' : '$' + Number(v).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const fmtFecha = (v: string | null | undefined) => v || 'no registrada';

const ETIQUETAS_GARANTIA: Record<string, string> = {
  buen_uso_anticipo: 'Buen uso del anticipo',
  fiel_cumplimiento: 'Fiel cumplimiento del contrato',
  tecnica:           'Técnica / calidad de materiales',
  otra:              'Otra'
};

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
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    if (req.method !== 'POST') {
      return json({ error: 'Método no permitido' }, 405);
    }

    const { proyecto_id, tipo_comunicado, instrucciones_adicionales } = await req.json();

    if (!proyecto_id) return json({ error: 'Falta proyecto_id' }, 400);
    if (!tipo_comunicado || !TIPOS_COMUNICADO[tipo_comunicado]) {
      return json({ error: 'tipo_comunicado inválido' }, 400);
    }

    const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!anthropicKey) return json({ error: 'ANTHROPIC_API_KEY no configurada' }, 500);

    const s = await servicio();
    if (!s) return json({ error: SIN_CLAVE_DE_SERVICIO }, 500);
    const sb = s.sb;

    // ── Autenticación y autorización ──
    // Requiere un usuario con sesión válida que además sea admin global, o
    // admin/fiscalizador en ESTE proyecto. Evita que se llame el endpoint
    // directamente sin permisos (protege el crédito y el uso indebido).
    const authHeader = req.headers.get('Authorization') || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: 'No autorizado: falta sesión' }, 401);

    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) {
      return json({ error: 'No autorizado: sesión inválida o expirada' }, 401);
    }
    const userId = userData.user.id;

    // ¿Admin global? (perfiles.rol === 'admin' es el único rol verdaderamente global)
    const { data: perfil } = await sb.from('perfiles').select('rol').eq('id', userId).maybeSingle();
    let autorizado = perfil?.rol === 'admin';

    // ¿Admin de la empresa gestora de ESTE proyecto? Equivale a rol 'admin' en el
    // proyecto y prevalece sobre la membresía (réplica de sst_rol_en_proyecto).
    if (!autorizado) {
      autorizado = await esAdminDeEmpresaDelProyecto(sb, userId, proyecto_id);
    }

    // Si no es admin global ni de la empresa gestora, debe ser admin/fiscalizador en este proyecto
    if (!autorizado) {
      const { data: miembro } = await sb.from('proyecto_miembros')
        .select('rol').eq('usuario_id', userId).eq('proyecto_id', proyecto_id).maybeSingle();
      autorizado = ['admin', 'fiscalizador'].includes(miembro?.rol);
    }

    if (!autorizado) {
      return json({ error: 'No autorizado: se requiere rol admin o fiscalizador en el proyecto' }, 403);
    }

    // ── Datos del proyecto ──
    const [
      { data: proyecto, error: errProy },
      { data: anticipo },
      { data: garantias },
      { data: observaciones },
      { data: libro },
      { data: rubros }
    ] = await Promise.all([
      sb.from('proyectos').select('*').eq('id', proyecto_id).single(),
      sb.from('contrato_anticipo').select('*').eq('proyecto_id', proyecto_id).maybeSingle(),
      sb.from('garantias').select('*').eq('proyecto_id', proyecto_id).order('vigencia_hasta'),
      sb.from('observaciones')
        .select('numero,titulo,descripcion,estado,created_at')
        .eq('proyecto_id', proyecto_id)
        .neq('estado', 'resuelta')
        .order('numero', { ascending: false })
        .limit(25),
      sb.from('libro_obra')
        .select('numero_registro,fecha,clima_diurno,personal_total,actividades_ejecutadas,novedades,resoluciones')
        .eq('proyecto_id', proyecto_id)
        .order('fecha', { ascending: false })
        .limit(10),
      sb.from('rubros')
        .select('monto_contrato,total_produccion')
        .eq('proyecto_id', proyecto_id)
    ]);

    if (errProy || !proyecto) {
      return json({ error: 'Proyecto no encontrado: ' + (errProy?.message || proyecto_id) }, 404);
    }

    const contexto = armarContexto({ proyecto, anticipo, garantias, observaciones, libro, rubros });

    // ── Emisor documental: a nombre de quién firma la carta ──
    // Tolerante a una base sin migrar (sin columnas de empresa): cae en el emisor por defecto.
    let emisorNombre = EMISOR_POR_DEFECTO;
    // El comunicado es una carta de la FISCALIZACIÓN al contratista. El emisor documental solo la
    // firma en proyectos de fiscalización; en los demás tipos (obra propia: pilotes, puentes…) el
    // emisor suele ser el propio contratista, así que firma la gestora, como antes de multiempresa.
    const esFiscalizacion = !proyecto.tipo || proyecto.tipo === 'fiscalizacion';
    const emisorId = (esFiscalizacion && proyecto.emisor_empresa_id) || proyecto.empresa_id;
    if (emisorId) {
      const { data: emp } = await sb.from('empresas').select('nombre,razon_social').eq('id', emisorId).maybeSingle();
      emisorNombre = emp?.razon_social || emp?.nombre || EMISOR_POR_DEFECTO;
    }

    // ── Mensaje único para el modelo ──
    const contenidoUsuario =
      PROMPT_AGENTE.replaceAll('{{EMISOR}}', emisorNombre) +
      '\n\n=====================\nDATOS DEL PROYECTO Y DEL CONTRATO\n=====================\n' +
      contexto +
      '\n\n=====================\nTIPO DE COMUNICADO SOLICITADO\n=====================\n' +
      TIPOS_COMUNICADO[tipo_comunicado] +
      '\n\n=====================\nINSTRUCCIONES ADICIONALES DEL USUARIO\n=====================\n' +
      ((instrucciones_adicionales || '').trim() || '(ninguna)') +
      '\n\nRedacta ahora la carta.';

    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 8000,
        messages: [{ role: 'user', content: contenidoUsuario }]
      })
    });

    if (!resp.ok) {
      const detalle = await resp.text();
      console.error('Error Anthropic', resp.status, detalle);
      return json({ error: `Error del servicio de IA (${resp.status})` }, 502);
    }

    const data = await resp.json();

    if (data.stop_reason === 'refusal') {
      return json({ error: 'El modelo declinó generar este contenido.' }, 422);
    }

    const borrador = (data.content || [])
      .filter((b: { type: string }) => b.type === 'text')
      .map((b: { text: string }) => b.text)
      .join('\n')
      .trim();

    if (!borrador) return json({ error: 'El modelo no devolvió texto.' }, 502);

    if (data.stop_reason === 'max_tokens') {
      return json({ borrador, truncado: true });
    }

    return json({ borrador });

  } catch (err) {
    console.error('redactar-comunicado:', err);
    return json({ error: (err as Error).message || 'Error interno' }, 500);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

// ¿Es quien llama «admin de empresa» de la empresa gestora del proyecto?
// Réplica en la Edge Function de public.sst_rol_en_proyecto(pid): devuelve true solo si
//   - perfiles.rol === 'admin_empresa' y perfiles.empresa_id no es nulo,
//   - proyectos.empresa_id === perfiles.empresa_id (el proyecto es de SU empresa), y
//   - esa empresa tiene es_gestora === true y activa === true.
// En ese caso su rol efectivo en el proyecto es 'admin', tenga o no fila en proyecto_miembros.
// Cualquier otra situación devuelve false SIN lanzar excepción: perfil o proyecto inexistente,
// proyecto sin empresa_id, empresa de otra compañía, empresa no gestora o inactiva, o error de
// consulta (base sin migrar: aún no existen empresas.es_gestora / empresas.activa). Nunca
// concede acceso por omisión; quien no pase por aquí sigue el camino normal de membresía.
// deno-lint-ignore no-explicit-any
async function esAdminDeEmpresaDelProyecto(sb: any, userId: string, proyectoId: string): Promise<boolean> {
  try {
    if (!userId || !proyectoId) return false;

    const { data: perfil, error: errPerfil } = await sb.from('perfiles')
      .select('rol,empresa_id').eq('id', userId).maybeSingle();
    if (errPerfil || !perfil) return false;
    if (perfil.rol !== 'admin_empresa' || !perfil.empresa_id) return false;

    const { data: proy, error: errProy } = await sb.from('proyectos')
      .select('empresa_id').eq('id', proyectoId).maybeSingle();
    if (errProy || !proy || !proy.empresa_id) return false;
    if (proy.empresa_id !== perfil.empresa_id) return false;

    const { data: emp, error: errEmp } = await sb.from('empresas')
      .select('id,es_gestora,activa').eq('id', perfil.empresa_id).maybeSingle();
    if (errEmp || !emp) return false;

    return emp.es_gestora === true && emp.activa === true;
  } catch (_e) {
    // Ante cualquier fallo inesperado se deniega por esta vía (no se amplían permisos).
    return false;
  }
}

// deno-lint-ignore no-explicit-any
function armarContexto({ proyecto, anticipo, garantias, observaciones, libro, rubros }: any): string {
  const L: string[] = [];

  L.push('-- CONTRATO --');
  L.push(`Proyecto / objeto: ${proyecto.nombre || 'no registrado'}`);
  L.push(`Contratante: ${proyecto.contratante || 'no registrado'}`);
  L.push(`Contratista: ${proyecto.contratista || 'no registrado'}`);
  L.push(`Ubicación: ${proyecto.ubicacion || 'no registrada'}`);
  L.push(`Monto del contrato: ${fmtMonto(proyecto.monto_contrato)}`);
  L.push(`Fecha de inicio: ${fmtFecha(proyecto.fecha_inicio)}`);
  L.push(`Fecha de fin planificada: ${fmtFecha(proyecto.fecha_fin_planificada)}`);
  L.push(`Estado del proyecto: ${proyecto.estado || 'no registrado'}`);
  if (proyecto.descripcion) L.push(`Descripción: ${proyecto.descripcion}`);

  // Datos extraídos del PDF del contrato (si el proyecto pasó por la extracción IA).
  // Incluye plazo, multas, representantes y cláusulas: permiten citar con precisión.
  if (proyecto.contrato_datos && typeof proyecto.contrato_datos === 'object') {
    const lineas = formatearContratoDatos(proyecto.contrato_datos);
    if (lineas.length) {
      L.push('');
      L.push('-- DATOS DEL CONTRATO (extraídos del documento) --');
      L.push(...lineas);
    }
  }

  // Avance económico calculado desde rubros
  if (rubros?.length) {
    const contratado = rubros.reduce((s: number, r: any) => s + (r.monto_contrato || 0), 0);
    const ejecutado  = rubros.reduce((s: number, r: any) => s + (r.total_produccion || 0), 0);
    const pct = contratado > 0 ? (ejecutado / contratado * 100).toFixed(2) : '0.00';
    L.push('');
    L.push('-- AVANCE ECONÓMICO --');
    L.push(`Monto contratado vigente (suma de rubros): ${fmtMonto(contratado)}`);
    L.push(`Producción ejecutada acumulada: ${fmtMonto(ejecutado)} (${pct}% de avance)`);
  }

  L.push('');
  L.push('-- ANTICIPO --');
  if (anticipo) {
    L.push(`Monto del anticipo: ${fmtMonto(anticipo.monto)}`);
    if (anticipo.porcentaje != null) L.push(`Porcentaje del anticipo: ${anticipo.porcentaje}%`);
    if (anticipo.fecha_entrega) L.push(`Fecha de entrega del anticipo: ${anticipo.fecha_entrega}`);
    if (anticipo.notas) L.push(`Notas: ${anticipo.notas}`);
  } else {
    L.push('No se registra anticipo para este contrato.');
  }

  L.push('');
  L.push('-- GARANTÍAS --');
  if (garantias?.length) {
    garantias.forEach((g: any, i: number) => {
      L.push(
        `${i + 1}. ${ETIQUETAS_GARANTIA[g.tipo] || g.tipo} — aseguradora: ${g.aseguradora || 'no registrada'}` +
        `; póliza N.º ${g.numero || 'no registrado'}; monto ${fmtMonto(g.monto)}` +
        `; vigencia ${fmtFecha(g.vigencia_desde)} a ${fmtFecha(g.vigencia_hasta)}; estado: ${g.estado || 'no registrado'}` +
        (g.notas ? `; observación: ${g.notas}` : '')
      );
    });
  } else {
    L.push('No se registran garantías para este contrato.');
  }

  L.push('');
  L.push('-- OBSERVACIONES DE FISCALIZACIÓN PENDIENTES --');
  if (observaciones?.length) {
    observaciones.forEach((o: any) => {
      L.push(
        `Observación N.º ${o.numero} (${o.estado}, registrada el ${(o.created_at || '').slice(0, 10) || 'fecha no registrada'}): ` +
        `${o.titulo}${o.descripcion ? ' — ' + o.descripcion : ''}`
      );
    });
  } else {
    L.push('No hay observaciones pendientes registradas.');
  }

  L.push('');
  L.push('-- LIBRO DE OBRA (últimos registros) --');
  if (libro?.length) {
    libro.forEach((r: any) => {
      const partes = [
        `Registro N.º ${r.numero_registro ?? 's/n'} del ${r.fecha}`,
        r.clima_diurno ? `clima: ${r.clima_diurno}` : null,
        r.personal_total != null ? `personal: ${r.personal_total}` : null,
        r.actividades_ejecutadas ? `actividades: ${r.actividades_ejecutadas}` : null,
        r.novedades ? `novedades: ${r.novedades}` : null,
        r.resoluciones ? `resoluciones: ${r.resoluciones}` : null
      ].filter(Boolean);
      L.push(partes.join(' | '));
    });
  } else {
    L.push('No hay registros en el libro de obra.');
  }

  L.push('');
  L.push(`Fecha de emisión sugerida (hoy): ${new Date().toISOString().slice(0, 10)}`);

  return L.join('\n');
}

// Convierte el jsonb proyectos.contrato_datos en líneas de texto legible.
// Con manejo especial para cláusulas ({ref, resumen}) y representantes; el
// resto de claves se vuelca genéricamente (clave: valor), a cualquier
// profundidad razonable, para tolerar variantes del esquema del extractor.
// deno-lint-ignore no-explicit-any
function formatearContratoDatos(cd: any, prefijo = ''): string[] {
  const L: string[] = [];
  const etiqueta = (k: string) => k.replace(/_/g, ' ');
  for (const [k, v] of Object.entries(cd)) {
    if (v == null || v === '' || k === 'extraido_at') continue;

    if (k === 'clausulas_relevantes' && Array.isArray(v)) {
      v.forEach((c: any) => {
        if (c == null) return;
        if (typeof c === 'object') {
          const ref = c.ref ?? c.referencia ?? c.clausula ?? '';
          const res = c.resumen ?? c.texto ?? c.descripcion ?? '';
          L.push(`${prefijo}Cláusula ${ref}: ${res}`.trim());
        } else {
          L.push(`${prefijo}Cláusula: ${c}`);
        }
      });
      continue;
    }

    if (Array.isArray(v)) {
      if (!v.length) continue;
      L.push(`${prefijo}${etiqueta(k)}:`);
      v.forEach((item: any, i: number) => {
        if (item != null && typeof item === 'object') {
          const partes = Object.entries(item)
            .filter(([, x]) => x != null && x !== '')
            .map(([kk, x]) => `${etiqueta(kk)}: ${x}`);
          L.push(`${prefijo}  ${i + 1}. ${partes.join('; ')}`);
        } else if (item != null && item !== '') {
          L.push(`${prefijo}  ${i + 1}. ${item}`);
        }
      });
      continue;
    }

    if (typeof v === 'object') {
      const sub = formatearContratoDatos(v, prefijo + '  ');
      if (sub.length) {
        L.push(`${prefijo}${etiqueta(k)}:`);
        L.push(...sub);
      }
      continue;
    }

    L.push(`${prefijo}${etiqueta(k)}: ${v}`);
  }
  return L;
}
