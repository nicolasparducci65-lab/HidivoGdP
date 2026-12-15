// Cola sin señal: recargar o cerrar la app a mitad de la sincronización no duplica nada.
// Ejecuta las funciones REALES de index.html (sincronizarRegistrosOffline, subirObservacionOffline,
// subirSolicitudOffline y las que usan) en un contexto `vm`, contra un servidor de mentira que
// cuenta cada operación (lecturas y escrituras de la base, subidas a Storage, escrituras de la
// cola). Una «página» puede morir justo ANTES de la operación k (no llegó al servidor) o justo
// DESPUÉS (llegó, pero la página ya no vio la respuesta): desde ahí no hace nada más. Luego otra
// página nueva, con la misma cola y el mismo servidor, vuelve a sincronizar. Comprueba que
//   1) una pasada sin cortes deja un registro del Libro, una observación y una solicitud, con sus
//      hijos, sus cantidades y un aviso de cada uno;
//   2) con un corte en CUALQUIER operación, antes o después, la pasada siguiente deja exactamente
//      lo mismo que la pasada sin cortes: ni filas de más ni de menos, ni cantidades sumadas dos veces;
//   3) lo mismo con dos cortes seguidos (la segunda página también muere);
//   4) un ítem antiguo cuyo idLocal no es un UUID recibe un identificador que se guarda en la cola
//      ANTES de crear nada, y tampoco se duplica;
//   5) si el identificador del ítem ya es una fila de otro proyecto, no se toca y el ítem se queda;
//   6) si la red se cae a mitad de un registro del Libro, el ítem se queda en la cola y la pasada
//      siguiente lo termina (antes se daba por subido sin sus rubros);
//   7) recalcularRubro con soloCantidad no cambia el estado del rubro;
//   8) los guardados con señal que caen a la cola por un error de red le pasan el identificador
//      con el que ya lo intentaron.
// Identificadores sintéticos.
//
//   node cola-sin-duplicados.test.js
'use strict';
const vm = require('vm');
const { RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, extraerConst, fuenteSiExiste, crearSb, prueba, resumen, assert } = require('./lib/arnes');

const src = scriptPrincipal(leer(RUTA_INDEX));
const linea = nombre => { const m = new RegExp('^(?:async )?function ' + nombre + '\\(.*$', 'm').exec(src); if(!m) throw new Error('No se encontró ' + nombre); return m[0] + '\n'; };
const constSiExiste = n => new RegExp('^(?:const|let) ' + n + ' = ', 'm').test(src) ? extraerConst(src, n) : '';
const FUENTES = [
  extraerConst(src, '_sincronizandoOffline'), extraerConst(src, '_paginaPorRecargar'), constSiExiste('RE_UUID'), linea('paginaDePin'),
  ...['esErrorDeRed', 'nuevoUuid', 'nombreArchivoSeguro', 'faltaColumnaPinPagina', 'escribirObsConPin', 'subirFotoSupabase', 'subirAdjuntosTodoONada',
      'retirarAdjuntos', 'traerPaginado', 'redondear4Libro', 'recalcularRubro', 'sincronizarRegistrosOffline', 'subirObservacionOffline', 'subirSolicitudOffline'].map(f => extraerFuncion(src, f)),
  ...['esUuid', 'idServidorDeItem', 'filaYaSubidaDeItem', 'exigirRedOffline'].map(f => fuenteSiExiste(src, f)),
].join('\n');

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }
let terminada = false;
process.on('exit', () => { if(!terminada){ console.log('\n✗ la batería terminó sin llegar al final: alguna prueba se quedó esperando'); process.exitCode = 1; } });

