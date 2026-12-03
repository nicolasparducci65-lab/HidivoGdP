// Arnés de las funciones de avisos (enviar-push y notificar-observacion): ejecuta el index.ts
// COMPLETO de cada una en un contexto `vm`, con dobles de createClient, web-push, fetch (Resend)
// y Deno. Lo usan avisos-funciones.test.js y avisos-app.test.js.
//
// El doble de createClient distingue CON QUÉ CLAVE se creó cada cliente, que es justo lo que las
// funciones comprueban: public.llamada_de_servicio() responde 'ok' solo a las claves de servicio
// del escenario; a la clave pública y a los tokens de sesión, «permission denied»; al resto,
// clave no válida.
//
// Todo es sintético: identificadores con forma de UUID hechos de ceros, claves y correos ZZZ.
'use strict';
const path = require('path');
const vm = require('vm');
const { stripTypeScriptTypes } = require('node:module');
const { RAIZ, leer, crearSb, assert } = require('./arnes');

// HIDIVO_FUNCIONES: carpeta de las funciones (por defecto, la del repo). Sirve para probar una
// COPIA alterada sin tocar los archivos del repo.
const DIR_FUNCIONES = process.env.HIDIVO_FUNCIONES || path.join(RAIZ, 'supabase', 'functions');
const rutaFuncion = slug => path.join(DIR_FUNCIONES, slug, 'index.ts');

const U = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ID = {
  p1: U(1), p2: U(2), p3: U(3), pNoExiste: U(9),
  eGestora: U(11), eOtra: U(12),
  admin: U(101), fis: U(102), res1: U(103), res2: U(104), res3: U(105), vis: U(106), cli: U(107), sst: U(108), bod: U(109),
  fuera: U(110), adminEmp: U(111), adminEmpOtra: U(112), fisP2: U(113), sinPerfil: U(114)
};
const USUARIOS = ['admin', 'fis', 'res1', 'res2', 'res3', 'vis', 'cli', 'sst', 'bod', 'fuera', 'adminEmp', 'adminEmpOtra', 'fisP2', 'sinPerfil'];

const CLAVE_PUBLICA = 'zzz-clave-publica-de-la-app';
// La clave de servicio antigua es un JWT: tres partes separadas por puntos
const CLAVE_ANTIGUA = 'zzzcabecera.zzzclaveantiguadeservicio.zzzfirma';
const CLAVE_NUEVA = 'zzz-clave-secreta-nueva-de-servicio';
// Token de la sesión de cada usuario (también con forma de JWT)
const TOKEN = Object.fromEntries(USUARIOS.map(u => [u, 'zzzsesion.tok-' + u.toLowerCase() + '.zzzfirma']));
const USUARIO_DE = Object.fromEntries(USUARIOS.map(u => [TOKEN[u], ID[u]]));
const URL_BASE = 'https://zzz.test';

// p1: una obra con fiscalizador, dos residentes y miembros de los roles que no avisan.
// p2: otra obra, de otra empresa, con su fiscalizador y un solo residente. p3: sin residentes.
function fixture(){
  const perfil = (u, rol = null, empresa_id = null) => ({ id: ID[u], rol, empresa_id, email: u.toLowerCase() + '@zzz.test', nombre: 'ZZZ ' + u });
  const miembro = (n, proyecto, u, rol) => ({ id: U(1000 + n), proyecto_id: ID[proyecto], usuario_id: ID[u], rol });
  const sub = (n, u, sufijo = '') => ({ id: U(2000 + n), usuario_id: ID[u], endpoint: 'https://push.zzz.test/' + u.toLowerCase() + sufijo, p256dh: 'zzz-p256dh', auth: 'zzz-auth', user_agent: 'ZZZ' });
  return {
    empresas: [{ id: ID.eGestora, es_gestora: true, activa: true }, { id: ID.eOtra, es_gestora: true, activa: true }],
    proyectos: [
      { id: ID.p1, nombre: 'ZZZ Obra', empresa_id: ID.eGestora },
      { id: ID.p2, nombre: 'ZZZ Otra', empresa_id: ID.eOtra },
      { id: ID.p3, nombre: 'ZZZ Sin residentes', empresa_id: ID.eGestora }
    ],
    perfiles: [
      perfil('admin', 'admin'), perfil('fis'), perfil('res1'), perfil('res2'), perfil('res3'), perfil('vis'), perfil('cli'), perfil('sst'), perfil('bod'),
      perfil('fuera'), perfil('adminEmp', 'admin_empresa', ID.eGestora), perfil('adminEmpOtra', 'admin_empresa', ID.eOtra), perfil('fisP2')
    ],
    proyecto_miembros: [
      miembro(1, 'p1', 'fis', 'fiscalizador'), miembro(2, 'p1', 'res1', 'residente'), miembro(3, 'p1', 'res2', 'residente'),
      miembro(4, 'p1', 'vis', 'visualizador'), miembro(5, 'p1', 'cli', 'cliente'), miembro(6, 'p1', 'sst', 'tecnico_sst'), miembro(7, 'p1', 'bod', 'bodeguero'),
      miembro(8, 'p2', 'res3', 'residente'), miembro(9, 'p2', 'fisP2', 'fiscalizador'),
      miembro(10, 'p3', 'fis', 'fiscalizador')
    ],
    push_subscripciones: [sub(1, 'res1'), sub(2, 'res2', '-a'), sub(3, 'res2', '-b'), sub(4, 'res3'), sub(5, 'fis'), sub(6, 'admin')]
  };
}

