// service-worker.js: avisos push. Ejecuta el archivo REAL en un contexto `vm` con un `self`
// simulado y comprueba que
//   1) el aviso se muestra como siempre (título, cuerpo, etiqueta);
//   2) un aviso solo puede abrir pantallas de la propia app: cualquier otra dirección que traiga
//      (otro sitio, otro esquema, una ruta fuera de /HidivoGdP/) se cambia por la portada, tanto
//      al mostrarlo como al tocarlo;
//   3) si la app ya está abierta se enfoca esa ventana, sin abrir otra.
// Direcciones sintéticas (zzz.test).
//
//   node service-worker-push.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { RAIZ, leer, prueba, resumen, assert } = require('./lib/arnes');

const FUENTE = leer(path.join(RAIZ, 'service-worker.js'));
const ORIGEN = 'https://zzz.test';
const PORTADA = '/HidivoGdP/';

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }

// Monta el service worker. `ventanas`: las que hay abiertas (cada una, su dirección).
function montar({ ventanas = [] } = {}){
  const oyentes = {}, mostradas = [], abiertas = [], enfocadas = [];
  const self = {
    location: { origin: ORIGEN, href: ORIGEN + '/HidivoGdP/service-worker.js' },
    addEventListener: (tipo, fn) => { oyentes[tipo] = fn; },
    skipWaiting(){},
    registration: { scope: ORIGEN + PORTADA, showNotification: async (titulo, opciones) => { mostradas.push({ titulo, opciones }); } },
    clients: {
      claim(){},
      matchAll: async () => ventanas.map(url => ({ url, focus: async () => { enfocadas.push(url); } })),
      openWindow: async url => { abiertas.push(url); }
    }
  };
  const ctx = { self, URL, console, Promise, JSON,
    caches: { open: async () => ({ addAll: async () => {}, put: async () => {} }), keys: async () => [], delete: async () => true, match: async () => null },
    fetch: async () => ({ ok: true, clone(){ return this; } }) };
  vm.createContext(ctx);
  vm.runInContext(FUENTE, ctx, { filename: 'service-worker.js' });
  // Entrega un evento y espera a lo que el oyente dejó en waitUntil.
  const entregar = async (tipo, evento) => { const esperas = []; oyentes[tipo]({ ...evento, waitUntil: p => esperas.push(p) }); await Promise.all(esperas); };
  const push = datos => entregar('push', { data: datos === undefined ? null : { json: () => datos, text: () => String(datos) } });
  const tocar = url => { let cerrada = false; return entregar('notificationclick', { notification: { close(){ cerrada = true; }, data: url === undefined ? undefined : { url } } }).then(() => cerrada); };
  return { oyentes, mostradas, abiertas, enfocadas, push, tocar };
}

// Direcciones que un aviso NO puede abrir, y a qué se reducen las que sí.
const FUERA = [
  'https://evil.zzz.test/HidivoGdP/', 'http://zzz.test/HidivoGdP/', '//evil.zzz.test/HidivoGdP/', '\\\\evil.zzz.test\\HidivoGdP\\',
  'https://zzz.test.evil.test/HidivoGdP/', 'https://zzz.test@evil.zzz.test/HidivoGdP/',
  'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'blob:https://zzz.test/zzz', 'mailto:zzz@zzz.test', 'intent://zzz#Intent;end',
  '/', '/otra/', '/HidivoGdP', '/hidivogdp/', '/HidivoGdP/../otra/', '/HidivoGdP/%2e%2e/otra/', 'otra/pagina.html', '../', 'https://zzz.test/', 'https://zzz.test/otra/HidivoGdP/',
  '', null, 0, 42, {}, [], 'http://[', ' '
];
const DENTRO = [
  [PORTADA, PORTADA],
  ['/HidivoGdP/index.html', '/HidivoGdP/index.html'],
  ['/HidivoGdP/?proyecto=zzz#observaciones', '/HidivoGdP/?proyecto=zzz#observaciones'],
  [ORIGEN + '/HidivoGdP/', PORTADA],
  [ORIGEN + '/HidivoGdP/index.html?x=1', '/HidivoGdP/index.html?x=1'],
  ['/HidivoGdP/a/../index.html', '/HidivoGdP/index.html']
];

