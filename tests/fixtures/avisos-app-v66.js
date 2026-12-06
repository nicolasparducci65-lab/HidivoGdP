// Envolturas de avisos de la app v66, copiadas TAL CUAL del index.html del commit 7db843c:
// notificarPorEmail y notificarPorPush. Mandan la clave pública en Authorization y ninguna
// sesión. Es lo que seguía cargado en la pestaña desde la que se probó el bloque 2 el
// 4-dic-2026, y lo que cualquier página anterior a la v67 sigue mandando.
// Solo para pruebas (tests/avisos-app.test.js): NO es código de la app y no se edita.
async function notificarPorEmail(tipo, titulo, mensaje, numero){
  if(!currentProyecto) return;
  try{
    const resp = await fetch(`${SUPABASE_URL}/functions/v1/notificar-observacion`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${SUPABASE_KEY}`
      },
      body: JSON.stringify({
        proyectoId: currentProyecto,
        tipo,
        titulo,
        mensaje: mensaje||'',
        numero: numero||null,
        autorId: currentUser?.id||null
      })
    });
    const data = await resp.json();
    if(data.error) console.error('Error notificando por email:', data.error);
  }catch(err){
    console.error('Error notificando por email:', err);
  }
}

async function notificarPorPush(tipo, titulo, mensaje){
  if(!currentProyecto) return;
  try{
    const { data: miembros } = await sb.from('proyecto_miembros')
      .select('usuario_id').eq('proyecto_id', currentProyecto).eq('rol','residente');
    if(!miembros?.length) return;

    const usuarioIds = miembros.map(m=>m.usuario_id).filter(id=>id!==currentUser?.id);
    if(!usuarioIds.length) return;

    const emoji = tipo==='observacion' ? '🔍' : '📋';
    const proyectoNombre = proyectos.find(p=>p.id===currentProyecto)?.nombre||'';

    const resp = await fetch(`${SUPABASE_URL}/functions/v1/enviar-push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${SUPABASE_KEY}`
      },
      body: JSON.stringify({
        usuarioIds,
        titulo: `${emoji} ${titulo}`,
        cuerpo: `${mensaje||''}${proyectoNombre?' — '+proyectoNombre:''}`,
        url: '/HidivoGdP/',
        tag: tipo
      })
    });
    const data = await resp.json();
    if(data.error) console.error('Error notificando por push:', data.error);
  }catch(err){
    console.error('Error notificando por push:', err);
  }
}
