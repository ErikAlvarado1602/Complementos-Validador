// =====================================================================
//  Cliente MC Protocol (MELSEC Communication) · Frame 3E · código BINARIO · TCP
//  Compatible con MELSEC-Q (Q03UDVCPU puerto Ethernet integrado), L e iQ-R (modo Q).
//
//  En GX Works2 (PLC Parameter → Built-in Ethernet Port Setting → Open Setting):
//    Protocolo TCP · Open System "MC Protocol" · puerto (ej. 5002) · código de comunicación BINARIO
//    y marcar "Enable online change (FTP, MC Protocol)" para poder escribir con el PLC en RUN.
//
//  Uso:
//    const plc = new MC3E({ host: '192.168.3.39', port: 5002 });
//    await plc.leerPalabras('D1000', 3)  -> [n, n, n]
//    await plc.escribirPalabras('D1000', [1, 2, 3])
//    await plc.leerBits('M1000', 2)      -> [0, 1]
//    await plc.escribirBits('M1000', [1])
// =====================================================================
'use strict';
const net = require('net');

// Códigos de dispositivo (serie Q, binario). X/Y/B/W usan numeración hexadecimal.
const DISPOSITIVOS = {
  X: { codigo: 0x9C, hex: true,  bit: true  },
  Y: { codigo: 0x9D, hex: true,  bit: true  },
  M: { codigo: 0x90, hex: false, bit: true  },
  L: { codigo: 0x92, hex: false, bit: true  },
  B: { codigo: 0xA0, hex: true,  bit: true  },
  D: { codigo: 0xA8, hex: false, bit: false },
  W: { codigo: 0xB4, hex: true,  bit: false },
  R: { codigo: 0xAF, hex: false, bit: false },
};

const CMD_LEER = 0x0401, CMD_ESCRIBIR = 0x1401;
const SUB_PALABRA = 0x0000, SUB_BIT = 0x0001;

function parsearDireccion(dir) {
  const m = /^([A-Z]{1,2})([0-9A-F]+)$/i.exec(String(dir).trim());
  if (!m) throw new Error(`Dirección no válida: ${dir}`);
  const tipo = DISPOSITIVOS[m[1].toUpperCase()];
  if (!tipo) throw new Error(`Dispositivo no soportado: ${m[1]}`);
  const numero = parseInt(m[2], tipo.hex ? 16 : 10);
  if (!Number.isFinite(numero) || numero < 0 || numero > 0xFFFFFF) throw new Error(`Número fuera de rango: ${dir}`);
  return { ...tipo, letra: m[1].toUpperCase(), numero };
}

// Arma la trama 3E binaria de solicitud
function armarSolicitud(comando, subcomando, disp, puntos, datos = Buffer.alloc(0), timerMs = 2000) {
  const cuerpo = Buffer.alloc(12 + datos.length);
  cuerpo.writeUInt16LE(Math.min(0xFFFF, Math.ceil(timerMs / 250)), 0);   // monitoring timer (×250 ms)
  cuerpo.writeUInt16LE(comando, 2);
  cuerpo.writeUInt16LE(subcomando, 4);
  cuerpo.writeUIntLE(disp.numero, 6, 3);                               // número de dispositivo (3 bytes)
  cuerpo.writeUInt8(disp.codigo, 9);
  cuerpo.writeUInt16LE(puntos, 10);
  datos.copy(cuerpo, 12);
  const enc = Buffer.from([0x50, 0x00, 0x00, 0xFF, 0xFF, 0x03, 0x00, 0, 0]);   // subencabezado, red 0, PC FF, E/S 03FF, estación 0
  enc.writeUInt16LE(cuerpo.length, 7);                                          // longitud de datos
  return Buffer.concat([enc, cuerpo]);
}

// Bits: 2 puntos por byte, el primero en el nibble alto
const empacarBits = valores => {
  const b = Buffer.alloc(Math.ceil(valores.length / 2));
  valores.forEach((v, i) => { b[i >> 1] |= (v ? 1 : 0) << (i % 2 ? 0 : 4); });
  return b;
};
const desempacarBits = (buf, n) => Array.from({ length: n }, (_, i) => (buf[i >> 1] >> (i % 2 ? 0 : 4)) & 1);