(async () => {
  console.log('service-worker-push.test.js');

  await prueba('el aviso se muestra como siempre: título, cuerpo, etiqueta y la portada por defecto', async () => {
    const sw = montar();
    await sw.push({ titulo: 'ZZZ título', cuerpo: 'ZZZ cuerpo', url: PORTADA, tag: 'observacion' });
    igual(sw.mostradas.length, 1, 'un aviso');
    igual(sw.mostradas[0].titulo, 'ZZZ título', 'título');
    igual([sw.mostradas[0].opciones.body, sw.mostradas[0].opciones.tag, sw.mostradas[0].opciones.renotify, sw.mostradas[0].opciones.data], ['ZZZ cuerpo', 'observacion', true, { url: PORTADA }], 'opciones');
    // Sin datos, o con datos que no son JSON, sigue saliendo un aviso que lleva a la portada
    const vacio = montar(); await vacio.push(undefined);
    igual([vacio.mostradas[0].titulo, vacio.mostradas[0].opciones.body, vacio.mostradas[0].opciones.data, vacio.mostradas[0].opciones.renotify], ['HIDIVO', '', { url: PORTADA }, false], 'aviso sin datos');
    const texto = montar();
    await texto.oyentes.push({ data: { json: () => { throw new Error('no es JSON'); }, text: () => 'ZZZ texto suelto' }, waitUntil(){} });
    igual([texto.mostradas[0].titulo, texto.mostradas[0].opciones.body, texto.mostradas[0].opciones.data], ['HIDIVO', 'ZZZ texto suelto', { url: PORTADA }], 'aviso de texto');
  });

  await prueba('al mostrarlo: una dirección de fuera de la app se cambia por la portada; una de dentro se conserva', async () => {
    for(const url of FUERA){
      const sw = montar();
      await sw.push({ titulo: 'ZZZ', url });
      igual(sw.mostradas[0].opciones.data, { url: PORTADA }, 'aviso con ' + JSON.stringify(url));
    }
    for(const [url, esperada] of DENTRO){
      const sw = montar();
      await sw.push({ titulo: 'ZZZ', url });
      igual(sw.mostradas[0].opciones.data, { url: esperada }, 'aviso con ' + JSON.stringify(url));
    }
  });

  await prueba('al tocarlo sin la app abierta: solo se abre una pantalla de la app, aunque el aviso guardado traiga otra cosa', async () => {
    // Un aviso mostrado por una versión anterior del service worker puede traer la dirección sin revisar
    for(const url of FUERA.concat([undefined])){
      const sw = montar();
      igual(await sw.tocar(url), true, 'el aviso se cierra');
      igual(sw.abiertas, [PORTADA], 'se abre la portada con ' + JSON.stringify(url));
    }
    for(const [url, esperada] of DENTRO){
      const sw = montar();
      await sw.tocar(url);
      igual(sw.abiertas, [esperada], 'se abre ' + JSON.stringify(url));
    }
    // Una ventana de otro sitio abierta no cuenta como la app
    const otra = montar({ ventanas: ['https://evil.zzz.test/otra/'] });
    await otra.tocar('https://evil.zzz.test/HidivoGdP/');
    igual([otra.abiertas, otra.enfocadas], [[PORTADA], []], 'con otra ventana abierta');
  });

  await prueba('al tocarlo con la app abierta: se enfoca esa ventana y no se abre ninguna', async () => {
    for(const url of [PORTADA, 'https://evil.zzz.test/HidivoGdP/', undefined]){
      const sw = montar({ ventanas: ['https://otro.zzz.test/', ORIGEN + '/HidivoGdP/index.html'] });
      await sw.tocar(url);
      igual([sw.enfocadas, sw.abiertas], [[ORIGEN + '/HidivoGdP/index.html'], []], 'con ' + JSON.stringify(url));
    }
  });

  await prueba('fuente: openWindow y los datos del aviso pasan siempre por el filtro; la caché lleva su versión', () => {
    const codigo = FUENTE.replace(/\r\n/g, '\n').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    igual((codigo.match(/openWindow\(/g) || []).length, 1, 'una sola apertura de ventana');
    assert(/const url = rutaDeLaApp\(e\.notification\.data\?\.url\);/.test(codigo), 'el toque filtra la dirección guardada');
    assert(/data: \{ url: rutaDeLaApp\(datos\.url\) \}/.test(codigo), 'el aviso se guarda ya filtrado');
    assert(!/datos\.url \|\|/.test(codigo), 'sin el paso directo de datos.url');
    assert(/^const CACHE_NAME = 'hidivo-v\d+';$/m.test(codigo), 'nombre de la caché con su versión');
  });

  resumen();
})();
