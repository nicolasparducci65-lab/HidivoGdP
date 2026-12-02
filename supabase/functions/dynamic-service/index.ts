import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  }
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const supabase = createClient(
      'https://kpswaoqxaxvhrgxntkcq.supabase.co',
      Deno.env.get('SERVICE_ROLE_KEY')
    )

    // 1. Obtener proyectos en estado 'ejecucion'
    const { data: proyectos, error: errProy } = await supabase
      .from('proyectos')
      .select('id, nombre')
      .eq('estado', 'ejecucion')

    if (errProy) throw errProy
    if (!proyectos || !proyectos.length) {
      return new Response(JSON.stringify({ ok: true, mensaje: 'Sin proyectos en ejecución', enviados: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const idsProyectos = proyectos.map(p => p.id)
    const proyectoMap = {}
    proyectos.forEach(p => proyectoMap[p.id] = p.nombre)

    // 2. Obtener miembros con rol 'residente' en esos proyectos
    const { data: miembros, error: errMiembros } = await supabase
      .from('proyecto_miembros')
      .select('usuario_id, proyecto_id')
      .in('proyecto_id', idsProyectos)
      .eq('rol', 'residente')

    if (errMiembros) throw errMiembros
    if (!miembros || !miembros.length) {
      return new Response(JSON.stringify({ ok: true, mensaje: 'Sin residentes asignados', enviados: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Agrupar proyectos por usuario residente
    const proyectosPorUsuario = {}
    miembros.forEach(m => {
      if (!proyectosPorUsuario[m.usuario_id]) proyectosPorUsuario[m.usuario_id] = []
      proyectosPorUsuario[m.usuario_id].push(proyectoMap[m.proyecto_id])
    })

    const idsUsuarios = Object.keys(proyectosPorUsuario)

    // 3. Obtener emails y nombres de esos usuarios
    const { data: perfiles, error: errPerfiles } = await supabase
      .from('perfiles')
      .select('id, email, nombre')
      .in('id', idsUsuarios)

    if (errPerfiles) throw errPerfiles

    const RESEND_KEY = Deno.env.get('RESEND_API_KEY')
    if (!RESEND_KEY) {
      return new Response(JSON.stringify({ error: 'RESEND_API_KEY no configurada' }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    let enviados = 0
    const errores = []

    for (const perfil of (perfiles || [])) {
      if (!perfil.email) continue
      const listaProyectos = proyectosPorUsuario[perfil.id] || []
      const nombreProyectos = listaProyectos.join(', ')

      const html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background-color: #ffffff;">
        <div style="text-align: center; margin-bottom: 24px;">
          <span style="font-size: 28px; font-weight: 800; color: #0073ea; letter-spacing: -0.5px;">HiDiVO</span>
          <div style="font-size: 11px; color: #8c8fa3; letter-spacing: 1px; margin-top: 2px;">CONSTRUYENDO FUTURO DISEÑANDO EXCELENCIA</div>
        </div>
        <hr style="border: none; border-top: 1px solid #e6e9ef; margin: 0 0 24px 0;">
        <h2 style="color: #323338; font-size: 20px; margin: 0 0 12px 0;">📘 Recordatorio: Libro de Obra</h2>
        <p style="color: #676879; font-size: 14px; line-height: 1.6; margin: 0 0 16px 0;">
          Hola ${perfil.nombre || ''}, este es tu recordatorio diario para registrar las actividades del día en el Libro de Obra de:
        </p>
        <p style="color: #0073ea; font-size: 15px; font-weight: 700; margin: 0 0 20px 0;">
          ${nombreProyectos}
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
      </div>`

      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${RESEND_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: 'HIDIVO <notificaciones@hidivo.com>',
          to: perfil.email,
          subject: '📘 Recordatorio: Registra el Libro de Obra de hoy',
          html
        })
      })

      if (resp.ok) {
        enviados++
      } else {
        const errBody = await resp.text()
        errores.push({ email: perfil.email, error: errBody })
      }
    }

    return new Response(JSON.stringify({ ok: true, enviados, total: (perfiles || []).length, errores }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})