import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SignedXml } from 'xml-crypto';
import { startSimulator } from '../src/server.js';

const fx = (f: string) => readFileSync(new URL(`../../test/fixtures/${f}`, import.meta.url), 'utf8');
const key = fx('test-key.pem'), cert = fx('test-cert.pem');

/** Signs like the DGII asks: enveloped, inclusive C14N, RSA-SHA256. Drops any existing signature first. */
function sign(xml: string): string {
  const clean = xml.replace(/<Signature[\s\S]*<\/Signature>/, '');
  const sig = new SignedXml({
    privateKey: key, publicCert: cert,
    canonicalizationAlgorithm: 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  });
  sig.addReference({
    xpath: '/*', isEmptyUri: true, digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature'],
  });
  sig.computeSignature(clean, { location: { reference: '/*', action: 'append' } });
  return sig.getSignedXml();
}

let base = '', close = async () => {}, token = '';

const post = (path: string, xml: string, auth = true) => {
  const form = new FormData();
  form.append('xml', new Blob([xml], { type: 'text/xml' }), 'doc.xml');
  return fetch(base + path, { method: 'POST', body: form, headers: auth ? { authorization: `Bearer ${token}` } : {} });
};
const get = (path: string) => fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
const scenario = (s: string) => fetch(`${base}/_sim/scenario`, { method: 'POST', body: JSON.stringify({ scenario: s }) });
const ecf = (encf: string, f = 'e31-credito-fiscal.xml') => sign(fx(f).replace(/<eNCF>[^<]*<\/eNCF>/, `<eNCF>${encf}</eNCF>`));

before(async () => {
  ({ url: base, close } = await startSimulator({ polls: 1 }));
});
after(() => close());

test('autenticación: semilla firmada da token; semilla reusada o sin firma no', async () => {
  const seed = await (await fetch(`${base}/testecf/autenticacion/api/Autenticacion/Semilla`)).text();
  assert.match(seed, /<SemillaModel[\s\S]*<valor>/);
  assert.equal((await post('/testecf/autenticacion/api/Autenticacion/ValidarSemilla', seed, false)).status, 400, 'sin firma');
  const signed = sign(seed);
  const res = await post('/testecf/autenticacion/api/Autenticacion/ValidarSemilla', signed, false);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.token && body.expira && body.expedido);
  token = body.token;
  assert.equal((await post('/testecf/autenticacion/api/Autenticacion/ValidarSemilla', signed, false)).status, 400, 'reusada');
});

test('sin token: 401', async () => {
  assert.equal((await post('/testecf/recepcion/api/FacturasElectronicas', ecf('E310000000099'), false)).status, 401);
});

test('e-CF válido: trackId, En Proceso, luego Aceptado; repetir e-NCF se rechaza', async () => {
  const r = await (await post('/testecf/recepcion/api/FacturasElectronicas', ecf('E310000000001'))).json();
  assert.ok(r.trackId);
  const estado = () => get(`/testecf/consultaresultado/api/Consultas/Estado?TrackId=${r.trackId}`).then((x) => x.json());
  assert.equal((await estado()).estado, 'En Proceso');
  const fin = await estado();
  assert.equal(fin.estado, 'Aceptado');
  assert.equal(fin.secuenciaUtilizada, true);

  const again = await (await post('/testecf/recepcion/api/FacturasElectronicas', ecf('E310000000001'))).json();
  const poll = () => get(`/testecf/consultaresultado/api/Consultas/Estado?TrackId=${again.trackId}`).then((x) => x.json());
  assert.equal((await poll()).estado, 'En Proceso');
  const rej = await poll();
  assert.equal(rej.estado, 'Rechazado');
  assert.match(rej.mensajes[0].valor, /ya fue utilizado/);

  const rnc = /<RNCEmisor>([^<]*)</.exec(fx('e31-credito-fiscal.xml'))![1];
  const est = await get(`/testecf/consultaestado/api/Consultas/Estado?RncEmisor=${rnc}&NcfElectronico=E310000000001`).then((x) => x.json());
  assert.equal(est.codigo, 1);
});

test('firma alterada y XSD inválido se rechazan con el motivo', async () => {
  const tampered = ecf('E310000000002').replace(/<MontoTotal>[^<]*</, '<MontoTotal>1.00<');
  const badXsd = sign(fx('e31-credito-fiscal.xml').replace(/<eNCF>[^<]*<\/eNCF>/, '<eNCF>X</eNCF>'));
  for (const [xml, re] of [[tampered, /Firma digital inválida/], [badXsd, /eNCF/]] as const) {
    const { trackId } = await (await post('/testecf/recepcion/api/FacturasElectronicas', xml)).json();
    await get(`/testecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`);
    const r = await get(`/testecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`).then((x) => x.json());
    assert.equal(r.estado, 'Rechazado');
    assert.ok(r.mensajes.some((m: any) => re.test(m.valor)), JSON.stringify(r.mensajes));
  }
});

