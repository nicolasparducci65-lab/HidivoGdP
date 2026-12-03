// «Versión vNN» en el menú de la cuenta: la versión que tiene cargada ESTE dispositivo, leída del
// nombre de la caché del service worker. Ejecuta las funciones REALES de index.html
// (mostrarVersionApp y toggleMenuUsuario) y comprueba que
//   1) muestra el número de la caché hidivo-vNN (el mayor, si conviven dos durante una actualización);
//   2) sin caché, con otras cachés o sin acceso no muestra nada, y nunca lanza;
//   3) se refresca al ABRIR el menú de la cuenta;
//   4) el menú real de index.html tiene dónde mostrarla, y el formato es el del service worker.
//
//   node version-app.test.js
'use strict';
const path = require('path');
const vm = require('vm');
const { RAIZ, RUTA_INDEX, leer, scriptPrincipal, extraerFuncion, prueba, resumen, assert } = require('./lib/arnes');

const html = leer(RUTA_INDEX);
const src = scriptPrincipal(html);
const FUENTES = [extraerFuncion(src, 'toggleMenuUsuario'), extraerFuncion(src, 'mostrarVersionApp')].join('\n');
const NOMBRE_CACHE = (/^const CACHE_NAME = '([^']+)';/m.exec(leer(path.join(RAIZ, 'service-worker.js'))) || [])[1];

function igual(real, esp, que){ assert(JSON.stringify(real) === JSON.stringify(esp), `${que}: se esperaba ${JSON.stringify(esp)} y salió ${JSON.stringify(real)}`); }
const pausa = () => new Promise(r => setImmediate(r));

// `caches`: lista de nombres, una función que la devuelve (o lanza), o undefined (sin API de caché).
function montar({ caches, conEtiqueta = true, menuAbierto = false } = {}){
  const etiqueta = { textContent: 'ZZZ texto anterior' };
  const menu = { style: { display: menuAbierto ? 'block' : 'none' } };
  const lecturas = { n: 0 };
  const ctx = { console, Promise, Math, Number, RegExp,
    document: { getElementById: id => id === 'versionApp' ? (conEtiqueta ? etiqueta : null) : id === 'menuUsuario' ? menu : null } };
  if(caches !== undefined) ctx.caches = { keys: async () => { lecturas.n++; return typeof caches === 'function' ? caches() : caches; } };
  vm.createContext(ctx);
  vm.runInContext(FUENTES, ctx, { filename: 'version-app.js' });
  return { ctx, etiqueta, menu, lecturas };
}

(async () => {
  console.log('version-app.test.js');

  await prueba('muestra el número de la caché del service worker; si conviven dos, el mayor', async () => {
    for(const [nombres, esperado] of [
      [['hidivo-v67'], 'Versión v67'],
      [['hidivo-v66', 'hidivo-v67'], 'Versión v67'],
      [['hidivo-v67', 'hidivo-v66'], 'Versión v67'],
      [['hidivo-v9', 'hidivo-v100', 'hidivo-v67'], 'Versión v100'],
      [['otra-cache', 'hidivo-v67', 'workbox-zzz'], 'Versión v67']
    ]){
      const t = montar({ caches: nombres });
      await t.ctx.mostrarVersionApp();
      igual(t.etiqueta.textContent, esperado, JSON.stringify(nombres));
    }
  });

  await prueba('sin caché de la app, sin API de caché o si falla la lectura: no muestra nada y no lanza', async () => {
    for(const [que, caches] of [['sin cachés', []], ['cachés de otros', ['otra-cache', 'hidivo-vZZ', 'hidivo-v', 'xhidivo-v67', 'hidivo-v67x']],
                               ['sin API', undefined], ['lectura que falla', () => { throw new Error('ZZZ sin permiso'); }], ['respuesta rara', () => null]]){
      const t = montar({ caches });
      await t.ctx.mostrarVersionApp();
      igual(t.etiqueta.textContent, '', que + ': se borra lo que hubiera');
    }
    // Sin la etiqueta en la página (pantallas antiguas en caché): no hace nada, ni lee la caché
    const sin = montar({ caches: ['hidivo-v67'], conEtiqueta: false });
    await sin.ctx.mostrarVersionApp();
    igual(sin.lecturas.n, 0, 'sin etiqueta no se lee la caché');
  });

  await prueba('se refresca al ABRIR el menú de la cuenta, no al cerrarlo', async () => {
    const t = montar({ caches: ['hidivo-v67'] });
    t.ctx.toggleMenuUsuario({ stopPropagation(){} });
    igual(t.menu.style.display, 'block', 'el menú se abre');
    await pausa();
    igual([t.etiqueta.textContent, t.lecturas.n], ['Versión v67', 1], 'versión leída al abrir');
    t.ctx.toggleMenuUsuario();
    igual(t.menu.style.display, 'none', 'el menú se cierra');
    await pausa();
    igual(t.lecturas.n, 1, 'al cerrar no se vuelve a leer');
    // Abrir el menú no depende de que la versión se pueda leer
    const roto = montar({ caches: () => { throw new Error('ZZZ'); } });
    roto.ctx.toggleMenuUsuario();
    await pausa();
    igual([roto.menu.style.display, roto.etiqueta.textContent], ['block', ''], 'menú abierto aunque falle la lectura');
  });

  await prueba('el menú real de index.html tiene la etiqueta, y el formato es el de la caché del service worker', async () => {
    const menu = /<div class="menu-usuario" id="menuUsuario"[^>]*>([\s\S]*?)\n\s*<\/div>\r?\n\s*<div class="user-pill"/.exec(html);
    assert(menu, 'se encontró el menú de la cuenta en index.html');
    igual((menu[1].match(/id="versionApp"/g) || []).length, 1, 'una etiqueta de versión dentro del menú');
    igual((html.match(/id="versionApp"/g) || []).length, 1, 'y ninguna otra en la página');
    assert(/^hidivo-v\d+$/.test(NOMBRE_CACHE || ''), 'nombre de la caché del service worker: ' + NOMBRE_CACHE);
    const t = montar({ caches: [NOMBRE_CACHE] });
    await t.ctx.mostrarVersionApp();
    igual(t.etiqueta.textContent, 'Versión ' + NOMBRE_CACHE.replace('hidivo-', ''), 'con la caché real del service worker');
  });

  resumen();
})();
