import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { parse, text, schemaKey, validateXsd, verifySignature } from './xml.js';
import { cuadratura } from './rules.js';

export type Scenario = 'aceptado' | 'rechazado' | 'condicional' | 'error-500' | 'lento' | 'token-vencido';
export const SCENARIOS: Scenario[] = ['aceptado', 'rechazado', 'condicional', 'error-500', 'lento', 'token-vencido'];

export interface Options {
  port?: number;
  /** Times ConsultaResultado answers "En Proceso" before the final status. Default 1. */
  polls?: number;
  /** Seed lifetime in seconds. Default 120. */
  seedTtl?: number;
  /** Token lifetime in seconds. Default 3600. */
  tokenTtl?: number;
  /** Interface to listen on. Default 127.0.0.1; use 0.0.0.0 in Docker. */
  host?: string;
  /** Delay for the "lento" scenario, in ms. Default 30000. */
  slowMs?: number;
}

interface Mensaje { valor: string; codigo: number }
interface Doc {
  trackId?: string; kind: 'ecf' | 'rfce'; rnc: string; encf: string; tipo: string;
  codigo: 1 | 2 | 4; mensajes: Mensaje[]; polls: number; fechaRecepcion: string;
  montoTotal: number; totalITBIS: number; fechaEmision: string; fechaFirma: string;
  rncComprador: string; codigoSeguridad: string;
}

const ESTADO = { 0: 'No encontrado', 1: 'Aceptado', 2: 'Rechazado', 3: 'En Proceso', 4: 'Aceptado Condicional' } as const;
// Simulator message codes. They are NOT the DGII catalog.
const MSG = { xsd: 1001, firma: 1002, secuencia: 1003, forzado: 1004, condicional: 1005, cuadratura: 1006, referencia: 1007 };
const AUX = new Set(['consultaestado', 'consultatrackids', 'consultadirectorio', 'anulacionrangos']);

