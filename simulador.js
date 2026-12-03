// =====================================================================
//  SIMULADOR DE PLC (MC Protocol 3E binario por TCP) — solo para pruebas
//  Simula uno o varios PLC con la lógica sugerida para la máquina:
//    · Watchdog: si el heartbeat (D1000) no cambia en N s → falla de comunicación
//    · Permiso efectivo = permiso (M1000) Y heartbeat OK
//    · Al presionar ARRANQUE con permiso efectivo → acuse (M1001) y cuenta de ciclos (D1020)
//    · Si el permiso se apaga → el acuse se apaga
//  También simula ESP32 con 6 relés (HTTP), con botón de ENTRADA DE FIN DE CARGA.
//  Página de control: http://localhost:8090
//  Uso:  node simulador.js
// =====================================================================
'use strict';
const net = require('net');
const http = require('http');
const path = require('path');
const { parsearDireccion, empacarBits, desempacarBits, DISPOSITIVOS } = require('./mc3e');

const cfg = require(path.join(__dirname, 'config.json'));
const DIR = cfg.direcciones;
const WATCHDOG_MS = (cfg.simulador.segundos_watchdog || 5) * 1000;
const BITS_FALLA = 'M1010', BIT_EFECTIVO = 'M1011';

// ---------- Memoria de un PLC ----------
class PLC {
  constructor(maquina, puerto) {
    this.maquina = maquina; this.puerto = puerto;
    this.mem = {};                                       // código de dispositivo -> Uint16Array
    for (const t of Object.values(DISPOSITIVOS)) this.mem[t.codigo] = new Uint16Array(t.bit ? 8192 : 12288);
    this.hbUltimo = null; this.hbCambio = 0;
    this.auto = false; this.autoDesde = 0;
    this.enCicloHasta = 0;
    this.mensaje = 'Esperando al servicio puente…';
    this.desconectado = false; this.clientes = new Set();
    this.solicitudes = 0;
  }
  get(dir) { const d = parsearDireccion(dir); return this.mem[d.codigo][d.numero]; }
  set(dir, v) { const d = parsearDireccion(dir); this.mem[d.codigo][d.numero] = v; }
  texto(dir, palabras) {
    const d = parsearDireccion(dir), b = Buffer.alloc(palabras * 2);
    for (let i = 0; i < palabras; i++) b.writeUInt16LE(this.mem[d.codigo][d.numero + i], i * 2);
    return b.toString('latin1').replace(/\0+$/, '');
  }

  // "Programa" del PLC, cada 100 ms
  escanear() {
    const ahora = Date.now();
    const hb = this.get(DIR.heartbeat);
    if (hb !== this.hbUltimo) { this.hbUltimo = hb; this.hbCambio = ahora; }
    const hbOk = this.hbCambio > 0 && ahora - this.hbCambio < WATCHDOG_MS && this.solicitudes > 0;
    this.set(BITS_FALLA, hbOk ? 0 : 1);
    const efectivo = this.get(DIR.permiso) && hbOk ? 1 : 0;
    if (efectivo && !this.get(BIT_EFECTIVO)) this.autoDesde = ahora;
    this.set(BIT_EFECTIVO, efectivo);
    if (!this.get(DIR.permiso)) this.set(DIR.acuse, 0);                      // handshake: sin permiso no hay acuse
    if (this.auto && efectivo && !this.get(DIR.acuse) && ahora - this.autoDesde > 3000) this.arrancar('auto');
    const enCiclo = ahora < this.enCicloHasta ? 1 : 0;
    // en automático, al terminar el ciclo se reporta fin de carga
    if (this.auto && DIR.fin_carga && this.get('D1021') && !enCiclo) this.finCarga('auto');
    this.set('D1021', enCiclo);
  }

