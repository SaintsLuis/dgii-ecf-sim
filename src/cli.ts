#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startSimulator, SCENARIOS } from './server.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', short: 'p', default: '4100' },
    host: { type: 'string', default: '127.0.0.1' },
    polls: { type: 'string', default: '1' },
    'seed-ttl': { type: 'string', default: '120' },
    'token-ttl': { type: 'string', default: '3600' },
    'slow-ms': { type: 'string', default: '30000' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(`dgii-ecf-sim: simulador local de la Facturación Electrónica de la DGII

Uso: dgii-ecf-sim [opciones]

  -p, --port <n>       Puerto (4100)
      --host <ip>      Interfaz (127.0.0.1; usa 0.0.0.0 en Docker)
      --polls <n>      Veces que ConsultaResultado responde "En Proceso" antes del resultado (1)
      --seed-ttl <s>   Vida de la semilla en segundos (120)
      --token-ttl <s>  Vida del token en segundos (3600)
      --slow-ms <ms>   Demora del escenario "lento" (30000)

Forzar el resultado del próximo envío:
  curl -X POST localhost:4100/_sim/scenario -d '{"scenario":"rechazado"}'
  Escenarios: ${SCENARIOS.join(', ')}`);
  process.exit(0);
}

const { url } = await startSimulator({
  port: Number(values.port), host: values.host, polls: Number(values.polls), seedTtl: Number(values['seed-ttl']),
  tokenTtl: Number(values['token-ttl']), slowMs: Number(values['slow-ms']),
});
const local = ['127.0.0.1', 'localhost', '::1'].includes(values.host!);
const port = new URL(url).port;
console.log(`Simulador DGII e-CF escuchando en ${local ? url : `${values.host}:${port}`}${local ? '' : `
(En Docker, desde tu máquina usa http://localhost:<puerto que publicaste con -p>; con -p ${port}:${port} es http://localhost:${port})`}

Cambia en tu cliente:
  https://ecf.dgii.gov.do  ->  ${url}
  https://fc.dgii.gov.do   ->  ${url}

Ambientes: /testecf, /certecf, /ecf    Ver documentos recibidos: ${url}/_sim/documents
Las respuestas no tienen validez fiscal.`);