/** Local time in Santo Domingo (UTC-4, no DST) in the format DGII uses. */
const rdNow = () => new Date(Date.now() - 4 * 3600_000).toISOString().replace('Z', '-04:00');

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export function createSimulator(opts: Options = {}) {
  const polls = opts.polls ?? 1, seedTtl = (opts.seedTtl ?? 120) * 1000, tokenTtl = (opts.tokenTtl ?? 3600) * 1000;
  const slowMs = opts.slowMs ?? 30_000;
  const seeds = new Map<string, number>();
  const tokens = new Map<string, number>();
  let docs: Doc[] = [];
  let queue: Scenario[] = [];
  const secret = randomBytes(32);

  function issueToken() {
    const now = Date.now(), exp = now + tokenTtl;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iat: now / 1000 | 0, exp: exp / 1000 | 0, sim: true })}`;
    const token = `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
    tokens.set(token, exp);
    const iso = (t: number) => new Date(t).toISOString();
    return { token, expira: iso(exp), expedido: iso(now) };
  }

  function requireToken(req: IncomingMessage) {
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const exp = token && tokens.get(token);
    if (!exp || exp < Date.now()) throw new HttpError(401, 'Token inválido o vencido.');
  }

  async function readXml(req: IncomingMessage): Promise<string> {
    if (!/multipart\/form-data/i.test(req.headers['content-type'] ?? '')) throw new HttpError(400, 'Se espera multipart/form-data con el campo "xml".');
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const form = await new Request('http://sim/', { method: 'POST', headers, body: Readable.toWeb(req) as any, duplex: 'half' } as any).formData();
    const file = form.get('xml');
    const xml = typeof file === 'string' ? file : await file?.text();
    if (!xml?.trim()) throw new HttpError(400, 'Multipart cannot be empty.');
    return xml;
  }

  /** Common checks: well-formed XML, expected root, XSD and signature. Returns the parsed doc and any errors. */
  function inspect(xml: string, roots: string[]) {
    let doc;
    try { doc = parse(xml); } catch (e: any) { throw new HttpError(400, e.message); }
    const root = doc.documentElement!.localName ?? '';
    if (!roots.includes(root)) throw new HttpError(400, `Se esperaba <${roots.join('> o <')}>, llegó <${root}>.`);
    const mensajes: Mensaje[] = validateXsd(xml, schemaKey(doc)).map((valor) => ({ valor, codigo: MSG.xsd }));
    const sig = verifySignature(xml, doc);
    if (sig) mensajes.push({ valor: sig, codigo: MSG.firma });
    return { doc, mensajes };
  }

  function record(xml: string, kind: Doc['kind'], scenario: Scenario): Doc {
    const { doc, mensajes } = inspect(xml, kind === 'ecf' ? ['ECF'] : ['RFCE']);
    const rnc = text(doc, 'RNCEmisor'), encf = text(doc, 'eNCF');
    if (docs.some((d) => d.rnc === rnc && d.encf === encf && d.codigo !== 2)) {
      mensajes.push({ valor: `El e-NCF ${encf} ya fue utilizado.`, codigo: MSG.secuencia });
    }
    // Formato e-CF v1.0, Información de Referencia: the modified NCF must have been sent to the DGII before.
    // Only electronic ones can be checked here; paper NCF (A/B...) are not known to the simulator.
    const tipo = text(doc, 'TipoeCF'), ref = text(doc, 'NCFModificado');
    if (kind === 'ecf' && (tipo === '33' || tipo === '34')) {
      if (!['1', '2', '3'].includes(text(doc, 'CodigoModificacion'))) mensajes.push({ valor: 'CodigoModificacion debe ser 1, 2 o 3 en una nota de crédito o débito.', codigo: MSG.referencia });
      if (!ref) mensajes.push({ valor: 'Falta NCFModificado en InformacionReferencia.', codigo: MSG.referencia });
    }
    if (kind === 'ecf' && ref.startsWith('E')) {
      const rncRef = text(doc, 'RNCOtroContribuyente') || rnc;
      if (!docs.some((d) => d.rnc === rncRef && d.encf === ref && d.codigo !== 2)) {
        mensajes.push({ valor: `El NCFModificado ${ref} no fue recibido antes (o fue rechazado).`, codigo: MSG.referencia });
      }
    }
    if (scenario === 'rechazado') mensajes.push({ valor: 'Rechazo forzado por el simulador.', codigo: MSG.forzado });
    // Totals off beyond tolerance: the DGII accepts conditionally (Informe Técnico §12), it does not reject.
    const cuadre = mensajes.length || kind !== 'ecf' ? [] : cuadratura(doc).map((valor) => ({ valor, codigo: MSG.cuadratura }));
    const codigo = mensajes.length ? 2 : scenario === 'condicional' || cuadre.length ? 4 : 1;
    mensajes.push(...cuadre);
    if (codigo === 4 && scenario === 'condicional') mensajes.push({ valor: 'Aceptado condicional forzado por el simulador.', codigo: MSG.condicional });
    const d: Doc = {
      kind, rnc, encf, tipo, codigo, mensajes, polls: kind === 'ecf' ? polls : 0,
      fechaRecepcion: rdNow(), montoTotal: Number(text(doc, 'MontoTotal')) || 0, totalITBIS: Number(text(doc, 'TotalITBIS')) || 0,
      fechaEmision: text(doc, 'FechaEmision'), fechaFirma: text(doc, 'FechaHoraFirma'), rncComprador: text(doc, 'RNCComprador'),
      codigoSeguridad: kind === 'rfce' ? text(doc, 'CodigoSeguridadeCF') : text(doc, 'SignatureValue').replace(/\s+/g, '').slice(0, 6),
    };
    if (kind === 'ecf') d.trackId = randomUUID();
    docs.push(d);
    return d;
  }

  const trackStatus = (d: Doc) => {
    const pending = d.polls > 0 && d.polls--;
    const codigo = pending ? 3 : d.codigo;
    return {
      trackId: d.trackId, codigo, estado: ESTADO[codigo], rnc: d.rnc, encf: d.encf,
      secuenciaUtilizada: !pending && d.codigo !== 2, fechaRecepcion: d.fechaRecepcion, mensajes: pending ? [] : d.mensajes,
    };
  };

  async function route(req: IncomingMessage, url: URL): Promise<unknown> {
    const q = new Map([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]));
    const parts = url.pathname.toLowerCase().split('/').filter(Boolean);

    if (parts[0] === '_sim') {
      const p = parts.slice(1).join('/');
      if (p === 'scenario' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c);
        const { scenario, count = 1 } = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        if (!SCENARIOS.includes(scenario)) throw new HttpError(400, `Escenario desconocido. Usa: ${SCENARIOS.join(', ')}.`);
        queue.push(...Array(Math.max(1, Number(count) || 1)).fill(scenario));
        return { queue };
      }
      if (p === 'reset' && req.method === 'POST') { docs = []; queue = []; tokens.clear(); seeds.clear(); return { ok: true }; }
      if (p === 'documents') return docs;
      throw new HttpError(404, 'No existe.');
    }

    const env = parts.shift();
    if (!env || !['testecf', 'certecf', 'ecf'].includes(env)) throw new HttpError(404, 'Ambiente desconocido. Usa /testecf, /certecf o /ecf.');
    const path = parts.join('/');
    if (env === 'certecf' && AUX.has(parts[0])) throw new HttpError(404, 'Servicio no disponible en CerteCF.');

    if (path === 'autenticacion/api/autenticacion/semilla' && req.method === 'GET') {
      const valor = randomBytes(48).toString('base64');
      seeds.set(valor, Date.now() + seedTtl);
      return { xml: `<?xml version="1.0" encoding="utf-8"?><SemillaModel xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><valor>${valor}</valor><fecha>${rdNow()}</fecha></SemillaModel>` };
    }
    if (path === 'autenticacion/api/autenticacion/validarsemilla' && req.method === 'POST') {
      const xml = await readXml(req);
      const { doc, mensajes } = inspect(xml, ['SemillaModel']);
      if (mensajes.length) throw new HttpError(400, mensajes.map((m) => m.valor).join(' '));
      const valor = text(doc, 'valor'), exp = seeds.get(valor);
      if (!exp || exp < Date.now()) throw new HttpError(400, 'Semilla desconocida, ya usada o vencida.');
      seeds.delete(valor);
      const t = issueToken();
      return /xml/i.test(req.headers.accept ?? '') && !/json/i.test(req.headers.accept ?? '')
        ? { xml: `<?xml version="1.0" encoding="utf-8"?><RespuestaAutenticacion><token>${t.token}</token><expira>${t.expira}</expira><expedido>${t.expedido}</expedido></RespuestaAutenticacion>` }
        : t;
    }

    requireToken(req);
    const isSubmission = req.method === 'POST';
    const scenario: Scenario = isSubmission ? queue.shift() ?? 'aceptado' : 'aceptado';
    if (scenario === 'token-vencido') { tokens.clear(); throw new HttpError(401, 'Token vencido (forzado por el simulador).'); }
    if (scenario === 'error-500') throw new HttpError(500, 'Error interno forzado por el simulador.');
    if (scenario === 'lento') await new Promise((r) => setTimeout(r, slowMs));

    if (path === 'recepcion/api/facturaselectronicas' && isSubmission) {
      const d = record(await readXml(req), 'ecf', scenario);
      return { trackId: d.trackId, error: null, mensajes: [] };
    }
    if (path === 'recepcionfc/api/recepcion/ecf' && isSubmission) {
      const d = record(await readXml(req), 'rfce', scenario);
      return { codigo: d.codigo, estado: ESTADO[d.codigo], mensajes: d.mensajes, encf: d.encf, secuenciaUtilizada: d.codigo !== 2 };
    }
    if (path === 'consultaresultado/api/consultas/estado' && req.method === 'GET') {
      const d = docs.find((x) => x.trackId && x.trackId === q.get('trackid'));
      return d ? trackStatus(d) : { trackId: q.get('trackid'), codigo: 0, estado: ESTADO[0], mensajes: [] };
    }
    if (path === 'consultatrackids/api/trackids/consulta' && req.method === 'GET') {
      return docs.filter((d) => d.trackId && d.rnc === q.get('rncemisor') && d.encf === q.get('encf'))
        .map((d) => ({ trackId: d.trackId, estado: ESTADO[d.polls > 0 ? 3 : d.codigo], fechaRecepcion: d.fechaRecepcion }));
    }
    if (path === 'consultaestado/api/consultas/estado' && req.method === 'GET') {
      const d = docs.find((x) => x.rnc === q.get('rncemisor') && x.encf === q.get('ncfelectronico') && x.codigo !== 2 && x.polls <= 0
        && (x.kind === 'ecf' || x.codigoSeguridad === q.get('codigoseguridad')));
      if (!d) return { codigo: 0, estado: ESTADO[0] };
      return {
        codigo: 1, estado: ESTADO[1], rncEmisor: d.rnc, ncfElectronico: d.encf, montoTotal: d.montoTotal, totalITBIS: d.totalITBIS,
        fechaEmision: d.fechaEmision, fechaFirma: d.fechaFirma, rncComprador: d.rncComprador, codigoSeguridad: d.codigoSeguridad,
      };
    }
    if (path === 'consultarfce/api/consultas/consulta' && req.method === 'GET') {
      const d = docs.find((x) => x.kind === 'rfce' && x.rnc === q.get('rnc_emisor') && x.encf === q.get('encf') && x.codigoSeguridad === q.get('cod_seguridad_ecf'));
      return d ? { rnc: d.rnc, encf: d.encf, secuenciaUtilizada: d.codigo !== 2, codigo: d.codigo === 2 ? 2 : 1, estado: ESTADO[d.codigo === 2 ? 2 : 1], mensajes: d.mensajes }
        : { rnc: q.get('rnc_emisor'), encf: q.get('encf'), secuenciaUtilizada: false, codigo: 0, estado: ESTADO[0], mensajes: [] };
    }
    if (path === 'aprobacioncomercial/api/aprobacioncomercial' && isSubmission) {
      const { mensajes } = inspect(await readXml(req), ['ACECF']);
      const ok = !mensajes.length && scenario !== 'rechazado';
      return { codigo: ok ? '01' : '02', estado: ok ? 'Aprobación Comercial Aprobada.' : 'Aprobacion Comercial Rechazada.', mensaje: mensajes.map((m) => m.valor) };
    }
    if (path === 'anulacionrangos/api/operaciones/anularrango' && isSubmission) {
      const { doc, mensajes } = inspect(await readXml(req), ['ANECF']);
      const ok = !mensajes.length && scenario !== 'rechazado';
      return { rnc: text(doc, 'RncEmisor') || text(doc, 'RNCEmisor'), codigo: ok ? '1' : '2', nombre: ok ? 'Aceptado' : 'Rechazado', mensajes: mensajes.map((m) => m.valor) };
    }
    throw new HttpError(404, `Ruta no simulada: ${req.method} ${url.pathname}`);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let status = 200, out: unknown;
    try { out = await route(req, url); } catch (e: any) {
      status = e instanceof HttpError ? e.status : 500;
      out = { error: e.message, mensajes: [{ valor: e.message, codigo: status }] };
      if (!(e instanceof HttpError)) console.error(e);
    }
    const xml = (out as any)?.xml;
    res.writeHead(status, { 'content-type': xml ? 'text/xml; charset=utf-8' : 'application/json; charset=utf-8' });
    res.end(xml ?? JSON.stringify(out));
  }

  return { handle, state: () => ({ docs, queue }) };
}

/** Starts the simulator. Use `url` as the base URL in place of https://ecf.dgii.gov.do and https://fc.dgii.gov.do. */
export async function startSimulator(opts: Options = {}): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const sim = createSimulator(opts);
  const server = createServer((req, res) => void sim.handle(req, res));
  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
