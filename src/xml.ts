import { readFileSync } from 'node:fs';
import { DOMParser, type Document } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { XmlDocument, XsdValidator } from 'libxml2-wasm';

const SCHEMAS: Record<string, string> = {
  SemillaModel: 'Semilla v.1.0.xsd',
  RFCE: 'RFCE 32 v.1.0.xsd',
  ARECF: 'ARECF v1.0.xsd',
  ACECF: 'ACECF v.1.0.xsd',
  ANECF: 'ANECF v.1.0.xsd',
};
for (const t of ['31', '32', '33', '34', '41', '43', '44', '45', '46', '47']) SCHEMAS[`ECF${t}`] = `e-CF ${t} v.1.0.xsd`;

export function parse(xml: string): Document {
  const errors: string[] = [];
  const doc = new DOMParser({ onError: (level, msg) => { if (level !== 'warning') errors.push(msg); } })
    .parseFromString(xml.replace(/^﻿/, '').trim(), 'text/xml');
  if (errors.length || !doc.documentElement) throw new Error(`XML mal formado: ${errors[0] ?? 'documento vacío'}`);
  return doc;
}

export const text = (doc: Document, tag: string) => doc.getElementsByTagName(tag)[0]?.textContent?.trim() ?? '';

/** Llave del esquema: nombre de la raíz, o ECF + TipoeCF. */
export function schemaKey(doc: Document): string {
  const root = doc.documentElement!.localName ?? '';
  return root === 'ECF' ? `ECF${text(doc, 'TipoeCF')}` : root;
}

// The official DGII XSDs use PCRE syntax that libxml2 rejects, and e-CF 31 references a
// type it never defines. Fixed in memory only, same approach as RouxelDev/dgii-ecf-rd.
function prepareXsd(raw: string, key: string): string {
  let xsd = raw.replace(/^﻿/, '').replace(
    /(<(?:xs:)?pattern\b[^>]*\bvalue=)(["'])([\s\S]*?)\2/gi,
    (_m, pre: string, q: string, val: string) => `${pre}${q}${val.replace(/\(\?:/g, '(').replace(/\\-/g, '-')}${q}`,
  );
  if (key === 'ECF31' && !xsd.includes('name="IndicadorServicioTodoIncluidoType"')) {
    xsd = xsd.replace(/<\/xs:schema>/i, `<xs:simpleType name="IndicadorServicioTodoIncluidoType"><xs:restriction base="xs:integer"><xs:enumeration value="1"/></xs:restriction></xs:simpleType></xs:schema>`);
  }
  return xsd;
}

const validators = new Map<string, XsdValidator>();

/** Valida contra el XSD oficial. Devuelve la lista de errores (vacía si es válido). */
export function validateXsd(xml: string, key: string): string[] {
  const file = SCHEMAS[key];
  if (!file) return [`No hay esquema DGII para '${key}'.`];
  let v = validators.get(key);
  if (!v) {
    const raw = readFileSync(new URL(`../../schemas/${file}`, import.meta.url), 'utf8');
    v = XsdValidator.fromDoc(XmlDocument.fromString(prepareXsd(raw, key)));
    validators.set(key, v);
  }
  const doc = XmlDocument.fromString(xml.replace(/^﻿/, '').trim());
  try {
    v.validate(doc);
    return [];
  } catch (err: any) {
    const details = Array.isArray(err?.details) ? err.details.map((d: any) => String(d?.message ?? d).trim()) : [];
    return details.length ? details : [String(err?.message ?? err)];
  } finally {
    doc.dispose();
  }
}

/** Verifica la firma XMLDSig enveloped con el certificado de su propio KeyInfo. Devuelve el motivo si falla. */
export function verifySignature(xml: string, doc: Document): string | undefined {
  const sigs = doc.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature');
  if (sigs.length !== 1) return `Se esperaba 1 <Signature>, hay ${sigs.length}.`;
  if (sigs[0].parentNode !== doc.documentElement) return '<Signature> debe ser hijo directo de la raíz.';
  const b64 = text(doc, 'X509Certificate').replace(/\s+/g, '');
  if (!b64) return 'Falta <X509Certificate> en <KeyInfo>.';
  const pem = `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----`;
  try {
    const sig = new SignedXml({ publicCert: pem });
    sig.loadSignature(sigs[0] as any);
    return sig.checkSignature(xml.replace(/^﻿/, '').trim()) ? undefined : 'Firma digital inválida.';
  } catch (err: any) {
    return `Firma digital inválida: ${err?.message ?? err}`;
  }
}