// ── Datos ───────────────────────────────────────────────────────────────────
const P = 'a1000000-0000-4000-8000-000000000001', OTRO = 'a1000000-0000-4000-8000-000000000002';
const R1 = 'f1000000-0000-4000-8000-000000000001', R2 = 'f1000000-0000-4000-8000-000000000002';
const A = '90000000-0000-4000-8000-00000000000a';
const fixtureInicial = () => ({
  proyectos: [{ id: P }, { id: OTRO }],
  rubros: [
    { id: R1, proyecto_id: P, cantidad_contrato: 100, cantidad_ejecutada: 10, estado: 'trabajando' },
    { id: R2, proyecto_id: P, cantidad_contrato: 50, cantidad_ejecutada: 0, estado: 'planificado' },
  ],
  libro_obra: [{ id: A, proyecto_id: P, fecha: '2026-12-01', numero_registro: 5, estado_aprobacion: 'aprobado' }],
  libro_obra_rubros: [{ id: 'l1', registro_id: A, rubro_id: R1, cantidad_dia: 10 }],
  libro_obra_aprobaciones: [{ id: 'ap1', registro_id: A, accion: 'aprobado' }],
  libro_obra_items: [], libro_obra_fotos: [],
  observaciones: [{ id: 'o-previa', proyecto_id: P, numero: 3, titulo: 'ZZZ previa' }], observacion_fotos: [],
  solicitudes: [{ id: 's-previa', proyecto_id: P, numero: 7, titulo: 'ZZZ previa' }], solicitud_archivos: [],
});
const blob = n => ({ zzz: n });
const itemLibro = (idLocal = '11111111-1111-4111-8111-111111111111') => ({
  idLocal, tipo: 'libro', creadoOffline: '2026-12-10T10:00:01Z', proyecto_id: P, esAprobador: false, autorId: 'u1',
  payload: { proyecto_id: P, fecha: '2026-12-10', numero_registro: null, estado_aprobacion: 'pendiente', created_by: 'u1' },
  rubros: [{ id: R1, cantidad: 2.5 }, { id: R2, cantidad: 4 }],
  items: [{ item_id: null, nombre: 'ZZZ retro', tipo: 'equipo', cantidad: 1 }, { item_id: null, nombre: 'ZZZ cemento', tipo: 'material', cantidad: 3 }],
  fotos: [{ blob: blob(1), nombre: 'a.jpg', tipo: 'image/jpeg', descripcion: null }, { blob: blob(2), nombre: 'b.jpg', tipo: 'image/jpeg', descripcion: 'ZZZ' }],
});
const itemObs = (idLocal = '22222222-2222-4222-8222-222222222222') => ({
  idLocal, tipo: 'observacion', creadoOffline: '2026-12-10T10:00:02Z', proyecto_id: P, autorId: 'u1', titulo: 'ZZZ obs', descripcion: 'ZZZ',
  plano_id: null, pin_x: null, pin_y: null, pin_pagina: 1,
  fotos: [{ blob: blob(3), nombre: 'c.jpg', tipoMime: 'image/jpeg' }, { blob: blob(4), nombre: 'd.jpg', tipoMime: 'image/jpeg' }],
});
const itemSol = (idLocal = '33333333-3333-4333-8333-333333333333') => ({
  idLocal, tipo: 'solicitud', creadoOffline: '2026-12-10T10:00:03Z', proyecto_id: P, autorId: 'u1', titulo: 'ZZZ sol', descripcion: null, tipoSol: 'consulta',
  archivos: [{ blob: blob(5), nombre: 'e.pdf', tipoMime: 'application/pdf' }, { blob: blob(6), nombre: 'f.pdf', tipoMime: 'application/pdf' }],
});