  arrancar(origen = 'botón') {
    if (!this.get(BIT_EFECTIVO)) {
      this.mensaje = this.get(BITS_FALLA) ? '⛔ Arranque BLOQUEADO: sin comunicación con el sistema (watchdog)'
                                          : '⛔ Arranque BLOQUEADO: no hay permiso del sistema';
      return false;
    }
    this.set(DIR.acuse, 1);
    this.set('D1020', (this.get('D1020') + 1) & 0xFFFF);
    this.enCicloHasta = Date.now() + 10000;
    this.mensaje = `✅ Arranque (${origen}) con orden ${this.orden()} · hule ${this.texto(DIR.hule, DIR.hule_palabras)}`;
    return true;
  }
  finCarga(origen = 'botón') {
    if (!DIR.fin_carga) return;
    this.set(DIR.fin_carga, 1);                                   // SET; el sistema la apaga al procesarla
    this.enCicloHasta = 0;
    this.mensaje = `⏹ Fin de carga (${origen}): esperando que el sistema regrese la máquina a espera…`;
  }
  orden() { const d = parsearDireccion(DIR.orden); return this.mem[d.codigo][d.numero] + this.mem[d.codigo][d.numero + 1] * 65536; }

  estado() {
    return { maquina: this.maquina, puerto: this.puerto, desconectado: this.desconectado, clientes: this.clientes.size,
      heartbeat: this.get(DIR.heartbeat), watchdog_falla: !!this.get(BITS_FALLA), permiso: !!this.get(DIR.permiso),
      permiso_efectivo: !!this.get(BIT_EFECTIVO), acuse: !!this.get(DIR.acuse), orden: this.orden(),
      hule: this.texto(DIR.hule, DIR.hule_palabras), ciclos: this.get('D1020'), en_ciclo: !!this.get('D1021'),
      fin_carga: DIR.fin_carga ? !!this.get(DIR.fin_carga) : null,
      auto: this.auto, mensaje: this.mensaje, solicitudes: this.solicitudes };
  }

  // ---------- Servidor MC Protocol 3E binario ----------
  procesar(trama) {
    const ruta = trama.subarray(2, 7);                                 // red, PC, E/S, estación (se devuelven igual)
    const responder = (fin, datos = Buffer.alloc(0)) => {
      const r = Buffer.alloc(11 + datos.length);
      r[0] = 0xD0; r[1] = 0x00; ruta.copy(r, 2);
      r.writeUInt16LE(2 + datos.length, 7); r.writeUInt16LE(fin, 9); datos.copy(r, 11);
      return r;
    };
    if (trama[0] !== 0x50 || trama[1] !== 0x00 || trama.length < 21) return responder(0xC05C);
    const cmd = trama.readUInt16LE(11), sub = trama.readUInt16LE(13);
    const num = trama.readUIntLE(15, 3), codigo = trama[18], n = trama.readUInt16LE(19);
    const mem = this.mem[codigo];
    if (!mem) return responder(0xC056);                                  // dispositivo no soportado
    if (n < 1 || num + n > mem.length) return responder(0xC051);         // fuera de rango
    this.solicitudes++;
    if (cmd === 0x0401 && sub === 0x0000) {                              // leer palabras
      const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeUInt16LE(mem[num + i], i * 2);
      return responder(0, b);
    }
    if (cmd === 0x0401 && sub === 0x0001) {                              // leer bits
      return responder(0, empacarBits(Array.from(mem.subarray(num, num + n))));
    }
    if (cmd === 0x1401 && sub === 0x0000) {                              // escribir palabras
      for (let i = 0; i < n; i++) mem[num + i] = trama.readUInt16LE(21 + i * 2);
      return responder(0);
    }
    if (cmd === 0x1401 && sub === 0x0001) {                              // escribir bits
      desempacarBits(trama.subarray(21), n).forEach((v, i) => { mem[num + i] = v; });
      return responder(0);
    }
    return responder(0xC059);                                            // comando no soportado
  }

