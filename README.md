# HidivoGdP
Gestion de Proyectos de Obra

PWA en vanilla JS sin build: `index.html` (monolítico) + `styles.css` + `constantes.js` +
`service-worker.js`; backend Supabase (Auth, Postgres con RLS, Storage, Edge Functions en
`supabase/functions`); deploy a GitHub Pages desde `master`. **En cada deploy se incrementan a la
vez, con el mismo número, `CACHE_NAME` en `service-worker.js` y `VERSION_APP` en `index.html`**
(lo comprueba `tests/version-app.test.js`). Cada página abierta pregunta cada 15 minutos si hay
publicada una versión más nueva que la suya y, si la hay, lo avisa con un botón para recargar: una
píldora en la barra superior dentro de la app y una tarjeta en la pantalla de entrada. «Recargar»
espera a que termine de subirse lo que esté sincronizando la cola sin señal.

## Módulo Recorridos 360 (`js/recorridos360.js`, `css/recorridos360.css`)

Registro fotográfico 360 de la obra con cámaras Insta360 serie X (X3/X4/X5), ubicado sobre
los planos del proyecto y comparable entre fechas (fase e).

**Entrada válida:** JPEG equirectangular 2:1 exportado desde la app Insta360 o Insta360
Studio (≈11900×5950, 15–25 MB). La app **no** procesa `.insp` ni `.insv` (mensaje: *"Exporta
la foto 360 desde la app Insta360 antes de subirla"*) ni video.

**Video 360 (MP4 equirectangular):** no se sube a Storage. Hasta que exista `scripts/frames_360.sh`
(fase f), extraer fotogramas en PC con ffmpeg y subirlos como fotos en modo Secuencia:
```bash
ffmpeg -i recorrido.mp4 -vf "fps=1/3" -q:v 2 frame_%04d.jpg
```
(`fps=1/3` = un fotograma cada 3 s; ajustar según el ritmo de caminata. Los JPEG resultantes
no traen EXIF: la app usará la fecha del archivo y lo dejará anotado en el punto.)

**Qué hace el cliente con cada foto (de a una, también en móvil):**
1. Valida extensión y proporción 2:1 (tolerancia 1 %) leyendo el marcador SOF, sin decodificar.
2. Calcula `sha256` del original (dedupe por recorrido; `UNIQUE (recorrido_id, hash_sha256)`).
3. Lee metadatos con exifr **antes** de comprimir (canvas descarta EXIF/XMP): `fecha_captura`
   (`DateTimeOriginal`; si falta, fecha del archivo con aviso), lat/lon/alt, heading
   (`GPano:PoseHeadingDegrees`), cámara, ancho/alto originales.
4. Genera tres variantes con `createImageBitmap(resizeWidth/Height)` + `bitmap.close()`:
   `full` 5760×2880 (JPEG 0,82; si supera 5,5 MB baja la calidad de 0,04 en 0,04 hasta 0,70),
   `web` 4096×2048 (dispositivos con `MAX_TEXTURE_SIZE` < 5760) y `thumb` 1024×512.
   Nunca se sube el original. Si el dispositivo no puede decodificar: *"Sube este lote desde PC"*.
5. Encola en IndexedDB (`hidivo-offline` / `pendientes`, `tipo: 'punto360'`) y sube en
   segundo plano con la cola existente: progreso por foto, reintentos (5), pausa manual.
   Descartar un ítem limpia sus objetos (las 3 rutas, sin depender de la memoria de la
   sesión); sin señal deja una lápida `tipo: 'punto360_limpieza'` que el bucle ejecuta al
   volver la conexión.

**Storage:** bucket **privado** `fotos-360`, rutas `<proyecto_id>/<recorrido_id>/<punto_id>/{full,web,thumb}.jpg`,
JPEG, 8 MB por objeto. Políticas por proyecto derivadas del primer segmento de la ruta
(leer = miembro; subir = admin/fiscalizador/residente; sobrescribir = admin/fiscalizador;
borrar = admin, **o el propio uploader mientras ningún punto referencie el objeto**, para
limpiar subidas parciales: `remove()` no falla cuando la política niega, devuelve solo lo
borrado, y el módulo compara y lo deja en consola). Toda lectura pasa por `storage360`
(URLs firmadas de 12 h, **una** firma por recorrido, caché en memoria, refirma única ante
error de carga; `getBlob` para informes; `getShareUrl` solo admin/fiscalizador). Prohibido
construir rutas `/object/public/` para este bucket.

**Roles:** ver = cualquier miembro del proyecto; crear recorridos y subir puntos =
admin/fiscalizador/residente; ubicar en el plano, etiquetar y publicar = admin/fiscalizador.
El **residente** además actualiza puntos **mientras el recorrido está en borrador**, solo en
posición (`plano_id`, `x`, `y`, `waypoint`), `orden`, `etiqueta`, `rubro_id`, `heading_norte` y
`notas` (política `p360_update_residente_borrador` + lista blanca del trigger
`p360_c_guard_residente`; en publicado su UPDATE no alcanza filas). Nota: la interfaz del
módulo todavía ofrece «Ubicar en plano», arrastre e interpolación solo a admin/fiscalizador
(`r360PuedeUbicar`); abrirla al residente en borrador es un ajuste pendiente del módulo.
Eliminar = admin: «🗑 Eliminar recorrido» en la cabecera (confirmación con título, fecha y
número de puntos) y «🗑 Eliminar punto» en la ficha del punto; en publicado piden una segunda
confirmación; borran primero las tres variantes de cada foto del bucket (y lo subido por fotos
aún en cola, que también se quitan de la cola) y después las filas; si fallan los archivos no se
toca ninguna fila. Un recorrido **publicado** congela posición, archivos, fecha de captura, hash y
recorrido de sus puntos y no admite puntos nuevos; **volver a borrador** es solo de admin (si
no, el congelado se evadiría despublicando). `publicado_en`/`publicado_por` los fija el
servidor y el `proyecto_id` de recorridos y puntos es inmutable; las rutas `archivo_*` de un
punto deben coincidir con sus propios ids y su `plano_id` debe ser un plano del mismo proyecto
(todo por triggers `BEFORE`). Módulo **apagado por
defecto**: se activa por proyecto en la ficha del proyecto (mientras no esté activo no hay
ítem de menú ni aviso).

**Visor y mini-mapa (fase c):** visor Pannellum (variante `full` si `MAX_TEXTURE_SIZE` ≥ 5760,
si no `web`; brújula si el punto trae `heading_norte`). La panorámica la descarga el módulo
con `fetch` abortable (cambiar de punto cancela la descarga; ante 400/403 refirma y reintenta
una vez) y se entrega a Pannellum como `blob:`; las 5 últimas quedan en memoria (LRU; al
expulsar una se revoca su `blob:`; la caché se vacía al salir del recorrido, al abrir otro y
al cambiar de proyecto) y la siguiente se precarga cuando la actual ya se ve (no con ahorro de
datos ni 2G). Cada visor vive en un host propio; uno que aún no cargó no se destruye hasta que
cargue (Pannellum no cancela su carga y dejaría contextos WebGL huérfanos). En consola queda
la decisión `MAX_TEXTURE_SIZE → full/web` y, abriendo la app con `?r360exp=5`, las URLs
firmadas vencen a los 5 s para probar el refirmado automático. Mini-mapa sobre los planos del proyecto (imagen o PDF vía pdf.js con render
serializado, misma convención `x/y` en % que los pines de observaciones): marcas por punto,
arrastrables; toque en marca abre la foto. Los refrescos (sincronización, eliminar punto) son
parciales: no destruyen visor, mapa ni selección. Navegación: entrar a la sección desde el menú
muestra siempre la lista (descarta el recorrido abierto); «← Volver a recorridos» en la cabecera;
abrir un recorrido registra una entrada en el historial del navegador (`{r360: id}` sobre el
esquema de `registrarNavegacion`), así «atrás» vuelve a la lista y «adelante» lo reabre. Modos:
- **Por punto:** «Ubicar en plano» en el visor y toque en el plano (queda `waypoint = true`).
- **Secuencia:** se ubican a mano ≥ 2 puntos (tras cada toque se selecciona el siguiente por
  `orden`) y **Interpolar** reparte los intermedios en línea recta por índice entre waypoints
  consecutivos del plano visible, sin tocar los ubicados a mano; los anteriores al primer
  waypoint o posteriores al último quedan sin ubicar.

**Comparar entre fechas (fase e, sin migración):**
- **Emparejamiento:** las *parejas* de un punto ubicado son los puntos de **otros recorridos
  publicados** del mismo plano dentro de un radio, a lo sumo una por recorrido (la más cercana;
  en empate, la ubicada a mano y luego la de menor `orden`), ordenadas por fecha. El radio va en
  **% del ancho del plano** (3 % por defecto; selector «Radio» en la barra del visor, 1–8 %, se
  guarda en `localStorage` `r360_radio`) y la diferencia en `y` se corrige con la proporción
  alto/ancho del plano (imagen: tamaño natural; PDF: página 1; si no se puede medir, 1:1 con aviso
  en consola). Se consulta una caja alrededor del punto y el filtro exacto es la función pura
  `r360Emparejar`. El recorrido abierto puede estar en borrador; los otros deben estar publicados.
  Solo se empareja dentro de la **misma página** del plano (ver «Página del plano»).
- **Línea de tiempo:** si el punto tiene parejas, aparecen pestañas de fecha dentro del visor
  (abajo; `●` = recorrido abierto, con la etiqueta del punto si la tiene). Cambiar de pestaña
  cambia la foto sin salir del punto y conserva el rumbo; mientras se ve otra fecha no se ofrece
  ubicar, etiquetar ni eliminar. Pasar de punto vuelve al recorrido abierto.
- **Vista dividida** («⇆ Comparar fechas»): izquierda = punto del recorrido abierto, derecha = su
  pareja (por defecto la fecha anterior más reciente; las pestañas del visor derecho eligen otra).
  Giro, inclinación y zoom sincronizados; manda el visor que se tocó por último. **Norte:** `heading_norte`
  es el rumbo del centro de la panorámica, así que rumbo de la vista = `yaw + heading_norte` y
  `yawB = yawA + norteA − norteB` (la definición vive en un solo sitio: bloque «NORTE» de
  `js/recorridos360.js`; el comentario de la columna en la migración remite a él). El candado
  suelta los visores; al volver a bloquear, lo que difiera del norte queda como **ajuste manual**
  (se conserva al pasar de punto; «🧭 Alinear por norte» lo descarta) y mientras esté en uso el
  visor derecho muestra el aviso rojo «✋ Rumbo ajustado a mano ±N°». **«🧭 Fijar norte»** (barra
  del visor): se gira la foto hasta mirar al norte y se guarda esa dirección como
  `heading_norte` del punto (`−yaw`); admin y fiscalizador siempre, también en publicado;
  residente solo en borrador. Descarta el ajuste manual de la comparación. Si a una foto le falta `heading_norte` se
  sincroniza sin norte y se avisa. ◀ ▶ mueven las dos fechas cuando el punto siguiente tiene
  pareja en el recorrido elegido; si no, el visor derecho lo dice y conserva la fecha.
- **Teléfono** (ancho < 900 px o puntero táctil con lado corto < 600 px): comparando, los dos
  visores cargan la variante `web`, se sueltan de memoria las `full` y no hay precarga; al salir
  se libera el segundo visor (contexto WebGL, descarga en curso y sus panorámicas en memoria).
  La comparación se cierra también al volver a la lista, abrir otro recorrido, cambiar de proyecto
  o publicar.

**Depuración 360:** botón «🐞 Depuración 360» en la pantalla del módulo (admin/fiscalizador)
que guarda una bandera en `localStorage` del contexto actual; en la app instalada de iOS hay
que pulsarlo dentro de la app (no comparte almacenamiento con Safari), donde además sirve
`?r360debug=1` / `?r360debug=0`. Panel flotante plegable con las últimas 200 líneas
(consola del módulo, `window.onerror` y `unhandledrejection`, `MAX_TEXTURE_SIZE` y variante,
por punto abierto número/variante/MB/ms, cada refirma con motivo, tamaño de la caché),
persistidas en `localStorage` con rotación; al reabrir anota en qué línea terminó la sesión
anterior. Botones «Copiar registro» y «Limpiar», y control «vencimiento de firmas: 5 s»
(equivale a `?r360exp=5`, persiste). Apagado no tiene ningún efecto.

**Librerías vendorizadas** (sin CDN, precacheadas por el SW): `vendor/pannellum` 2.5.6 (MIT)
y `vendor/exifr` 7.1.3 (MIT).

**Página del plano** (migración `20260929_pagina_en_puntos_y_pines.sql`, se aplica a mano): los
visores de planos navegan las páginas de un PDF, así que cada marca guarda su página:
`puntos_360.pagina` (por defecto 1; parte de la posición: se congela al publicar y está en la
lista blanca del residente) y `observaciones.pin_pagina`. Una marca se guarda con la página
visible, se dibuja solo en ella, la interpolación trabaja dentro de la página visible y «Ver en
plano» abre el PDF en la página del pin. En Recorridos 360 el mini-mapa sigue al punto que se abre (lista,
◀ ▶ o marca): muestra su plano y su página, salvo que haya un punto armado para ubicar. Planos de imagen y marcas sin dato: página 1. Al subir un
PDF de varias páginas se avisa, y la barra de páginas lo recuerda. **Sin la migración aplicada** el
cliente sigue como antes en página 1 (reintenta sin la columna) y rechaza con aviso colocar una
marca en otra página. Inventario del 2026-09-29: los 8 planos PDF existentes son de una página.

### Aplicar la migración

`supabase/migrations/20260922_recorridos_360.sql` **no se ejecuta automáticamente**: revisar y
aplicar en el SQL Editor (o `supabase db push`). Al pie trae la verificación:
- 9 políticas en `recorridos_360`/`puntos_360` (dos de UPDATE en puntos), 5 en `storage.objects`
  (`fotos360 …`, dos de DELETE), bucket con `public = false`, triggers `r360_guard_recorrido`,
  `p360_a_proyecto`, `p360_b_guard_publicado` y `p360_c_guard_residente`, columnas
  `punto_360_id`/`yaw`/`pitch` en `observaciones`.
- Residente sobre un recorrido en borrador: actualiza etiqueta/posición (1 fila), falla con 42501
  al tocar `fecha_captura`; sobre uno publicado su UPDATE devuelve 0 filas (bloque 5b del pie).
- `plano_id` de otro proyecto → 23514; del mismo proyecto → OK (bloque 5c).
- Un residente borra con `remove()` un objeto propio sin fila (devuelve 1) y no uno con fila
  (devuelve 0), bloque 6 del pie.
- (a) `GET` anónimo a `/object/public/fotos-360/...` → error y firmar con la clave anon → error;
  (b) un residente de otro proyecto no puede firmar rutas ajenas; (c) una URL firmada con
  `expiresIn = 5` responde 200 y, pasados 7 s, 400 (medido con `fetch`).
- Reglas de integridad con un fiscalizador sobre un recorrido publicado (bloque 5 del pie).
- `grep -n "object/public" js/recorridos360.js` y `grep -n "fotos-360" index.html` → sin resultados.

### Estado por fases
(a) migración + bucket ✔ · (b) carga, metadatos, variantes, cola y `storage360` ✔ ·
(c) visor Pannellum, mini-mapa, modos Por punto / Secuencia ✔ · (d) observación desde 360 ·
(e) comparar, línea de tiempo y norte ✔ · (f) SW/offline, `scripts/frames_360.sh`.

Fuera de alcance (preparado, no implementado): checklists por hito/rubro, agente IA de visión,
migración a Cloudflare R2 (cambiar solo `storage360.*`), auditoría planillas vs evidencia,
fotogrametría.

## Expediente de obra (`expediente.js`, fase 1)

PDF que reúne todo lo registrado de un proyecto. Vive en **Contrato → Cierre de proyecto**
(botón «Generar expediente» y lista «Expedientes generados»), solo para admin, global o del
proyecto (`puedeGenerarExpediente()` y `puedeVerExpedientes()` leen la fila `expediente` de
`PERMISOS`; en la base, las políticas de `20261014_expedientes_solo_admin.sql`). Se genera en el
navegador de escritorio: vista previa en pestaña nueva y «Guardar como PDF»; en móvil el botón
queda deshabilitado. `bloquearSiCerrado` no lo afecta: el expediente final se genera después de
liquidar. Mientras el proyecto no esté liquidado, el documento lleva la marca de agua
«Expediente parcial».

- `expedienteCargarDatos(proyectoId, seleccion)` → objeto plano con proyecto, anticipo,
  garantías, fórmula polinómica, rubros, órdenes de cambio con ítems, planillas con rubros e
  historial, actas, liquidación y nombres de usuarios (consultas en paralelo, paginadas por
  `expedienteSelectTodo`, que lanza error si una llamada falla).
- `expedienteGenerarHTML(datos, seleccion, meta)` → documento HTML completo y autocontenido
  (CSS inline, logo como data URI, A4, encabezado y pie fijos, `thead` repetido). Función
  pura: en la fase 3 la ejecutará Puppeteer tal cual. Incrusta los mismos renderers que las
  impresiones sueltas (`ocCuerpoHTML`, `actaCuerpoHTML`, `liquidacionCuerpoHTML`).
- `expedienteEstimar` (fórmula documentada en el código) y `expedientePrevisualizar` (Blob en
  pestaña nueva; si el navegador la bloquea, el modal muestra un enlace).
- Catálogo `EXPEDIENTE_SECCIONES` y presets `EXPEDIENTE_PRESETS` en `constantes.js`; las
  secciones de las fases 2 y 3 aparecen deshabilitadas como «próximamente».
- Registro en `expedientes_generados` (migración `20261014_expedientes_generados.sql`): la base
  asigna la versión por proyecto; «Reutilizar selección» reabre el modal con lo guardado.
- Las plantillas de `imprimirOC`, `imprimirActa` e `imprimirLiquidacion` viven en
  `expediente.js` como funciones que devuelven HTML; `montoContratoProyecto`,
  `agregarPlanillas` y `semaforoGarantia` también, para que el generador use los mismos
  cálculos que la app. El logo está vendorizado en `vendor/logo-hidivo.png` (`LOGO_URL`).

Pendiente para la fase 2: libro de obra con fotos, observaciones, ensayos, formatos de
calidad, SST, subcontratistas, cronograma/Curva S y partición en tomos. Fase 3: chat,
comunicados, índices de archivos/planos/360, render en servidor con folios y archivado.

### Fase 2: fotos, secciones nuevas y tomos

- **Actas con texto persistente:** la ventana de impresión del acta tiene «Guardar acta» y
  «Restablecer plantilla» (`actas_recepcion.contenido_html`, migración
  `20261014_actas_contenido_html.sql`); el HTML se sanea al guardar y al renderizar
  (`sanitizarHtmlActa`). El expediente usa el texto guardado cuando existe.
- **Secciones nuevas:** cronograma (líneas base, rubros programados, Curva S e indicadores
  EVM, con `prepararCronogramaExpediente` cargando el cronograma del proyecto explícitamente),
  libro de obra (todos los registros por mes, sello de aprobación y todas las fotos),
  observaciones (respuestas y fotos; «Plano X, pág. n»), ensayos, formatos de calidad
  (listado con referencia), SST (exámenes solo agregados: datos de salud) y subcontratistas.
  Los renderers del reporte del libro y de las impresiones SST viven en `expediente.js`
  (`renderRegistroLibroHTML`, `renderEnsayosTablaHTML`, `render*CuerpoHTML`).
- **Fotos:** `expedienteFotoUrls` pide a Storage la transformación (900 px, o 1200 px en
  calidad alta, calidad 70) a partir del `path` de la URL guardada; nunca se descargan en la
  app. El documento lleva un script inline que cuenta las imágenes, espera su carga, pone
  «Foto no disponible · ruta» en las que fallan (y en los HEIC desde el inicio), habilita
  «Imprimir / Guardar PDF» al terminar (o «Imprimir de todos modos» a los 60 s) y marca
  `document.documentElement.dataset.listo = '1'` para Puppeteer (fase 3). Pie de foto
  «Foto n/N · fecha · Registro N° X · descripción».
- **Tomos:** unidades de empaquetado (libro por mes; observaciones por mes solo si superan el
  umbral solas; el resto una por sección), páginas estimadas por unidad (fórmula documentada
  en `expediente.js`, 3.7) y empaquetado greedy determinista con `EXPEDIENTE_UMBRALES`
  (400 fotos / 150 páginas / tolerancia 10 %). El modal estima con conteos rápidos
  (`expedienteContar`, `count` con `head: true`) e informa fotos, páginas, tomos e imágenes
  de origen. Con más de un tomo, «Generar» muestra un botón por tomo (Chrome abre una pestaña
  por clic); el tomo 1 lleva la ficha y el índice general; cada tomo, su portada «Tomo k de N»
  y encabezado «Tomo k/N»; nombre `Expediente_{slug}_v{N}_T{k}de{M}_{fecha}`. El plan se
  guarda en `expedientes_generados.filtros.tomos` y «Reutilizar selección» lo reproduce.
  Para probar tomos en producción: `window._expedienteUmbrales = { maxFotos: 100 }` en la
  consola antes de abrir el modal.

## Arnés de pruebas (`tests/`)

`cd tests && npm install && npm test`. Ejecuta funciones **reales** de `index.html`,
`constantes.js` y `expediente.js` en Node (`vm` + jsdom) con un cliente Supabase simulado
que responde desde un fixture JSON (`lib/arnes.js`).

- `check-index.js`: `node --check` del script principal y de los .js, balance de `<div>`
  respecto a HEAD y CRLF.
- `impresion.test.js`: ejecuta `imprimirOC`, `imprimirActa` e `imprimirLiquidacion` y
  compara byte a byte con `snapshots/` (`--grabar` los reescribe).
- `expediente.test.js`: carga, generación, filtros, marca de agua, secciones vacías,
  estimación y nombre de archivo sobre `fixtures/sintetico.json` (proyecto inventado).
- `expediente-f2.test.js`, `actas.test.js`, `reporte-libro.test.js` (byte a byte del reporte
  del libro) y `tomos.test.js` (unidades, empaquetado, conteos, documento por tomo).
- `modal-expediente.test.js`: modal, presets, lista y flujo de generación con jsdom.
- `rubro-trazabilidad.test.js`: modal de trazabilidad del rubro (orden de corte, agrupación,
  Σ frente a `cantidad_ejecutada`, pendientes, planillas facturadas/en trámite/rechazadas,
  fallo RLS en planillas) y `recalcularRubro` frente a `recalcularRubros`.
- `libro-recalculo.test.js`: editar y eliminar un registro del libro recalculan los rubros afectados con
  `recalcularRubro` (redondeo, estado, error en uno sin cortar el resto) y refrescan la trazabilidad abierta.
- `importador-codigos.test.js`: `leerPlantillaRubros` con libros xlsx en memoria: código como texto
  (.w), respaldo sin .w, rechazos por ruido de fórmula y por falta de columna Código, rango que
  no empieza en A1; prueba también la plantilla oficial si está en `Downloads/plantilla`.
- `oc-codigos.test.js`: regla única de códigos de rubro (validación, OC-NN-SS para ítems nuevos sin código,
  rechazo de repetidos y existentes, 23505 legible con la fila del Excel, `guardarRubro` en jsdom).

Los datos reales no se commitean: `herramientas/fixture-desde-dump.js` genera
`fixtures/*.real.json` desde un dump (ignorado por git) y las pruebas los usan si existen.

`herramientas/inventario-codigos.js` corre `inventario-codigos.sql` (ruido flotante, sin código,
repetidos y resumen por proyecto de `rubros.codigo`) sobre un dump cargado en Postgres embebido
(`npm install --no-save @electric-sql/pglite`) y escribe un CSV por consulta fuera del repo. Solo
lectura: nunca toca producción.