// ── Servidor y cola de mentira ──────────────────────────────────────────────
const NUNCA = new Promise(() => {});
// `fallaRed(tabla, builder)`: esa consulta responde con un error de red, como supabase-js.
function crearServidor(cola, fixture = fixtureInicial()){
  const srv = { fixture, cola: cola.map(i => ({ ...i })), objetos: [], avisos: [], n: 0, ops: [], corte: null, colgado: false, fallaRed: null };
  // Toda operación pasa por aquí. Con un corte en k: la página muere antes o después de hacerla.
  srv.op = (nombre, fn) => {
    if(srv.colgado) return NUNCA;
    srv.n++; srv.ops.push(nombre);
    const c = srv.corte;
    if(c && srv.n === c.k){ srv.colgado = true; if(!c.antes) fn(); return NUNCA; }
    return Promise.resolve().then(fn);
  };
  const sb0 = crearSb(fixture);
  srv.sb = {
    from: tabla => {
      const b = sb0.from(tabla), ejecutar = b._ejecutar;
      b._ejecutar = () => {
        if(srv.fallaRed && srv.fallaRed(tabla, b)) return { data: null, error: { message: 'TypeError: Failed to fetch' } };
        if(b._insert){
          // Como la base: una clave primaria repetida se rechaza
          const lista = Array.isArray(b._insert) ? b._insert : [b._insert];
          if(lista.some(f => f.id != null && (fixture[tabla] || []).some(x => x.id === f.id))){
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "' + tabla + '_pkey"' } };
          }
        }
        return ejecutar();
      };
      b.then = (res, rej) => srv.op((b._insert ? 'insert ' : b._update ? 'update ' : b._delete ? 'delete ' : 'select ') + tabla, () => b._ejecutar()).then(res, rej);
      return b;
    },
    storage: { from: bucket => ({
      getPublicUrl: sb0.storage.from(bucket).getPublicUrl,
      upload: p => srv.op('subir ' + bucket, () => { srv.objetos.push(bucket + '/' + p); return { error: null }; }),
      remove: ps => srv.op('retirar ' + bucket, () => { const fuera = ps.map(p => bucket + '/' + p); srv.objetos = srv.objetos.filter(o => !fuera.includes(o)); return { data: [], error: null }; }),
    }) },
  };
  return srv;
}

// Una página nueva: su propio contexto (banderas en memoria a cero) sobre la misma cola y el mismo servidor.
function pagina(srv, corte){
  srv.n = 0; srv.ops = []; srv.corte = corte || null; srv.colgado = false;
  const aviso = tipo => (a, b) => { srv.avisos.push(tipo + ':' + (tipo === 'dm-fisc' ? 'libro' : a)); };
  const ctx = {
    console: { ...console, warn(){}, error(){} },
    Promise, Math, Number, RegExp, String, Set, Array, Object, JSON, Date, Error, parseFloat, parseInt, Uint8Array, setTimeout, clearTimeout,
    crypto: require('crypto').webcrypto, navigator: { onLine: true },
    File: class { constructor(partes, nombre, o){ this.partes = partes; this.name = nombre; this.type = (o && o.type) || ''; } },
    sb: srv.sb,
    // Como IndexedDB: lo que se lee es una copia; un cambio solo queda si se guarda.
    idbTodos: async () => srv.cola.map(i => ({ ...i })),
    idbBorrar: id => srv.op('cola: borrar', () => { srv.cola = srv.cola.filter(i => i.idLocal !== id); }),
    idbGuardar: item => srv.op('cola: guardar', () => { const k = srv.cola.findIndex(i => i.idLocal === item.idLocal); if(k >= 0) srv.cola[k] = { ...item }; else srv.cola.push({ ...item }); }),
    comprimirImagenObs: async f => f,
    notificarFiscalizadorViaDM: aviso('dm-fisc'), notificarResidenteViaDM: aviso('dm'), notificarPorEmail: aviso('correo'), notificarPorPush: aviso('push'),
    toast(){}, toastConAdjuntos(){}, actualizarIndicadorOffline(){}, invalidarCacheProyectos(){}, cargarRubrosConReferenciaLibro: async () => {},
    refrescarFiscalizacion(){}, cargarSolicitudes(){}, cargarNotificacionesGlobales(){}, cargarLibroObra(){}, currentPage: 'dashboard',
    _offlineYaEnServidor: new Set(),
  };
  vm.createContext(ctx);
  ctx.window = ctx;
  vm.runInContext(FUENTES, ctx, { filename: 'cola-sin-duplicados.js' });
  return ctx;
}