  iniciar() {
    this.server = net.createServer(sock => {
      if (this.desconectado) return sock.destroy();
      this.clientes.add(sock);
      let buf = Buffer.alloc(0);
      sock.on('data', d => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 9) {
          const largo = buf.readUInt16LE(7);
          if (buf.length < 9 + largo) break;
          const t = buf.subarray(0, 9 + largo); buf = buf.subarray(9 + largo);
          if (!this.desconectado) sock.write(this.procesar(t));
        }
      });
      const fin = () => this.clientes.delete(sock);
      sock.on('close', fin); sock.on('error', fin);
    });
    this.server.listen(this.puerto, '0.0.0.0', () =>
      console.log(`  PLC simulado ${this.maquina.padEnd(10)} → MC Protocol en puerto ${this.puerto}`));
    setInterval(() => this.escanear(), 100);
  }

  cortarRed(si) {
    this.desconectado = si;
    if (si) { for (const s of this.clientes) s.destroy(); this.mensaje = '🔌 Red desconectada (simulación)'; }
    else this.mensaje = 'Red conectada';
  }
}

// ---------- ESP32 simulado (misma API HTTP que el firmware autorizacion_rele.ino) ----------
class ESP32Sim {
  constructor(maquina, puerto) {
    this.maquina = maquina; this.puerto = puerto;
    this.reles = [0, 0, 0, 0, 0, 0]; this.canal = 1;
    this.autorizado = false; this.finPendiente = false; this.orden = 0; this.hule = '';
    this.cargas = 0; this.inicio = Date.now(); this.desconectado = false;
    this.evento = 'Encendido: relés apagados';
  }
  autorizar(si) { this.autorizado = si; this.reles = this.reles.map(() => si ? 1 : 0); }   // TODAS las salidas
  estado() {
    return { ok: true, maquina: this.maquina, version: 'sim-1.0', autorizado: this.autorizado, fin_carga: this.finPendiente,
      orden: this.orden, hule: this.hule, rele_autorizacion: this.canal, reles: [...this.reles], entrada_fin: false,
      cargas: this.cargas, rssi: -58, uptime_s: Math.floor((Date.now() - this.inicio) / 1000), evento: this.evento };
  }
  finCarga() {                                       // la entrada física
    if (this.autorizado) { this.autorizar(false); this.finPendiente = true; this.cargas++; this.evento = 'Fin de carga: salidas apagadas, esperando al sistema'; }
    else this.evento = 'Entrada de fin de carga activada sin autorización (ignorada)';
  }
  reiniciar() {                                      // simula corte de energía / reinicio
    this.reles = [0, 0, 0, 0, 0, 0]; this.autorizado = false; this.finPendiente = false;
    this.orden = 0; this.hule = ''; this.inicio = Date.now(); this.evento = 'Encendido: relés apagados';
  }
  iniciar() {
    http.createServer((req, res) => {
      if (this.desconectado) return req.socket.destroy();
      let cuerpo = '';
      req.on('data', d => cuerpo += d);
      req.on('end', () => {
        const u = new URL(req.url, 'http://x'), arg = new URLSearchParams(cuerpo);
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.method === 'GET' && u.pathname === '/estado') return json(200, this.estado());
        if (req.method !== 'POST' || !['/autorizar', '/revocar', '/ack_fin'].includes(u.pathname)) return json(404, { ok: false, error: 'ruta no existe' });
        if (req.headers['x-token'] !== (cfg.esp32 || {}).token) return json(401, { ok: false, error: 'token invalido' });
        if (u.pathname === '/autorizar') {
          if (this.finPendiente) return json(409, { ok: false, error: 'fin de carga pendiente de confirmar' });
          this.orden = +arg.get('orden') || 0; this.hule = (arg.get('hule') || '').slice(0, 20);
          this.autorizar(true); this.evento = `Autorizado: TODAS las salidas activas · orden ${this.orden}, hule ${this.hule}`;
        }
        if (u.pathname === '/revocar' && (this.autorizado || this.reles.some(Number))) { this.autorizar(false); this.evento = 'Proceso liberado: todas las salidas apagadas'; }
        if (u.pathname === '/ack_fin') { this.finPendiente = false; this.orden = 0; this.hule = ''; this.evento = 'Fin de carga registrado en el sistema'; }
        json(200, this.estado());
      });
    }).listen(this.puerto, '0.0.0.0', () =>
      console.log(`  ESP32 simulado ${this.maquina.padEnd(10)} → HTTP en puerto ${this.puerto}`));
  }
}

