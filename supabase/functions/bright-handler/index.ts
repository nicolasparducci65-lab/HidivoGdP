// Edge Function: bright-handler
//
// Borra cuentas de Supabase Auth. SOLO la puede usar un administrador global
// (perfiles.rol === 'admin') con su sesión iniciada: la función valida el token
// de quien llama antes de tocar nada. La clave pública de la app no basta.
//
// POST { accion: 'eliminarUsuario', userId }
//   Borra la cuenta indicada. Un admin no puede borrarse a sí mismo.
// POST { accion: 'buscarYEliminarUsuarioPorEmail', email }
//   Limpia el usuario «fantasma» que deja una invitación cancelada: solo borra
//   la cuenta si NO tiene perfil. Una cuenta con perfil se elimina con la otra acción.
//
//  ->  { ok: true, ... }  |  { error: string }
//
// Requiere: SUPABASE_URL y una clave de servicio de las que pone Supabase (SUPABASE_SERVICE_ROLE_KEY
// o SUPABASE_SECRET_KEYS; ver el bloque «clave de servicio»). El secreto manual SERVICE_ROLE_KEY,
// que antes se aceptaba como reserva, ya no se lee.
// Desplegar con --no-verify-jwt: la sesión se valida aquí dentro, con auth.getUser.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Único origen desde el que se sirve la app
const ORIGEN_APP = 'https://nicolasparducci65-lab.github.io';

const corsHeaders = {
  'Access-Control-Allow-Origin': ORIGEN_APP,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin'
};

const POR_PAGINA = 200;
const MAX_PAGINAS = 50; // tope de seguridad del barrido por correo (10 000 cuentas)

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

export async function manejar(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

    const s = await servicio();
    if (!s) return json({ error: SIN_CLAVE_DE_SERVICIO }, 500);
    const sb = s.sb;

    // ── Autenticación: sesión válida de un usuario (no vale la clave pública) ──
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: 'No autorizado: falta sesión' }, 401);
    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'No autorizado: sesión inválida' }, 401);
    const llamante = userData.user.id;

    // ── Autorización: solo administradores globales ──
    const { data: perfil, error: perfilErr } = await sb.from('perfiles').select('rol').eq('id', llamante).maybeSingle();
    if (perfilErr) return json({ error: 'No se pudo comprobar el permiso' }, 500);
    if (perfil?.rol !== 'admin') return json({ error: 'No autorizado: solo un administrador puede eliminar usuarios' }, 403);

    let cuerpo: Record<string, unknown> = {};
    try { cuerpo = (await req.json()) || {}; } catch { return json({ error: 'Cuerpo no válido' }, 400); }
    const accion = cuerpo.accion;

    if (accion === 'eliminarUsuario') {
      const userId = typeof cuerpo.userId === 'string' ? cuerpo.userId.trim() : '';
      if (!userId) return json({ error: 'Falta userId' }, 400);
      if (userId === llamante) return json({ error: 'No puedes eliminar tu propia cuenta' }, 400);
      const { error } = await sb.auth.admin.deleteUser(userId);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    if (accion === 'buscarYEliminarUsuarioPorEmail') {
      const email = typeof cuerpo.email === 'string' ? cuerpo.email.trim().toLowerCase() : '';
      if (!email) return json({ error: 'Falta email' }, 400);

      // listUsers no filtra por correo: se pagina y se busca
      let encontrado: { id: string } | null = null;
      for (let page = 1; page <= MAX_PAGINAS && !encontrado; page++) {
        const { data, error } = await sb.auth.admin.listUsers({ page, perPage: POR_PAGINA });
        if (error) return json({ error: error.message }, 400);
        const usuarios = data?.users || [];
        encontrado = usuarios.find((u: { id: string; email?: string }) => (u.email || '').toLowerCase() === email) || null;
        if (usuarios.length < POR_PAGINA) break;
      }
      if (!encontrado) return json({ ok: true, mensaje: 'No se encontró usuario con ese email, nada que eliminar' });
      if (encontrado.id === llamante) return json({ error: 'No puedes eliminar tu propia cuenta' }, 400);

      // Solo usuarios fantasma: si la cuenta ya tiene perfil, no se toca
      const { data: perfilObjetivo, error: errObjetivo } = await sb.from('perfiles').select('id').eq('id', encontrado.id).maybeSingle();
      if (errObjetivo) return json({ error: 'No se pudo comprobar el perfil de la cuenta' }, 500);
      if (perfilObjetivo) return json({ error: 'Esa cuenta tiene perfil: elimínala desde Usuarios' }, 409);

      const { error: errDel } = await sb.auth.admin.deleteUser(encontrado.id);
      if (errDel) return json({ error: errDel.message }, 400);
      return json({ ok: true, eliminado: encontrado.id });
    }

    return json({ error: 'Acción no reconocida' }, 400);
  } catch (err) {
    return json({ error: (err as Error)?.message || 'Error interno' }, 500);
  }
}

Deno.serve(manejar);