// Sincroniza en una página nueva. Devuelve 'fin' si la pasada terminó o 'cortada' si la página murió.
async function sincronizar(srv, corte){
  const ctx = pagina(srv, corte);
  const pasada = ctx.sincronizarRegistrosOffline().then(() => 'fin');
  for(let i = 0; i < 5000; i++){
    const r = await Promise.race([pasada, new Promise(res => setImmediate(() => res(null)))]);
    if(r === 'fin') return 'fin';
    if(srv.colgado) return 'cortada';
  }
  throw new Error('la pasada ni terminó ni se cortó');
}

// Lo que quedó: sin identificadores ni rutas, que cambian de una pasada a otra.
function estado(srv){
  const fx = srv.fixture, de = (t, c, id) => (fx[t] || []).filter(f => f[c] === id);
  const objeto = url => decodeURI(String(url).split('/object/public/')[1] || '');
  const sinObjeto = [...fx.libro_obra_fotos, ...fx.observacion_fotos, ...fx.solicitud_archivos].filter(f => !srv.objetos.includes(objeto(f.url))).length;
  return {
    cola: srv.cola.length, fotosSinObjeto: sinObjeto,
    libro: fx.libro_obra.map(r => ({ n: r.numero_registro, aprobaciones: de('libro_obra_aprobaciones', 'registro_id', r.id).length, items: de('libro_obra_items', 'registro_id', r.id).length,
      rubros: de('libro_obra_rubros', 'registro_id', r.id).map(x => x.rubro_id.slice(-1) + ':' + x.cantidad_dia).sort(), fotos: de('libro_obra_fotos', 'registro_id', r.id).map(f => f.orden).sort() })),
    ejecutada: fx.rubros.map(r => r.cantidad_ejecutada),
    observaciones: fx.observaciones.map(o => ({ n: o.numero, fotos: de('observacion_fotos', 'observacion_id', o.id).length })),
    solicitudes: fx.solicitudes.map(s => ({ n: s.numero, archivos: de('solicitud_archivos', 'solicitud_id', s.id).length })),
  };
}
const faltanAvisos = srv => ['dm-fisc:libro', 'dm:observacion', 'correo:observacion', 'push:observacion', 'dm:solicitud', 'correo:solicitud', 'push:solicitud'].filter(a => !srv.avisos.includes(a));
const colaCompleta = () => [itemLibro(), itemObs(), itemSol()];
const ESPERADO = {
  cola: 0, fotosSinObjeto: 0,
  libro: [{ n: 5, aprobaciones: 1, items: 0, rubros: ['1:10'], fotos: [] }, { n: 6, aprobaciones: 1, items: 2, rubros: ['1:2.5', '2:4'], fotos: [1, 2] }],
  ejecutada: [12.5, 4],
  observaciones: [{ n: 3, fotos: 0 }, { n: 4, fotos: 2 }],
  solicitudes: [{ n: 7, archivos: 0 }, { n: 8, archivos: 2 }],
};