const plcs = cfg.simulador.plcs.map(p => new PLC(p.maquina, p.puerto));
const esps = (cfg.simulador.esp32 || []).map(e => new ESP32Sim(e.maquina, e.puerto));
console.log('Simulador de PLC Mitsubishi (MC Protocol 3E binario) y de ESP32 con relés');
plcs.forEach(p => p.iniciar());
esps.forEach(e => e.iniciar());

// ---------- Página de control ----------
const PAGINA = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Simulador de PLC</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;background:#0f1419;color:#e6edf3;font-family:"Segoe UI",system-ui,sans-serif;padding:18px}
h1{font-size:20px;margin:0 0 4px} .sub{color:#8b98a5;font-size:13px;margin-bottom:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
.card{background:#171e26;border:1px solid #2a3542;border-radius:10px;padding:14px}
.card h2{margin:0 0 10px;font-size:18px;display:flex;justify-content:space-between}
.card h2 small{font-size:12px;color:#8b98a5;font-weight:400}
.sen{display:grid;grid-template-columns:1fr auto;gap:5px 10px;font-size:13px}
.sen span:nth-child(odd){color:#8b98a5}
.led{display:inline-block;width:12px;height:12px;border-radius:50%;background:#3a4554;vertical-align:-1px;margin-right:6px}
.led.on{background:#3fd17f;box-shadow:0 0 8px #3fd17f}.led.err{background:#ff6b63;box-shadow:0 0 8px #ff6b63}
.mono{font-family:Consolas,monospace}
.msg{margin:10px 0;padding:8px;border-radius:6px;background:#1e2731;font-size:13px;min-height:18px}
.row{display:flex;gap:8px;flex-wrap:wrap}
button{background:#1e2731;border:1px solid #2a3542;color:#e6edf3;border-radius:6px;padding:8px 12px;cursor:pointer;font:inherit;font-size:13px}
button.go{background:#2ea86b;border-color:#2ea86b;color:#04111f;font-weight:700;flex:1}
button:hover{filter:brightness(1.15)}
</style></head><body>
<h1>🧪 Simulador de PLC — Validador de Surtido</h1>
<div class="sub">Cada tarjeta es un PLC Q03UDV simulado. Señales: heartbeat ${DIR.heartbeat}, permiso ${DIR.permiso}, acuse ${DIR.acuse}, orden ${DIR.orden}, hule ${DIR.hule}.</div>
<h2 style="font-size:16px;margin:18px 0 10px;color:#8b98a5">ESP32 con relés (todas las salidas activas hasta liberar la máquina en el sistema)</h2>
<div class="grid" id="e"></div>
<h2 style="font-size:16px;margin:22px 0 10px;color:#8b98a5">PLC Mitsubishi</h2>
<div class="grid" id="g"></div>
<script>
const L=(on,err)=>'<i class="led '+(err?'err':on?'on':'')+'"></i>';
async function post(u){await fetch(u,{method:'POST'});cargar();}
async function cargar(){
  const d=await (await fetch('/estado')).json();
  document.getElementById('g').innerHTML=d.map(p=>\`<div class="card">
   <h2>\${p.maquina}<small>puerto \${p.puerto} · \${p.clientes} conexión(es)</small></h2>
   <div class="sen">
     <span>Heartbeat (${DIR.heartbeat})</span><span class="mono">\${L(!p.watchdog_falla,p.watchdog_falla)}\${p.heartbeat}</span>
     <span>Permiso del sistema (${DIR.permiso})</span><span>\${L(p.permiso)}\${p.permiso?'ON':'OFF'}</span>
     <span>Permiso efectivo (M1011)</span><span>\${L(p.permiso_efectivo)}\${p.permiso_efectivo?'HABILITADO':'BLOQUEADO'}</span>
     <span>Acuse / arrancó (${DIR.acuse})</span><span>\${L(p.acuse)}\${p.acuse?'ON':'OFF'}</span>
     <span>Orden (${DIR.orden})</span><span class="mono">\${p.orden||'—'}</span>
     <span>Hule (${DIR.hule})</span><span class="mono">\${p.hule||'—'}</span>
     <span>Ciclos (D1020)</span><span class="mono">\${p.ciclos}\${p.en_ciclo?' · en ciclo':''}</span>
     <span>Fin de carga (${DIR.fin_carga || '—'})</span><span>\${L(p.fin_carga)}\${p.fin_carga?'ON (esperando sistema)':'OFF'}</span>
   </div>
   <div class="msg">\${p.mensaje}</div>
   <div class="row">
     <button class="go" onclick="post('/arranque?m=\${p.maquina}')">▶ ARRANQUE</button>
     <button onclick="post('/fin?m=\${p.maquina}')">⏹ Fin de carga</button>
     <button onclick="post('/auto?m=\${p.maquina}')">\${p.auto?'⏸ Auto: SÍ':'Auto: NO'}</button>
     <button onclick="post('/red?m=\${p.maquina}')">\${p.desconectado?'🔌 Reconectar red':'✂ Cortar red'}</button>
   </div></div>\`).join('');
}
async function cargarEsp(){
  const d=await (await fetch('/estado_esp32')).json();
  document.getElementById('e').innerHTML=d.map(p=>\`<div class="card">
   <h2>\${p.maquina}<small>ESP32 · puerto \${p.puerto}\${p.desconectado?' · SIN RED':''}</small></h2>
   <div class="sen">
     <span>Autorizado</span><span>\${L(p.autorizado)}\${p.autorizado?'SÍ':'NO'}</span>
     <span>Relés 1-6</span><span class="mono">\${p.reles.map((r,i)=>L(r)+(i+1)).join(' ')}</span>
     <span>Orden / hule</span><span class="mono">\${p.orden||'—'} · \${p.hule||'—'}</span>
     <span>Fin de carga sin confirmar</span><span>\${L(p.fin_carga)}\${p.fin_carga?'SÍ':'NO'}</span>
     <span>Cargas (desde encendido)</span><span class="mono">\${p.cargas}</span>
   </div>
   <div class="msg">\${p.evento}</div>
   <div class="row">
     <button class="go" onclick="post('/esp/fin?m=\${p.maquina}')">⏹ Entrada fin de carga (opcional)</button>
     <button onclick="post('/esp/reinicio?m=\${p.maquina}')">⟲ Reiniciar ESP32</button>
     <button onclick="post('/esp/red?m=\${p.maquina}')">\${p.desconectado?'🔌 Reconectar':'✂ Cortar red'}</button>
   </div></div>\`).join('');
}
cargar(); cargarEsp(); setInterval(()=>{cargar();cargarEsp();},500);
</script></body></html>`;

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const plc = plcs.find(p => p.maquina === u.searchParams.get('m'));
  if (req.method === 'GET' && u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGINA); }
  if (req.method === 'GET' && u.pathname === '/estado') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(plcs.map(p => p.estado()))); }
  if (req.method === 'GET' && u.pathname === '/estado_esp32') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(esps.map(e => ({ ...e.estado(), puerto: e.puerto, desconectado: e.desconectado })))); }
  const esp = esps.find(e => e.maquina === u.searchParams.get('m'));
  if (req.method === 'POST' && esp && u.pathname.startsWith('/esp/')) {
    if (u.pathname === '/esp/fin') esp.finCarga();
    if (u.pathname === '/esp/reinicio') esp.reiniciar();
    if (u.pathname === '/esp/red') esp.desconectado = !esp.desconectado;
    res.writeHead(204); return res.end();
  }
  if (req.method === 'POST' && plc) {
    if (u.pathname === '/arranque') plc.arrancar();
    if (u.pathname === '/auto') plc.auto = !plc.auto;
    if (u.pathname === '/fin') plc.finCarga();
    if (u.pathname === '/red') plc.cortarRed(!plc.desconectado);
    res.writeHead(204); return res.end();
  }
  res.writeHead(404); res.end();
}).listen(cfg.simulador.http_puerto, () => console.log(`\nPágina de control: http://localhost:${cfg.simulador.http_puerto}\n`));
