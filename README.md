# dgii-ecf-sim

[![npm](https://img.shields.io/npm/v/@saintsluis/dgii-ecf-sim)](https://www.npmjs.com/package/@saintsluis/dgii-ecf-sim)

Simulador local de los servicios de **Facturación Electrónica (e-CF) de la DGII** de República Dominicana.

Prueba tu integración en tu máquina o en CI sin certificado INDOTEL, sin usuario de TesteCF y sin internet. Además puedes forzar a voluntad lo que en TesteCF no se puede: un rechazo, un "Aceptado Condicional", un error 500, un token vencido o una respuesta lenta.

```bash
npx @saintsluis/dgii-ecf-sim
```

```
Simulador DGII e-CF escuchando en http://127.0.0.1:4100

Cambia en tu cliente:
  https://ecf.dgii.gov.do  ->  http://127.0.0.1:4100
  https://fc.dgii.gov.do   ->  http://127.0.0.1:4100
```

O con Docker, si tu equipo no usa Node (.NET, PHP, Python…):

```bash
docker run --rm -p 4100:4100 ghcr.io/saintsluis/dgii-ecf-sim
```

Las rutas son las mismas de la DGII, así que solo cambias la URL base.

> Las respuestas no tienen validez fiscal. Este proyecto no está afiliado a la DGII.

## Qué revisa de verdad

No es un mock que dice "sí" a todo. Cada documento pasa por lo mismo que en la DGII:

- **XSD oficial**: valida contra el esquema que corresponde (e-CF 31 a 47, RFCE, ACECF, ANECF y Semilla).
- **Firma XMLDSig**: verifica la firma enveloped con el certificado de su `KeyInfo`. Si alteras un solo byte después de firmar, se rechaza.
- **Semilla**: solo acepta semillas que emitió, firmadas, sin vencer y una sola vez.
- **Token**: los servicios exigen `Authorization: Bearer`, y el token vence.
- **Secuencia**: un e-NCF ya aceptado se rechaza si lo reenvías.
- **Cuadratura de montos e ITBIS**: revisa que cada `MontoItem` sea precio × cantidad − descuento + recargo, que los montos gravados y exentos sumen las líneas, que `TotalITBIS1/2/3` sea el monto gravado por la tasa y que `MontoTotal` cuadre. Usa la tolerancia oficial (±1 por línea y, en totales, tantas unidades como líneas tenga el detalle). Igual que la DGII, si no cuadra la factura sale **Aceptado Condicional** con el detalle del descuadre; no se rechaza. Ver [reglas](#de-dónde-salen-las-reglas).
- **Notas de crédito y débito (33 y 34)**: exigen `NCFModificado` y `CodigoModificacion` 1, 2 o 3, y el e-NCF modificado tiene que haber llegado antes al simulador sin rechazo (del mismo RNC, o del `RNCOtroContribuyente`). Si no, se rechazan, como en la DGII. Los NCF en papel (B01…) se aceptan sin revisar porque el simulador no los conoce.
- **CerteCF**: igual que la DGII, no expone ConsultaEstado, ConsultaTrackIds, ConsultaDirectorio ni AnulacionRangos (devuelve 404).

El certificado no se compara contra la lista de INDOTEL: sirve uno autofirmado.

## Servicios

Ambientes: `/testecf`, `/certecf` y `/ecf`.

| Servicio | Ruta |
|---|---|
| Semilla | `GET /{amb}/autenticacion/api/Autenticacion/Semilla` |
| Validar semilla | `POST /{amb}/autenticacion/api/Autenticacion/ValidarSemilla` |
| Recepción e-CF | `POST /{amb}/recepcion/api/FacturasElectronicas` |
| Recepción RFCE (< RD$250k) | `POST /{amb}/recepcionfc/api/recepcion/ecf` |
| Consulta resultado | `GET /{amb}/consultaresultado/api/Consultas/Estado?TrackId=` |
| Consulta estado | `GET /{amb}/consultaestado/api/Consultas/Estado?RncEmisor=&NcfElectronico=` |
| Consulta TrackIds | `GET /{amb}/consultatrackids/api/TrackIds/Consulta?RncEmisor=&Encf=` |
| Consulta RFCE | `GET /{amb}/consultarfce/api/Consultas/Consulta?RNC_Emisor=&ENCF=&Cod_Seguridad_eCF=` |
| Aprobación comercial | `POST /{amb}/aprobacioncomercial/api/AprobacionComercial` |
| Anulación de rangos | `POST /{amb}/anulacionrangos/api/Operaciones/AnularRango` |

Los envíos van como `multipart/form-data` con el campo `xml`, igual que en la DGII.

Un e-CF responde `"En Proceso"` la primera vez que consultas su TrackId y el resultado en la siguiente (cámbialo con `--polls`). Así pruebas que tu sistema reintenta la consulta.

## Forzar escenarios

El próximo envío (recepción, RFCE, aprobación o anulación) toma el escenario que pongas en la cola:

```bash
curl -X POST localhost:4100/_sim/scenario -d '{"scenario":"rechazado"}'
curl -X POST localhost:4100/_sim/scenario -d '{"scenario":"error-500","count":3}'
```

| Escenario | Qué pasa |
|---|---|
| `aceptado` | Lo normal, si el XML y la firma están bien |
| `rechazado` | Rechazado aunque el documento esté bien |
| `condicional` | Aceptado Condicional (código 4) |
| `error-500` | HTTP 500 |
| `lento` | Responde después de `--slow-ms` (30 s): prueba tus timeouts |
| `token-vencido` | HTTP 401 e invalida todos los tokens |

Otros controles: `GET /_sim/documents` lista lo recibido y `POST /_sim/reset` borra todo.

## En tus pruebas

```ts
import { startSimulator } from '@saintsluis/dgii-ecf-sim';

const sim = await startSimulator();   // puerto libre al azar
// ...apunta tu cliente a sim.url y prueba
await sim.close();
```

### Con el SDK `dgii-ecf`

Probado con [`dgii-ecf`](https://www.npmjs.com/package/dgii-ecf) 1.11.0 sin tocar el SDK: autenticación, envío de e-CF y RFCE, consultas, aprobación comercial, anulación y errores. Solo hay que redirigir sus peticiones:

```ts
import { ECF, ENVIRONMENT, restClient } from 'dgii-ecf';
import { startSimulator } from '@saintsluis/dgii-ecf-sim';

const sim = await startSimulator();
restClient.interceptors.request.use((c) => ({ ...c, baseURL: sim.url }));

const ecf = new ECF({ key, cert }, ENVIRONMENT.DEV);
await ecf.authenticate();
```

## Opciones

```
-p, --port <n>       Puerto (4100)
    --host <ip>      Interfaz (127.0.0.1; usa 0.0.0.0 en Docker)
    --polls <n>      Veces que responde "En Proceso" antes del resultado (1)
    --seed-ttl <s>   Vida de la semilla en segundos (120)
    --token-ttl <s>  Vida del token en segundos (3600)
    --slow-ms <ms>   Demora del escenario "lento" (30000)
```

## Lo que todavía no hace

- La forma de las respuestas sale de SDKs públicos y de la documentación de la DGII. Los **códigos de los mensajes de rechazo son del simulador** (1001 XSD, 1002 firma, 1003 secuencia usada, 1006 cuadratura, 1007 referencia de nota de crédito o débito…), no el catálogo de la DGII.
- La cuadratura se salta cuando cambia la base del cálculo y no puede revisarse sin riesgo de falsas alarmas: descuentos o recargos globales, precios con ITBIS incluido (`IndicadorMontoGravado=1`), Norma 10-07 o impuestos adicionales (ISC). Tampoco revisa que el RNC exista.
- Falta: consulta de directorio, el lado receptor B2B (`/fe/recepcion`, ARECF) y el set de pruebas de certificación.

Si ves una respuesta que no coincide con la DGII real, abre un issue con lo que respondió la DGII.

## De dónde salen las reglas

Las reglas de cuadratura salen de dos documentos oficiales de la DGII:

- [Formato Comprobante Fiscal Electrónico (e-CF) v1.0](https://dgii.gov.do/cicloContribuyente/facturacion/comprobantesFiscalesElectronicosE-CF/Documentacin%20sobre%20eCF/Formatos%20XML/Formato%20Comprobante%20Fiscal%20Electr%C3%B3nico%20(e-CF)%20v1.0.pdf), secciones Totales y Detalle: `MontoItem`, `MontoGravadoI1/2/3`, `MontoExento`, `TotalITBIS1/2/3`, `TotalITBIS` y `MontoTotal`.
- [Informe Técnico e-CF v1.0](https://dgii.gov.do/cicloContribuyente/facturacion/comprobantesFiscalesElectronicosE-CF/Documentacin%20sobre%20eCF/Informe%20y%20Descripci%C3%B3n%20T%C3%A9cnica/Informe%20T%C3%A9cnico%20e-CF%20v1.0.pdf), §12 "Regla de tolerancia. Cuadratura" y §13 "Regla de redondeo".

Si una regla del simulador no coincide con lo que hace la DGII real, es un bug: abre un issue.

## Créditos

Los XSD oficiales, los XML de ejemplo y la corrección de los XSD para libxml2 vienen de [RouxelDev/dgii-ecf-rd](https://github.com/RouxelDev/dgii-ecf-rd) (MIT). Ver [NOTICE](NOTICE).

## Licencia

MIT
