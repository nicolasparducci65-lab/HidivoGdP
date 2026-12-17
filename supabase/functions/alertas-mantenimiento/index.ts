import { createClient } from "npm:@supabase/supabase-js@2";

Deno.serve(async () => {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  // 1. Leer el semaforo actual
  const { data: semaforo, error } = await supabase
    .from("gdm_mantenimientos_semaforo")
    .select("*")
    .in("color_semaforo", ["amarillo", "rojo"]);

  if (error) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }

  // 2. Insertar notificaciones solo para transiciones nuevas
  const nuevas = [];
  for (const s of semaforo ?? []) {
    const { data: existente } = await supabase
      .from("gdm_notificaciones")
      .select("id")
      .eq("mantenimiento_id", s.mantenimiento_id)
      .eq("tipo_alerta", s.color_semaforo)
      .maybeSingle();

    if (!existente) {
      const mensaje = s.color_semaforo === "rojo"
        ? `Mantenimiento VENCIDO: ${s.nombre_tarea}`
        : `Mantenimiento proximo a vencer: ${s.nombre_tarea}`;

      const { error: errInsert } = await supabase.from("gdm_notificaciones").insert({
        equipo_id: s.equipo_id,
        mantenimiento_id: s.mantenimiento_id,
        tipo_alerta: s.color_semaforo,
        mensaje: mensaje,
      });
      if (!errInsert) nuevas.push(s);
    }
  }

  // 3. Enviar email solo si hay alertas nuevas
  if (nuevas.length > 0) {
    const { data: supervisores } = await supabase.rpc("gdm_emails_supervisores");
    const destinatarios = (supervisores ?? []).map((s: any) => s.email);

    if (destinatarios.length > 0) {
      const filas = nuevas.map(s => `
        <tr>
          <td style="padding:8px 12px; border-bottom:1px solid #eee;"><strong>${s.codigo_interno}</strong> - ${s.equipo_nombre}</td>
          <td style="padding:8px 12px; border-bottom:1px solid #eee;">${s.nombre_tarea}</td>
          <td style="padding:8px 12px; border-bottom:1px solid #eee; color:${s.color_semaforo === "rojo" ? "#E2445C" : "#EF9F27"}; font-weight:bold;">
            ${s.color_semaforo === "rojo" ? "VENCIDO" : "PROXIMO A VENCER"}
          </td>
        </tr>`).join("");

      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${Deno.env.get("RESEND_API_KEY")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "HiDiVo GdM <notificaciones@hidivo.com>",
          to: destinatarios,
          subject: `HiDiVo GdM: ${nuevas.length} alerta(s) de mantenimiento`,
          html: `
            <div style="font-family:Arial,sans-serif; max-width:600px;">
              <h2 style="color:#C97F1A;">HiDiVo - Gestion de Mantenimiento</h2>
              <p>Se detectaron ${nuevas.length} alerta(s) nueva(s) de mantenimiento:</p>
              <table style="width:100%; border-collapse:collapse; font-size:14px;">${filas}</table>
              <p style="margin-top:20px;">
                <a href="https://nicolasparducci65-lab.github.io/HidivoGdM/" style="background:#0073EA; color:#fff; padding:10px 18px; text-decoration:none; border-radius:6px;">Abrir HiDiVo GdM</a>
              </p>
            </div>`,
        }),
      });
    }
  }

  return new Response(JSON.stringify({ alertas_nuevas: nuevas.length }), {
    headers: { "Content-Type": "application/json" },
  });
});