// Monta una función. Opciones:
//   fx             fixture (se comparte entre todos los clientes que cree la función)
//   env            variables de entorno además de las fijas (undefined quita una)
//   clavesValidas  claves que la API acepta como de servicio (por defecto, solo la antigua)
//   sinFuncionSql  la base no tiene public.llamada_de_servicio (migración sin aplicar)
//   pushFalla      endpoint → código HTTP con el que falla web-push (o 0 = sin respuesta)
//   resendEstado   correo → código HTTP que responde Resend (por defecto 200)
//   reloj          { t } para mover Date.now() a mano (la clave de servicio se recuerda 5 minutos)
function montarFuncion(slug, { fx = fixture(), env = {}, clavesValidas = [CLAVE_ANTIGUA], sinFuncionSql = false, pushFalla = null, resendEstado = null, reloj = null } = {}){
  const fuente = stripTypeScriptTypes(leer(rutaFuncion(slug)).replace(/\r\n/g, '\n'));
  const codigo = fuente
    .replace(/^import \{ createClient \} from [^\n]+$/m, 'const createClient = (...a) => globalThis.__crear(...a);')
    .replace(/^import webpush from [^\n]+$/m, 'const webpush = globalThis.__webpush;');
  assert(!/^import /m.test(codigo), slug + ': queda algún import sin sustituir');

  const estado = { clientes: [], rpc: [], getUser: [], lecturas: [], borrados: [], pushes: [], correos: [], consola: [], respuestas: [], env: [], vapid: null };
  function crear(url, clave, opciones){
    estado.clientes.push({ url, clave, opciones });
    const valida = () => clavesValidas.includes(clave);
    const sb = crearSb(fx, { auth: { getUser: async token => {
      estado.getUser.push({ token, conClave: clave });
      if(!valida()) return { data: { user: null }, error: { status: 401, message: 'Invalid API key' } };
      return USUARIO_DE[token] ? { data: { user: { id: USUARIO_DE[token] } }, error: null } : { data: { user: null }, error: { status: 401, message: 'invalid JWT' } };
    } } });
    const from0 = sb.from;
    sb.from = tabla => {
      estado.lecturas.push({ tabla, conClave: clave });
      const b = from0(tabla);
      const borrar0 = b.delete;
      b.delete = () => { estado.borrados.push({ tabla, conClave: clave }); return borrar0(); };
      return b;
    };
    sb.rpc = async nombre => {
      estado.rpc.push({ nombre, conClave: clave });
      if(nombre !== 'llamada_de_servicio' || sinFuncionSql) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.' + nombre } };
      if(valida()) return { data: 'ok', error: null };
      if(clave === CLAVE_PUBLICA || USUARIO_DE[clave]) return { data: null, error: { code: '42501', message: 'permission denied for function llamada_de_servicio' } };
      return { data: null, error: { status: 401, message: 'Invalid API key' } };
    };
    return sb;
  }

  const variables = { SUPABASE_URL: URL_BASE, SUPABASE_SERVICE_ROLE_KEY: CLAVE_ANTIGUA,
    VAPID_PUBLIC_KEY: 'zzz-vapid-publica', VAPID_PRIVATE_KEY: 'zzz-vapid-privada', RESEND_API_KEY: 'zzz-resend', ...env };
  const anotar = (...a) => estado.consola.push(a.map(x => String(x && x.message || x)).join(' '));
  let manejador = null;
  const ctx = {
    console: { log: anotar, info: anotar, warn: anotar, error: anotar, debug: anotar },
    Response, Request, URL, JSON, Promise, Error, Set, Array, Object, String,
    Date: reloj ? { now: () => reloj.t } : Date,
    __crear: crear,
    __webpush: {
      setVapidDetails: (...a) => { estado.vapid = a; },
      sendNotification: async (sub, payload) => {
        const codigo = pushFalla ? pushFalla(sub.endpoint) : undefined;
        if(codigo !== undefined && codigo !== null){
          const e = new Error('ZZZ el servicio de push rechazó ' + sub.endpoint);
          if(codigo) e.statusCode = codigo;
          throw e;
        }
        estado.pushes.push({ endpoint: sub.endpoint, claves: sub.keys, aviso: JSON.parse(payload) });
      }
    },
    Deno: { env: { get: k => { estado.env.push(k); return variables[k]; } }, serve: h => { manejador = h; } },
    fetch: async (url, opciones) => {
      const cuerpo = JSON.parse(opciones.body);
      const status = resendEstado ? (resendEstado(cuerpo.to) || 200) : 200;
      estado.correos.push({ url: String(url), cabeceras: opciones.headers, cuerpo, status });
      return { ok: status >= 200 && status < 300, status, json: async () => ({ id: 'zzz' }), text: async () => 'ZZZ Resend rechazó el envío a ' + cuerpo.to };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(codigo, ctx, { filename: slug + '.js' });
  assert(typeof manejador === 'function', slug + ': Deno.serve recibió el manejador');

  const url = URL_BASE + '/functions/v1/' + slug;
  // `crudo` manda ese texto como cuerpo en lugar del JSON de `cuerpo`.
  const invocar = async ({ cabeceras = {}, cuerpo = {}, metodo = 'POST', crudo } = {}) => {
    const conCuerpo = metodo !== 'GET' && metodo !== 'HEAD' && metodo !== 'OPTIONS';
    const resp = await manejador(new Request(url, { method: metodo, headers: cabeceras, body: conCuerpo ? (crudo !== undefined ? crudo : JSON.stringify(cuerpo)) : undefined }));
    const texto = await resp.text();
    estado.respuestas.push(texto);
    let json = null; try{ json = JSON.parse(texto); }catch{ /* la respuesta a OPTIONS no es JSON */ }
    return { status: resp.status, texto, cuerpo: json, cabeceras: Object.fromEntries(resp.headers) };
  };
  // Para enchufar el fetch de la app directamente a la función
  const responder = (u, opciones) => manejador(new Request(u, opciones));
  const enviados = () => estado.correos.filter(c => c.status >= 200 && c.status < 300);
  return { slug, url, fx, estado, invocar, responder, enviados };
}

// Cabeceras de cada clase de llamador
const deLaApp = usuario => ({ 'Content-Type': 'application/json', apikey: CLAVE_PUBLICA, Authorization: 'Bearer ' + TOKEN[usuario] });
const deOtraFuncion = (clave = CLAVE_ANTIGUA) => ({ 'Content-Type': 'application/json', apikey: clave, Authorization: 'Bearer ' + clave });
// La app anterior a la v67: la clave pública como Bearer y nada más
const deLaAppAntigua = () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + CLAVE_PUBLICA });

// Bloque de un index.ts entre sus marcas «INICIO <nombre>» y «FIN <nombre>» (sin la línea de INICIO).
function bloque(slug, nombre){
  const fuente = leer(rutaFuncion(slug)).replace(/\r\n/g, '\n');
  const ini = fuente.indexOf('// ── INICIO ' + nombre + ' '), fin = fuente.indexOf('// ── FIN ' + nombre + ' ──');
  assert(ini >= 0 && fin > ini, slug + ': no se encontró el bloque «' + nombre + '»');
  assert(fuente.indexOf('// ── INICIO ' + nombre + ' ', ini + 1) < 0, slug + ': el bloque «' + nombre + '» está dos veces');
  return fuente.slice(fuente.indexOf('\n', ini) + 1, fin);
}

module.exports = { rutaFuncion, U, ID, USUARIOS, TOKEN, CLAVE_PUBLICA, CLAVE_ANTIGUA, CLAVE_NUEVA, URL_BASE, fixture, montarFuncion, deLaApp, deOtraFuncion, deLaAppAntigua, bloque };
