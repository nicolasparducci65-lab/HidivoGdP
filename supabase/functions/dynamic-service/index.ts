// Edge Function: dynamic-service (en el panel de Supabase figura como «recordatorio-libro-obra»)
// Recordatorio diario del Libro de Obra: un correo a cada residente de los proyectos en
// ejecución, con la lista de sus proyectos.
//
// Quién puede llamarla: SOLO la tarea de cron «recordatorio-libro-obra-diario». La tarea manda
// la cabecera x-cron-secret, leída de Vault, y la función la comprueba DENTRO de la base con
// public.cron_secreto_valido (migración 20261216), que devuelve un estado y nunca el secreto.
// No hay ninguna clave escrita en la orden de la tarea, y la clave publicable de la app ya no
// basta para disparar el recordatorio. Se despliega SIN verify_jwt: el control va aquí dentro.
//
// Simulacro: con {"simular": true} en el cuerpo hace todo menos enviar (comprueba la cabecera,
// lee proyectos y residentes) y responde cuántos correos saldrían. Sirve para probar la tarea
// sin mandar un recordatorio de más a nadie.
//
// Las tablas se leen con la clave de servicio que entrega Supabase (ya no con el secreto manual
// SERVICE_ROLE_KEY ni con la dirección del proyecto escrita). La respuesta no lleva correos ni
// nombres: solo cuentas.
//
// Secretos requeridos (Supabase → Edge Functions → Secrets): RESEND_API_KEY

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

// Nombre del secreto de Vault de esta tarea y estados que puede devolver
// public.cron_secreto_valido (cualquier otra cosa es error_rpc).
const SECRETO_DEL_CRON = 'recordatorio_libro_cron_secret';
const ESTADOS_CRON = ['ok', 'no_coincide', 'sin_cabecera', 'sin_secreto', 'sin_vault', 'nombre_no_valido'];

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