test('escenarios forzados: condicional, error-500, token-vencido', async () => {
  await scenario('condicional');
  const { trackId } = await (await post('/testecf/recepcion/api/FacturasElectronicas', ecf('E310000000003'))).json();
  await get(`/testecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`);
  assert.equal((await get(`/testecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`).then((x) => x.json())).codigo, 4);

  await scenario('error-500');
  assert.equal((await post('/testecf/recepcion/api/FacturasElectronicas', ecf('E310000000004'))).status, 500);

  await scenario('token-vencido');
  assert.equal((await post('/testecf/recepcion/api/FacturasElectronicas', ecf('E310000000005'))).status, 401);
  assert.equal((await get('/testecf/consultaresultado/api/Consultas/Estado?TrackId=x')).status, 401, 'el token ya no sirve');
});

test('RFCE: respuesta inmediata y consulta con código de seguridad', async () => {
  const seed = await (await fetch(`${base}/ecf/autenticacion/api/Autenticacion/Semilla`)).text();
  token = (await (await post('/ecf/autenticacion/api/Autenticacion/ValidarSemilla', sign(seed), false)).json()).token;
  const xml = sign(fx('rfce-32-consumo-menor-250k.xml'));
  const r = await (await post('/ecf/recepcionfc/api/recepcion/ecf', xml)).json();
  assert.equal(r.estado, 'Aceptado');
  const cod = /<CodigoSeguridadeCF>([^<]*)</.exec(xml)![1];
  const q = await get(`/ecf/consultarfce/api/Consultas/Consulta?RNC_Emisor=${/<RNCEmisor>([^<]*)</.exec(xml)![1]}&ENCF=${r.encf}&Cod_Seguridad_eCF=${cod}`).then((x) => x.json());
  assert.equal(q.codigo, 1);
});

test('cuadratura: ITBIS mal calculado da Aceptado Condicional; dentro de la tolerancia, Aceptado', async () => {
  const base = fx('e31-credito-fiscal.xml');
  const enviar = async (encf: string, xml: string) => {
    const { trackId } = await (await post('/ecf/recepcion/api/FacturasElectronicas', sign(xml.replace(/<eNCF>[^<]*<\/eNCF>/, `<eNCF>${encf}</eNCF>`)))).json();
    await get(`/ecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`);
    return get(`/ecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`).then((x) => x.json());
  };
  const mal = await enviar('E310000000010', base.replace('<TotalITBIS1>180.00<', '<TotalITBIS1>170.00<'));
  assert.equal(mal.estado, 'Aceptado Condicional');
  assert.ok(mal.mensajes.some((m: any) => /TotalITBIS1: declarado 170.00, calculado 180.00/.test(m.valor)), JSON.stringify(mal.mensajes));

  const linea = await enviar('E310000000011', base.replace('<MontoItem>1000.00<', '<MontoItem>990.00<'));
  assert.equal(linea.estado, 'Aceptado Condicional');
  assert.ok(linea.mensajes.some((m: any) => /Línea 1 MontoItem/.test(m.valor)));

  const casi = await enviar('E310000000012', base.replace('<TotalITBIS1>180.00<', '<TotalITBIS1>180.80<'));
  assert.equal(casi.estado, 'Aceptado', JSON.stringify(casi.mensajes));
});

test('nota de crédito: NCFModificado debe haber sido recibido antes', async () => {
  const enviar = async (encf: string, ref: string) => {
    const xml = fx('e34-nota-credito.xml').replace(/<eNCF>[^<]*<\/eNCF>/, `<eNCF>${encf}</eNCF>`).replace(/<NCFModificado>[^<]*</, `<NCFModificado>${ref}<`);
    const { trackId } = await (await post('/ecf/recepcion/api/FacturasElectronicas', sign(xml))).json();
    await get(`/ecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`);
    return get(`/ecf/consultaresultado/api/Consultas/Estado?TrackId=${trackId}`).then((x) => x.json());
  };
  const huerfana = await enviar('E340000000020', 'E310000009999');
  assert.equal(huerfana.estado, 'Rechazado');
  assert.ok(huerfana.mensajes.some((m: any) => m.codigo === 1007 && /E310000009999/.test(m.valor)), JSON.stringify(huerfana.mensajes));
  // E310000000001 was accepted in an earlier test.
  assert.equal((await enviar('E340000000021', 'E310000000001')).estado, 'Aceptado');
  // Paper NCF can't be checked: accepted.
  assert.equal((await enviar('E340000000022', 'B0100000123')).estado, 'Aceptado');
});

test('CerteCF no expone servicios auxiliares', async () => {
  assert.equal((await get('/certecf/consultatrackids/api/TrackIds/Consulta?RncEmisor=1&Encf=E31')).status, 404);
});