(async () => {
  console.log('cola-sin-duplicados.test.js');
  let totalOps = 0;

  await prueba('1. sin cortes: un registro del Libro, una observación y una solicitud, con sus hijos, cantidades y avisos', async () => {
    const srv = crearServidor(colaCompleta());
    igual(await sincronizar(srv), 'fin', 'la pasada');
    totalOps = srv.n;
    igual(estado(srv), ESPERADO, 'lo que quedó');
    igual(srv.avisos.slice().sort(), ['correo:observacion', 'correo:solicitud', 'dm-fisc:libro', 'dm:observacion', 'dm:solicitud', 'push:observacion', 'push:solicitud'], 'un aviso de cada uno');
    assert(totalOps > 20, 'la pasada hace operaciones: ' + totalOps);
  });

  await prueba('2. un corte en cualquier operación (antes o después de hacerla): la pasada siguiente deja lo mismo que sin cortes', async () => {
    const malos = [];
    for(let k = 1; k <= totalOps; k++){
      for(const antes of [true, false]){
        const srv = crearServidor(colaCompleta());
        igual(await sincronizar(srv, { k, antes }), 'cortada', 'el corte en la operación ' + k);
        const donde = `${antes ? 'antes' : 'después'} de la operación ${k} («${srv.ops[k - 1]}»)`;
        igual(await sincronizar(srv), 'fin', 'la pasada tras recargar, corte ' + donde);
        const real = JSON.stringify(estado(srv));
        if(real !== JSON.stringify(ESPERADO)) malos.push(`corte ${donde}: ${real}`);
        else if(faltanAvisos(srv).length) malos.push(`corte ${donde}: faltan avisos ${faltanAvisos(srv)}`);
      }
    }
    assert(!malos.length, `${malos.length} cortes de ${totalOps * 2} dejan otra cosa. Los primeros:\n        ` + malos.slice(0, 4).join('\n        '));
  });

  await prueba('3. dos cortes seguidos (la segunda página también muere): la tercera deja lo mismo que sin cortes', async () => {
    const malos = []; let casos = 0;
    for(let k = 1; k <= totalOps; k++){
      for(let j = 1; j <= totalOps; j++){
        const srv = crearServidor(colaCompleta());
        await sincronizar(srv, { k, antes: false });
        if(await sincronizar(srv, { k: j, antes: false }) === 'fin') break;   // la segunda pasada ya no llega a j operaciones
        casos++;
        igual(await sincronizar(srv), 'fin', `la tercera pasada, cortes ${k} y ${j}`);
        const real = JSON.stringify(estado(srv));
        if(real !== JSON.stringify(ESPERADO)) malos.push(`cortes ${k} y ${j}: ${real}`);
      }
    }
    assert(casos > totalOps, 'se probaron casos: ' + casos);
    assert(!malos.length, `${malos.length} de ${casos} dejan otra cosa. Los primeros:\n        ` + malos.slice(0, 3).join('\n        '));
  });

  await prueba('4. un ítem antiguo sin UUID recibe un identificador guardado en la cola antes de crear nada, y no se duplica', async () => {
    const viejos = () => [itemLibro('off-1765360000000-0.123'), itemObs('off-1765360000001-0.456'), itemSol('off-1765360000002-0.789')];
    const ref = crearServidor(viejos());
    igual(await sincronizar(ref), 'fin', 'la pasada sin cortes');
    igual(estado(ref), ESPERADO, 'sin cortes');
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4/.test(ref.fixture.libro_obra[1].id), 'el registro lleva un UUID: ' + ref.fixture.libro_obra[1].id);
    const primeraEscritura = ref.ops.findIndex(o => /^(insert|subir)/.test(o));
    assert(ref.ops.indexOf('cola: guardar') >= 0 && ref.ops.indexOf('cola: guardar') < primeraEscritura, 'el identificador se guarda en la cola antes de la primera escritura: ' + ref.ops.slice(0, 6));
    const malos = [];
    for(let k = 1; k <= ref.n; k++){
      for(const antes of [true, false]){
        const srv = crearServidor(viejos());
        await sincronizar(srv, { k, antes });
        igual(await sincronizar(srv), 'fin', 'la pasada tras recargar');
        if(JSON.stringify(estado(srv)) !== JSON.stringify(ESPERADO)) malos.push(`corte ${antes ? 'antes' : 'después'} de ${k} («${srv.ops[k - 1]}»): ${JSON.stringify(estado(srv))}`);
      }
    }
    assert(!malos.length, `${malos.length} cortes dejan otra cosa. Los primeros:\n        ` + malos.slice(0, 3).join('\n        '));
  });

  await prueba('5. si el identificador ya es una fila de otro proyecto, no se toca y el ítem se queda en la cola', async () => {
    const fx = fixtureInicial();
    fx.libro_obra.push({ id: '11111111-1111-4111-8111-111111111111', proyecto_id: OTRO, numero_registro: 1 });
    const srv = crearServidor([itemLibro()], fx);
    igual(await sincronizar(srv), 'fin', 'la pasada');
    igual([srv.cola.length, fx.libro_obra.length, fx.libro_obra_rubros.length, fx.rubros.map(r => r.cantidad_ejecutada)], [1, 2, 1, [10, 0]], 'nada cambió y el ítem sigue en la cola');
  });

  await prueba('6. la red se cae a mitad de un registro del Libro: el ítem se queda en la cola y la pasada siguiente lo termina', async () => {
    for(const tabla of ['libro_obra_aprobaciones', 'libro_obra_items', 'libro_obra_rubros', 'rubros']){
      const srv = crearServidor(colaCompleta());
      srv.fallaRed = (t, b) => t === tabla && (tabla === 'rubros' ? !!b._update : !!b._insert);
      igual(await sincronizar(srv), 'fin', 'la pasada sin red en ' + tabla);
      assert(srv.cola.some(i => i.tipo === 'libro'), `sin red en ${tabla}: el registro sigue en la cola (quedan ${srv.cola.length})`);
      srv.fallaRed = null;
      igual(await sincronizar(srv), 'fin', 'la pasada con red');
      igual(estado(srv), ESPERADO, 'tras volver la red (falló ' + tabla + ')');
    }
  });

  await prueba('7. recalcularRubro con soloCantidad pone la suma de los registros y no cambia el estado', async () => {
    const fx = fixtureInicial();
    fx.rubros[0].cantidad_ejecutada = 999; fx.rubros[0].estado = 'suspendido';
    fx.rubros[1].estado = 'terminado';
    fx.libro_obra_rubros.push({ id: 'l2', registro_id: A, rubro_id: R2, cantidad_dia: 0.1 }, { id: 'l3', registro_id: A, rubro_id: R2, cantidad_dia: 0.2 });
    const ctx = pagina(crearServidor([], fx));
    await ctx.recalcularRubro(R1, true); await ctx.recalcularRubro(R2, true);
    igual(fx.rubros.map(r => [r.cantidad_ejecutada, r.estado]), [[10, 'suspendido'], [0.3, 'terminado']], 'cantidades y estados');
    await ctx.recalcularRubro(R2);
    igual([fx.rubros[1].cantidad_ejecutada, fx.rubros[1].estado], [0.3, 'trabajando'], 'sin soloCantidad sigue calculando el estado');
  });

  await prueba('8. los guardados con señal que caen a la cola por un error de red pasan el identificador con el que ya lo intentaron', async () => {
    const cuerpo = n => extraerFuncion(src, n);
    const libro = cuerpo('guardarRegistroLibro'), obs = cuerpo('guardarObservacionNueva'), sol = cuerpo('guardarNuevaSolicitud');
    assert(/id: nuevoUuid\(\)/.test(libro) && /idServidor: payload\.id \|\| nuevoUuid\(\)/.test(cuerpo('guardarRegistroOffline')), 'Libro: el payload lleva su id y la cola lo conserva');
    assert(/id: idObs,/.test(obs) && /esErrorDeRed\(error\)\)\{\s*await guardarObservacionOffline\(titulo, desc, idObs\)/.test(obs), 'Observación: inserta con idObs y lo pasa a la cola');
    assert(/idServidor: idYaIntentado \|\| nuevoUuid\(\)/.test(cuerpo('guardarObservacionOffline')) && /idServidor: idYaIntentado \|\| nuevoUuid\(\)/.test(cuerpo('guardarSolicitudOffline')), 'la cola guarda el identificador');
    assert((sol.match(/guardarSolicitudOffline\(titulo, tipo, desc, solId\)/g) || []).length === 2, 'Solicitud: pasa solId a la cola en los dos errores de red');
  });

  terminada = true;
  resumen();
})();