// Texto para meter en el HTML del correo: nombres de personas y de proyectos vienen de la base.
function escapar(valor: unknown): string {
  return String(valor ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function htmlDelRecordatorio(nombre: string, proyectos: string[]): string {
  return `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background-color: #ffffff;">
        <div style="text-align: center; margin-bottom: 24px;">
          <span style="font-size: 28px; font-weight: 800; color: #0073ea; letter-spacing: -0.5px;">HiDiVO</span>
          <div style="font-size: 11px; color: #8c8fa3; letter-spacing: 1px; margin-top: 2px;">CONSTRUYENDO FUTURO DISEÑANDO EXCELENCIA</div>
        </div>
        <hr style="border: none; border-top: 1px solid #e6e9ef; margin: 0 0 24px 0;">
        <h2 style="color: #323338; font-size: 20px; margin: 0 0 12px 0;">📘 Recordatorio: Libro de Obra</h2>
        <p style="color: #676879; font-size: 14px; line-height: 1.6; margin: 0 0 16px 0;">
          Hola ${escapar(nombre)}, este es tu recordatorio diario para registrar las actividades del día en el Libro de Obra de:
        </p>
        <p style="color: #0073ea; font-size: 15px; font-weight: 700; margin: 0 0 20px 0;">
          ${proyectos.map(escapar).join(', ')}
        </p>
        <div style="text-align: center; margin: 28px 0;">
          <a href="https://nicolasparducci65-lab.github.io/HidivoGdP/"
             style="background-color: #0073ea; color: #ffffff; text-decoration: none;
                    padding: 14px 32px; border-radius: 8px; font-size: 15px; font-weight: 700;
                    display: inline-block;">
            Ir a HIDIVO
          </a>
        </div>
        <hr style="border: none; border-top: 1px solid #e6e9ef; margin: 28px 0 16px 0;">
        <p style="color: #c5c7d4; font-size: 11px; text-align: center; margin: 0;">
          HIDIVO — Gestión de proyectos de obras civiles
        </p>
      </div>`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

    // ── Quién llama (antes de leer nada): solo la tarea de cron, con su secreto de Vault ──
    // Sin cabecera ni se pregunta a la base. El motivo del 401 no lleva ningún valor.
    const cabecera = req.headers.get('x-cron-secret') || '';
    if (!cabecera) return json({ error: 'No autorizado', motivo: 'sin_cabecera' }, 401);

    const s = await servicio();
    if (!s) {
      console.error('dynamic-service: sin clave de servicio válida');
      return json({ error: 'La función no tiene una clave de servicio válida' }, 500);
    }
    const sb = s.sb;

    let motivo = 'error_rpc';
    try {
      const { data: estado, error: errCron } = await sb.rpc('cron_secreto_valido', { p_nombre: SECRETO_DEL_CRON, p_candidato: cabecera });
      if (errCron) console.error('dynamic-service: no se pudo validar x-cron-secret (código ' + (errCron.code || 'sin código') + ')');
      else if (typeof estado === 'string' && ESTADOS_CRON.includes(estado)) motivo = estado;
    } catch (_e) {
      console.error('dynamic-service: no se pudo validar x-cron-secret (la base no respondió)');
    }
    if (motivo !== 'ok') return json({ error: 'No autorizado', motivo }, 401);

    // deno-lint-ignore no-explicit-any
    let pedido: any = null;
    try { pedido = await req.json(); } catch (_e) { /* cuerpo vacío o que no es JSON: recordatorio normal */ }
    const simular = !!pedido && typeof pedido === 'object' && pedido.simular === true;

    // 1. Proyectos en ejecución
    const { data: proyectos, error: errProy } = await sb.from('proyectos').select('id, nombre').eq('estado', 'ejecucion');
    if (errProy) throw new Error('No se pudo leer proyectos');
    if (!proyectos || !proyectos.length) {
      return json({ ok: true, mensaje: 'Sin proyectos en ejecución', enviados: 0, ...(simular ? { simulacro: true, destinatarios: 0 } : {}) });
    }
    const nombreDeProyecto: Record<string, string> = {};
    for (const p of proyectos) nombreDeProyecto[p.id] = p.nombre;

    // 2. Residentes de esos proyectos
    const { data: miembros, error: errMiembros } = await sb.from('proyecto_miembros')
      .select('usuario_id, proyecto_id').in('proyecto_id', proyectos.map((p: { id: string }) => p.id)).eq('rol', 'residente');
    if (errMiembros) throw new Error('No se pudo leer los residentes');
    if (!miembros || !miembros.length) {
      return json({ ok: true, mensaje: 'Sin residentes asignados', enviados: 0, ...(simular ? { simulacro: true, destinatarios: 0 } : {}) });
    }
    const proyectosPorUsuario: Record<string, string[]> = {};
    for (const m of miembros) (proyectosPorUsuario[m.usuario_id] = proyectosPorUsuario[m.usuario_id] || []).push(nombreDeProyecto[m.proyecto_id]);

    // 3. Correo y nombre de cada residente
    const { data: perfiles, error: errPerfiles } = await sb.from('perfiles').select('id, email, nombre').in('id', Object.keys(proyectosPorUsuario));
    if (errPerfiles) throw new Error('No se pudo leer los perfiles');
    const destinatarios = (perfiles || []).filter((p: { email: string | null }) => !!p.email);

    if (simular) {
      return json({ ok: true, simulacro: true, proyectos: proyectos.length, destinatarios: destinatarios.length, enviados: 0 });
    }

    const RESEND_KEY = Deno.env.get('RESEND_API_KEY');
    if (!RESEND_KEY) return json({ error: 'RESEND_API_KEY no configurada' }, 500);

    let enviados = 0;
    const errores: string[] = [];   // solo el estado HTTP de cada envío fallido: sin correos ni nombres
    for (const perfil of destinatarios) {
      try {
        const resp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'HIDIVO <notificaciones@hidivo.com>',
            to: perfil.email,
            subject: '📘 Recordatorio: Registra el Libro de Obra de hoy',
            html: htmlDelRecordatorio(perfil.nombre || '', proyectosPorUsuario[perfil.id] || [])
          })
        });
        if (resp.ok) enviados++;
        else errores.push('HTTP ' + resp.status);
      } catch (_e) {
        errores.push('sin respuesta');
      }
    }

    return json({ ok: true, enviados, total: destinatarios.length, errores });

  } catch (err) {
    console.error('dynamic-service:', (err as Error).message);
    return json({ error: 'Error interno' }, 500);
  }
});
