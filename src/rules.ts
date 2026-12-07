import type { Document, Element } from '@xmldom/xmldom';

// Cuadratura checks from the DGII's own documents:
// - "Formato Comprobante Fiscal Electrónico (e-CF) v1.0", sección Totales y Detalle.
// - "Informe Técnico e-CF v1.0", §12 Regla de tolerancia: ±1 per detail line, and a global
//   tolerance equal to the number of detail lines. Beyond it the e-CF is "aceptado condicional",
//   not rejected.
// Only checks that cannot misfire are run: anything that changes the base (global discounts or
// surcharges, prices with ITBIS included, Norma 10-07, additional taxes) skips the affected rule.

const num = (el: Element | Document | undefined, tag: string): number | undefined => {
  const t = el?.getElementsByTagName(tag)[0]?.textContent?.trim();
  return t ? Number(t) : undefined;
};
const fmt = (n: number) => n.toFixed(2);

export function cuadratura(doc: Document): string[] {
  const out: string[] = [];
  const items = Array.from(doc.getElementsByTagName('Item'));
  const totales = doc.getElementsByTagName('Totales')[0];
  if (!totales || !items.length) return out;
  const global = items.length;
  const check = (label: string, declared: number | undefined, expected: number, tol: number) => {
    if (declared === undefined) return;
    if (Math.abs(declared - expected) > tol + 1e-9) {
      out.push(`${label}: declarado ${fmt(declared)}, calculado ${fmt(expected)} (tolerancia ±${tol}).`);
    }
  };

  // Detail: MontoItem = Precio * Cantidad - Descuento + Recargo (±1 per line).
  const byIndicador: Record<string, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const it of items) {
    const linea = num(it, 'NumeroLinea'), monto = num(it, 'MontoItem') ?? 0;
    const precio = num(it, 'PrecioUnitarioItem'), cant = num(it, 'CantidadItem');
    if (precio !== undefined && cant !== undefined) {
      check(`Línea ${linea} MontoItem`, monto, precio * cant - (num(it, 'DescuentoMonto') ?? 0) + (num(it, 'RecargoMonto') ?? 0), 1);
    }
    const ind = it.getElementsByTagName('IndicadorFacturacion')[0]?.textContent?.trim() ?? '';
    if (ind in byIndicador) byIndicador[ind] += monto;
  }

  const has = (tag: string) => doc.getElementsByTagName(tag).length > 0;
  const baseChanged = has('DescuentosORecargos') || num(doc, 'IndicadorMontoGravado') === 1 || has('IndicadorNorma1007');
  const g = [1, 2, 3].map((n) => num(totales, `MontoGravadoI${n}`));

  if (!baseChanged) {
    g.forEach((v, i) => check(`MontoGravadoI${i + 1}`, v, byIndicador[i + 1], global));
    check('MontoExento', num(totales, 'MontoExento'), byIndicador[4], global);
  }
  check('MontoGravadoTotal', num(totales, 'MontoGravadoTotal'), g.reduce<number>((a, v) => a + (v ?? 0), 0), global);

  // TotalITBISn = MontoGravadoIn * tasa. ISC codes 006-039 join the ITBIS base, so skip when there are additional taxes.
  const itbis = [1, 2, 3].map((n) => num(totales, `TotalITBIS${n}`));
  if (!has('ImpuestoAdicional')) {
    [1, 2, 3].forEach((n, i) => {
      const tasa = num(totales, `ITBIS${n}`);
      if (g[i] !== undefined && tasa !== undefined) check(`TotalITBIS${n}`, itbis[i], (g[i]! * tasa) / 100, global);
    });
  }
  check('TotalITBIS', num(totales, 'TotalITBIS'), itbis.reduce<number>((a, v) => a + (v ?? 0), 0), global);

  check('MontoTotal', num(totales, 'MontoTotal'),
    (num(totales, 'MontoGravadoTotal') ?? 0) + (num(totales, 'MontoExento') ?? 0) + (num(totales, 'TotalITBIS') ?? 0) + (num(totales, 'MontoImpuestoAdicional') ?? 0),
    global);
  return out;
}
