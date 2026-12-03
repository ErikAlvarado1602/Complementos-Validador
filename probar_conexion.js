// Prueba de SOLO LECTURA contra un PLC real (no escribe nada).
// Uso:  node probar_conexion.js 192.168.3.39 5002 D1000 M1000
'use strict';
const { MC3E } = require('./mc3e');
const [host, port, ...dirs] = process.argv.slice(2);
if (!host || !port) { console.log('Uso: node probar_conexion.js <ip> <puerto> [D1000 M1000 ...]'); process.exit(1); }
(async () => {
  const plc = new MC3E({ host, port: +port, timeout: 3000 });
  try {
    for (const d of dirs.length ? dirs : ['D1000', 'M1000']) {
      const esBit = /^[XYMLB]/i.test(d);
      const v = esBit ? await plc.leerBits(d, 1) : await plc.leerPalabras(d, 1);
      console.log(`✓ ${d} = ${v[0]}`);
    }
    console.log(`\nComunicación OK con ${host}:${port} (MC Protocol 3E binario).`);
  } catch (e) {
    console.log(`✕ ${e.message}`);
    console.log('Revisa: IP/puerto, cable/red, que el PLC tenga una conexión "MC Protocol" en Open Setting con código BINARIO.');
  } finally { plc.cerrar(); }
})();
