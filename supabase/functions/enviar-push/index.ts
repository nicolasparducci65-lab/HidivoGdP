import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import webpush from "https://esm.sh/web-push@3.6.7"

serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  }
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const { usuarioIds, titulo, cuerpo, url, tag } = await req.json()

    if (!usuarioIds || !Array.isArray(usuarioIds) || !usuarioIds.length || !titulo) {
      return new Response(JSON.stringify({ error: 'usuarioIds (array) y titulo son obligatorios' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const supabase = createClient(
      'https://kpswaoqxaxvhrgxntkcq.supabase.co',
      Deno.env.get('SERVICE_ROLE_KEY')
    )

    const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY')
    const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY')

    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
      return new Response(JSON.stringify({ error: 'Claves VAPID no configuradas' }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    webpush.setVapidDetails('mailto:notificaciones@hidivo.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)

    const { data: subs, error: errSubs } = await supabase
      .from('push_subscripciones')
      .select('*')
      .in('usuario_id', usuarioIds)

    if (errSubs) throw errSubs
    if (!subs || !subs.length) {
      return new Response(JSON.stringify({ ok: true, mensaje: 'Sin suscripciones activas para estos usuarios', enviados: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const payload = JSON.stringify({ titulo, cuerpo: cuerpo || '', url: url || '/HidivoGdP/', tag: tag || undefined })

    let enviados = 0
    const errores = []
    const endpointsInvalidos = []

    for (const sub of subs) {
      const pushSubscription = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth }
      }
      try {
        await webpush.sendNotification(pushSubscription, payload)
        enviados++
      } catch (err) {
        // 410/404 = la suscripción ya no es válida (el usuario desinstaló, revocó permiso, etc.)
        if (err.statusCode === 410 || err.statusCode === 404) {
          endpointsInvalidos.push(sub.endpoint)
        } else {
          errores.push({ endpoint: sub.endpoint, error: err.message })
        }
      }
    }

    // Limpiar suscripciones muertas para no reintentarlas en el futuro
    if (endpointsInvalidos.length) {
      await supabase.from('push_subscripciones').delete().in('endpoint', endpointsInvalidos)
    }

    return new Response(JSON.stringify({ ok: true, enviados, total: subs.length, errores, limpiadas: endpointsInvalidos.length }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})