class MC3E {
  constructor({ host, port, timeout = 2000 }) {
    this.host = host; this.port = port; this.timeout = timeout;
    this.socket = null; this.buffer = Buffer.alloc(0);
    this.pendiente = null;              // solicitud en curso {resolve, reject, timer}
    this.cola = Promise.resolve();      // una solicitud a la vez por conexión
  }

  conectar() {
    if (this.socket && !this.socket.destroyed && this.listo) return Promise.resolve();
    this.cerrar();
    return new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      const t = setTimeout(() => { s.destroy(); reject(new Error(`Tiempo de conexión agotado (${this.host}:${this.port})`)); }, this.timeout);
      s.setNoDelay(true);
      s.once('connect', () => { clearTimeout(t); this.listo = true; resolve(); });
      s.on('data', d => this._recibir(d));
      s.on('error', e => { clearTimeout(t); this._fallar(e); reject(e); });
      s.on('close', () => { this.listo = false; this._fallar(new Error('Conexión cerrada por el PLC')); });
      this.socket = s; this.buffer = Buffer.alloc(0);
    });
  }

  cerrar() {
    this.listo = false;
    if (this.socket) { this.socket.removeAllListeners(); this.socket.destroy(); this.socket = null; }
  }

  _fallar(err) {
    if (this.pendiente) { clearTimeout(this.pendiente.timer); this.pendiente.reject(err); this.pendiente = null; }
  }

  _recibir(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 9) {
      const largo = this.buffer.readUInt16LE(7);
      if (this.buffer.length < 9 + largo) return;
      const trama = this.buffer.subarray(0, 9 + largo);
      this.buffer = this.buffer.subarray(9 + largo);
      if (!this.pendiente) continue;
      const { resolve, reject, timer } = this.pendiente; this.pendiente = null; clearTimeout(timer);
      if (trama[0] !== 0xD0 || trama[1] !== 0x00) { reject(new Error('Respuesta con subencabezado inválido')); continue; }
      const fin = trama.readUInt16LE(9);
      if (fin !== 0) reject(new Error(`El PLC respondió con código de error 0x${fin.toString(16).toUpperCase().padStart(4, '0')}`));
      else resolve(trama.subarray(11));
    }
  }

  _enviar(trama) {
    const tarea = async () => {
      await this.conectar();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendiente = null; this.cerrar();          // conexión en estado dudoso: se reabre en la siguiente
          reject(new Error(`El PLC no respondió (${this.host}:${this.port})`));
        }, this.timeout);
        this.pendiente = { resolve, reject, timer };
        this.socket.write(trama);
      });
    };
    const p = this.cola.then(tarea, tarea);
    this.cola = p.catch(() => {});
    return p;
  }

  async leerPalabras(dir, n = 1) {
    const d = parsearDireccion(dir);
    const r = await this._enviar(armarSolicitud(CMD_LEER, SUB_PALABRA, d, n, undefined, this.timeout));
    return Array.from({ length: n }, (_, i) => r.readUInt16LE(i * 2));
  }
  async escribirPalabras(dir, valores) {
    const d = parsearDireccion(dir);
    const datos = Buffer.alloc(valores.length * 2);
    valores.forEach((v, i) => datos.writeUInt16LE(v & 0xFFFF, i * 2));
    await this._enviar(armarSolicitud(CMD_ESCRIBIR, SUB_PALABRA, d, valores.length, datos, this.timeout));
  }
  async leerBits(dir, n = 1) {
    const d = parsearDireccion(dir);
    const r = await this._enviar(armarSolicitud(CMD_LEER, SUB_BIT, d, n, undefined, this.timeout));
    return desempacarBits(r, n);
  }
  async escribirBits(dir, valores) {
    const d = parsearDireccion(dir);
    await this._enviar(armarSolicitud(CMD_ESCRIBIR, SUB_BIT, d, valores.length, empacarBits(valores), this.timeout));
  }
  // Texto ASCII en palabras consecutivas (2 caracteres por palabra, primero en el byte bajo, como $MOV de MELSEC)
  async escribirTexto(dir, texto, palabras) {
    const b = Buffer.alloc(palabras * 2, 0);
    Buffer.from(String(texto).slice(0, palabras * 2), 'latin1').copy(b);
    await this.escribirPalabras(dir, Array.from({ length: palabras }, (_, i) => b.readUInt16LE(i * 2)));
  }
}

module.exports = { MC3E, parsearDireccion, empacarBits, desempacarBits, DISPOSITIVOS };
