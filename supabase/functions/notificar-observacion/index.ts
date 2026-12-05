import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  }
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { proyectoId, titulo, mensaje, numero, autorId, tipo } = await req.json()

    if (!proyectoId || !titulo) {
      return new Response(JSON.stringify({ error: 'proyectoId y titulo son obligatorios' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const TEXTOS = {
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
    }
    const textos = TEXTOS[tipo] || TEXTOS.observacion

    const supabase = createClient(
      'https://kpswaoqxaxvhrgxntkcq.supabase.co',
      Deno.env.get('SERVICE_ROLE_KEY')
    )

    // 1. Obtener nombre del proyecto
    const { data: proyecto, error: errProy } = await supabase
      .from('proyectos')
      .select('id, nombre')
      .eq('id', proyectoId)
      .single()

    if (errProy) throw errProy
    if (!proyecto) {
      return new Response(JSON.stringify({ ok: true, mensaje: 'Proyecto no encontrado', enviados: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // 2. Obtener miembros con rol 'residente' en ese proyecto
    const { data: miembros, error: errMiembros } = await supabase
      .from('proyecto_miembros')
      .select('usuario_id')
      .eq('proyecto_id', proyectoId)
      .eq('rol', 'residente')

    if (errMiembros) throw errMiembros
    if (!miembros || !miembros.length) {
      return new Response(JSON.stringify({ ok: true, mensaje: 'Sin residentes asignados', enviados: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Excluir al autor de la acción (no notificarse a sí mismo), igual que notificarResidenteViaDM
    const idsResidentes = miembros
      .map(m => m.usuario_id)
      .filter(id => id !== autorId)

    if (!idsResidentes.length) {
      return new Response(JSON.stringify({ ok: true, mensaje: 'Sin destinatarios (autor es el unico residente)', enviados: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // 3. Obtener emails y nombres de esos residentes
    const { data: perfiles, error: errPerfiles } = await supabase
      .from('perfiles')
      .select('id, email, nombre')
      .in('id', idsResidentes)

    if (errPerfiles) throw errPerfiles

    const RESEND_KEY = Deno.env.get('RESEND_API_KEY')
    if (!RESEND_KEY) {
      return new Response(JSON.stringify({ error: 'RESEND_API_KEY no configurada' }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const tituloMostrar = numero ? `N°${numero} — ${titulo}` : titulo

    let enviados = 0
    const errores = []

    for (const perfil of (perfiles || [])) {
      if (!perfil.email) continue

      const html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background-color: #ffffff;">
        <div style="text-align: center; margin-bottom: 24px;">
          <span style="font-size: 28px; font-weight: 800; color: #0073ea; letter-spacing: -0.5px;">HiDiVO</span>
          <div style="font-size: 11px; color: #8c8fa3; letter-spacing: 1px; margin-top: 2px;">CONSTRUYENDO FUTURO DISEÑANDO EXCELENCIA</div>
        </div>
        <hr style="border: none; border-top: 1px solid #e6e9ef; margin: 0 0 24px 0;">
        <h2 style="color: #323338; font-size: 20px; margin: 0 0 12px 0;">${textos.emoji} ${textos.encabezado}</h2>
        <p style="color: #676879; font-size: 14px; line-height: 1.6; margin: 0 0 16px 0;">
          Hola ${perfil.nombre || ''}, ${textos.introduccion}
        </p>
        <p style="color: #0073ea; font-size: 15px; font-weight: 700; margin: 0 0 8px 0;">
          ${proyecto.nombre}
        </p>
        <div style="background-color:#f5f6f8; border-radius:8px; padding:14px 16px; margin: 0 0 20px 0;">
          <p style="color: #323338; font-size: 14px; font-weight: 700; margin: 0 0 6px 0;">${tituloMostrar}</p>
          ${mensaje ? `<p style="color: #676879; font-size: 13px; margin: 0; white-space:pre-line;">${mensaje}</p>` : ''}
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
          subject: `${textos.emoji} ${textos.asuntoPrefijo} ${tituloMostrar}`,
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