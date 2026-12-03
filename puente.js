// =====================================================================
//  SERVICIO PUENTE  Validador de Surtido  ⇄  controles de máquina
//    · ESP32 con relevadores (HTTP en Wi-Fi)        → ver atenderESP32()
//    · PLC Mitsubishi (MC Protocol 3E por Ethernet) → ver atenderMaquina()
//
//  ESP32 (uno por máquina), cada ciclo (1 s):
//    1. Lee /estado. Si el ESP32 reporta FIN DE CARGA (entrada física, opcional) y la
//       autorización de esa orden sigue abierta → la máquina regresa a espera.
//       Siempre se confirma al ESP32 con /ack_fin.
//    2. Permiso PENDIENTE → /autorizar: se activan TODAS las salidas y se quedan activas → CONFIRMADO.
//    3. Si el sistema cree que hay proceso activo pero las salidas están apagadas (el ESP32
//       se reinició o perdió energía) → la autorización se cancela y hay que volver a verificar.
//    4. Si hay salidas activas sin autorización vigente (la máquina se LIBERÓ desde el
//       tablero con 🔓 Liberar, o se canceló) → /revocar apaga TODAS las salidas.
//
//  PLC, cada ciclo (1 s), por cada máquina con "Comunicación PLC activa":
//    1. Escribe el HEARTBEAT (contador) → el PLC retira el permiso si deja de cambiar.
//    2. Si hay un permiso PENDIENTE → escribe orden y hule, enciende PERMISO → estado ENVIADO.
//    3. Si el permiso está ENVIADO → lee ACUSE; si el PLC arrancó → CONFIRMADO y apaga PERMISO.
//    4. Si no hay permiso vigente → asegura PERMISO apagado (siempre, en cada ciclo).
//    5. Permisos vencidos → EXPIRADO y PERMISO apagado.
//    6. Si el PLC enciende FIN DE CARGA → la máquina regresa a espera (orden SIN SURTIR,
//       permisos cancelados, +1 carga) y el puente apaga FIN DE CARGA como acuse.
//
//  El permiso es solo una condición adicional (permisivo). Paros de emergencia, guardas
//  e interlocks de la máquina NO dependen de este servicio.
//
//  Uso:  node puente.js          (Ctrl+C para detener: apaga los permisos antes de salir)
// =====================================================================
'use strict';
const path = require('path');
const mysql = require('mysql2/promise');
const { MC3E } = require('./mc3e');

const cfg = require(path.join(__dirname, 'config.json'));
const DIR = cfg.direcciones;
const CICLO_MS = cfg.ciclo_ms || 1000;
const hora = () => new Date().toLocaleTimeString('es-MX', { hour12: false });
const log = (...a) => console.log(hora(), ...a);

let db;
let heartbeat = 0;
let deteniendo = false;
const conexiones = new Map();       // maquina_id -> { plc: MC3E, host, port, ok }

// ---------- Base de datos ----------
async function q(sql, params = []) { const [r] = await db.execute(sql, params); return r; }
async function evento(tipo, folio, maquina, motivo) {
  await q(`INSERT INTO eventos (tipo, folio, maquina_leida, motivo, terminal, usuario) VALUES (?,?,?,?,?,?)`,
          [tipo, folio, maquina, String(motivo).slice(0, 150), 'PUENTE-PLC', 'Servicio puente']);
}
async function estadoPLC(maquina, ok, error = null, datos = null) {
  await q(`INSERT INTO plc_estado (maquina_id, conectado, ultimo_ok, ultimo_error, datos, actualizado_en)
           VALUES (?, ?, IF(?, NOW(), NULL), ?, ?, NOW())
           ON DUPLICATE KEY UPDATE conectado = VALUES(conectado),
             ultimo_ok = IF(VALUES(conectado), NOW(), ultimo_ok),
             ultimo_error = IF(VALUES(conectado), ultimo_error, VALUES(ultimo_error)),
             datos = IFNULL(VALUES(datos), datos), actualizado_en = NOW()`,
          [maquina, ok ? 1 : 0, ok ? 1 : 0, error, datos ? JSON.stringify(datos) : null]);
}

// ---------- Conexión con cada PLC ----------
function plcDe(m) {
  let c = conexiones.get(m.id);
  if (!c || c.host !== m.plc_ip || c.port !== +m.plc_puerto) {         // IP/puerto cambiaron en la pantalla Máquinas
    if (c) c.plc.cerrar();
    c = { plc: new MC3E({ host: m.plc_ip, port: +m.plc_puerto, timeout: cfg.timeout_ms || 2000 }),
          host: m.plc_ip, port: +m.plc_puerto, ok: null };
    conexiones.set(m.id, c);
  }
  return c;
}

// ---------- ESP32 con relevadores ----------
// Cada máquina tiene su propio ESP32. Al autorizar se activan TODAS sus salidas (relés)
// y se quedan activas hasta que el proceso se libera desde el sistema (botón 🔓 Liberar)
// o, si se configura en el firmware, con la entrada física de fin de carga.
const ESP = cfg.esp32 || {};
async function esp32(m, ruta, datos) {
  const url = `http://${m.plc_ip}:${m.plc_puerto || 80}${ruta}`;
  const opt = { signal: AbortSignal.timeout(ESP.timeout_ms || 2000), headers: { 'X-Token': ESP.token || '' } };
  if (datos) {
    opt.method = 'POST';
    opt.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    opt.body = new URLSearchParams(datos).toString();
  }
  let r;
  try { r = await fetch(url, opt); }
  catch (e) { throw new Error(e.name === 'TimeoutError' ? `El ESP32 no respondió (${m.plc_ip})` : `Sin conexión con el ESP32 ${m.plc_ip} (${e.cause?.code || e.message})`); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw new Error('El ESP32 rechazó el token (revisa esp32.token en config.json y TOKEN en el firmware)');
  return { status: r.status, ...j };
}
const algunaSalida = st => !!st.autorizado || (Array.isArray(st.reles) && st.reles.some(Number));
async function llamarSP(sql, params) {
  try { return await q(sql, params); }
  catch (e) {
    if (/denied/i.test(e.message)) throw new Error(`La base de datos negó el permiso (${e.message}). Importa sql/11_liberacion_manual.sql`);
    throw e;
  }
}

async function atenderESP32(m) {
  const c = conexiones.get(m.id) || { ok: null };
  conexiones.set(m.id, c);
  let perm = null;
  try {
    let st = await esp32(m, '/estado');

    // Autorización vigente en el sistema
    const vigente = async () => (await q(`SELECT id, folio, orden_id, hule_id, estado FROM permisos_plc
                      WHERE maquina_id = ? AND ((estado IN ('PENDIENTE','ENVIADO') AND expira_en > NOW())
                                                OR (estado = 'CONFIRMADO' AND cerrado_en IS NULL))
                      ORDER BY id DESC LIMIT 1`, [m.id]))[0] || null;
    perm = await vigente();

    // 1) Fin de carga reportado por la entrada física del ESP32 (opcional en el firmware).
    //    Solo se procesa si sigue abierta la autorización de ESA orden; si ya se cerró
    //    (p. ej. se liberó a mano o el /ack_fin anterior se perdió) solo se confirma al ESP32,
    //    para no reiniciar por error una orden surtida de nuevo.
    if (st.fin_carga) {
      if (perm && perm.estado === 'CONFIRMADO' && (!st.orden || +st.orden === +perm.orden_id)) {
        const [r] = await llamarSP(`CALL sp_reiniciar_maquina(?, ?, ?)`, [m.id, 'PUENTE-ESP32', 'entrada de fin de carga del ESP32']);
        const res = r && r[0];
        log(res && res.resultado === 'REINICIADA'
          ? `↺ ${m.id}: fin de carga ${res.carga} (ESP32) → máquina EN ESPERA de nuevo surtido`
          : `↺ ${m.id}: fin de carga recibido del ESP32 (no había orden surtida en el plan activo)`);
        perm = await vigente();
      } else {
        log(`↺ ${m.id}: fin de carga del ESP32 sin autorización abierta (ya procesado o liberado) → solo se confirma`);
      }
      st = await esp32(m, '/ack_fin', { ok: 1 });
    }

    if (perm && perm.estado !== 'CONFIRMADO') {
      // 2) Autorización nueva → activar TODAS las salidas
      const r = await esp32(m, '/autorizar', { orden: perm.orden_id, hule: perm.hule_id });
      if (r.autorizado) {
        await q(`UPDATE permisos_plc SET estado = 'CONFIRMADO', enviado_en = NOW(3), confirmado_en = NOW(3), ultimo_error = NULL
                 WHERE id = ? AND estado IN ('PENDIENTE','ENVIADO')`, [perm.id]);
        const n = Array.isArray(r.reles) ? r.reles.filter(Number).length : '?';
        await evento('PERMISO_PLC', perm.folio, m.id, `Salidas del ESP32 activadas (${n} relés · orden ${perm.orden_id}, hule ${perm.hule_id})`);
        log(`▶ ${m.id}: TODAS las salidas ACTIVADAS (${n} relés · orden ${perm.orden_id}, hule ${perm.hule_id})`);
      } else if (r.status === 409) {
        throw new Error('El ESP32 tiene un fin de carga sin confirmar');
      } else {
        throw new Error(r.error || 'El ESP32 no activó las salidas');
      }
      st = r;
    } else if (perm && !st.autorizado) {
      // 3) El sistema cree que hay proceso activo, pero el ESP32 tiene las salidas apagadas (reinicio / sin energía)
      await q(`UPDATE permisos_plc SET estado = 'CANCELADO', cerrado_en = NOW(3),
               ultimo_error = 'El ESP32 apagó las salidas (reinicio o falta de energía). Vuelve a verificar en la máquina.'
               WHERE id = ?`, [perm.id]);
      await evento('PERMISO_PLC', perm.folio, m.id, 'Autorización cancelada: el ESP32 se reinició o perdió energía');
      log(`⚠ ${m.id}: las salidas estaban apagadas (¿reinicio del ESP32?) → autorización cancelada`);
    } else if (!perm && algunaSalida(st)) {
      // 4) Salidas activas sin autorización vigente (proceso liberado / cancelado) → apagar todas
      st = await esp32(m, '/revocar', { ok: 1 });
      log(`■ ${m.id}: TODAS las salidas apagadas (no hay autorización vigente: proceso liberado o cancelado)`);
    }

    if (c.ok !== true) log(`✓ ${m.id}: comunicación OK con ESP32 ${m.plc_ip}`);
    c.ok = true;
    await estadoPLC(m.id, true, null, { autorizado: !!st.autorizado, reles: st.reles, rssi: st.rssi,
                                        cargas_esp32: st.cargas, uptime_s: st.uptime_s, version: st.version });
  } catch (e) {
    if (c.ok !== false) log(`✕ ${m.id}: ${e.message}`);
    c.ok = false;
    await estadoPLC(m.id, false, e.message.slice(0, 200));
    if (perm && perm.estado !== 'CONFIRMADO')
      await q(`UPDATE permisos_plc SET intentos = intentos + 1, ultimo_error = ? WHERE id = ?`, [e.message.slice(0, 200), perm.id]);
  }
}

// ---------- Un ciclo para una máquina con PLC Mitsubishi ----------
async function atenderMaquina(m) {
  const c = plcDe(m);
  const plc = c.plc;
  // permiso vigente más reciente para esta máquina
  const [perm] = await q(`SELECT id, folio, orden_id, hule_id, estado FROM permisos_plc
                          WHERE maquina_id = ? AND estado IN ('PENDIENTE','ENVIADO') AND expira_en > NOW()
                          ORDER BY id DESC LIMIT 1`, [m.id]);
  try {
    await plc.escribirPalabras(DIR.heartbeat, [heartbeat]);

    if (!perm) {
      await plc.escribirBits(DIR.permiso, [0]);                         // sin permiso vigente: siempre apagado
    } else if (perm.estado === 'PENDIENTE') {
      await plc.escribirPalabras(DIR.orden, [perm.orden_id & 0xFFFF, (perm.orden_id >>> 16) & 0xFFFF]);
      await plc.escribirTexto(DIR.hule, perm.hule_id, DIR.hule_palabras);
      await plc.escribirBits(DIR.acuse, [0]);                          // limpia acuse anterior
      await plc.escribirBits(DIR.permiso, [1]);
      await q(`UPDATE permisos_plc SET estado = 'ENVIADO', enviado_en = NOW(3), ultimo_error = NULL
               WHERE id = ? AND estado = 'PENDIENTE'`, [perm.id]);
      await evento('PERMISO_PLC', perm.folio, m.id, `Permiso enviado al PLC (orden ${perm.orden_id}, hule ${perm.hule_id})`);
      log(`→ ${m.id}: permiso ENVIADO (orden ${perm.orden_id}, hule ${perm.hule_id})`);
    } else {                                                            // ENVIADO: esperar acuse
      await plc.escribirBits(DIR.permiso, [1]);                         // re-afirma (por si el PLC se reinició)
      const [acuse] = await plc.leerBits(DIR.acuse, 1);
      if (acuse) {
        await plc.escribirBits(DIR.permiso, [0]);
        await q(`UPDATE permisos_plc SET estado = 'CONFIRMADO', confirmado_en = NOW(3), cerrado_en = NOW(3)
                 WHERE id = ? AND estado = 'ENVIADO'`, [perm.id]);
        await evento('PERMISO_PLC', perm.folio, m.id, `Arranque confirmado por el PLC (orden ${perm.orden_id})`);
        log(`✓ ${m.id}: arranque CONFIRMADO por el PLC (orden ${perm.orden_id})`);
      }
    }

    // Fin de carga: el PLC hace SET de la señal; el puente procesa y la apaga (handshake)
    if (DIR.fin_carga) {
      const [fin] = await plc.leerBits(DIR.fin_carga, 1);
      if (fin) {
        const [r] = await llamarSP(`CALL sp_reiniciar_maquina(?, ?, ?)`, [m.id, 'PUENTE-PLC', 'señal ' + DIR.fin_carga]);
        await plc.escribirBits(DIR.permiso, [0]);
        await plc.escribirBits(DIR.fin_carga, [0]);
        const res = r && r[0];
        if (res && res.resultado === 'REINICIADA') log(`↺ ${m.id}: fin de carga ${res.carga} → máquina EN ESPERA de nuevo surtido`);
        else log(`↺ ${m.id}: fin de carga recibido (no había orden surtida en el plan activo)`);
      }
    }

    // lecturas informativas
    const datos = {};
    for (const l of cfg.lecturas || []) {
      try { [datos[l.nombre]] = await plc.leerPalabras(l.dir, 1); } catch { /* opcional */ }
    }
    if (c.ok !== true) log(`✓ ${m.id}: comunicación OK con ${c.host}:${c.port}`);
    c.ok = true;
    await estadoPLC(m.id, true, null, datos);
  } catch (e) {
    if (c.ok !== false) log(`✕ ${m.id}: sin comunicación con ${c.host}:${c.port} → ${e.message}`);
    c.ok = false;
    plc.cerrar();
    await estadoPLC(m.id, false, e.message.slice(0, 200));
    if (perm) await q(`UPDATE permisos_plc SET intentos = intentos + 1, ultimo_error = ? WHERE id = ?`,
                      [e.message.slice(0, 200), perm.id]);
  }
}

// ---------- Ciclo general ----------
async function ciclo() {
  heartbeat = (heartbeat + 1) % 32768;

  // permisos vencidos (el PLC no confirmó a tiempo)
  const vencidos = await q(`SELECT id, folio, maquina_id FROM permisos_plc
                            WHERE estado IN ('PENDIENTE','ENVIADO') AND expira_en <= NOW()`);
  for (const v of vencidos) {
    await q(`UPDATE permisos_plc SET estado = 'EXPIRADO', cerrado_en = NOW(3) WHERE id = ?`, [v.id]);
    await evento('PERMISO_PLC', v.folio, v.maquina_id, `Permiso expirado sin arranque (id ${v.id})`);
    log(`⌛ ${v.maquina_id}: permiso ${v.id} EXPIRADO`);
  }

  const maquinas = await q(`SELECT id, plc_ip, plc_puerto, control_tipo, rele_canal FROM maquinas
                            WHERE plc_activo = 1 AND plc_ip IS NOT NULL AND plc_puerto IS NOT NULL`);
  // máquinas que dejaron de estar activas: cerrar conexión
  for (const [id, c] of conexiones) {
    const m = maquinas.find(x => x.id === id);
    if (!m || (m.control_tipo === 'ESP32') !== !c.plc) { c.plc?.cerrar(); conexiones.delete(id); }
  }
  await Promise.allSettled(maquinas.map(m => m.control_tipo === 'ESP32' ? atenderESP32(m) : atenderMaquina(m)));
}

async function bucle() {
  while (!deteniendo) {
    const t0 = Date.now();
    try { await ciclo(); }
    catch (e) {
      log('✕ Error en el ciclo (¿base de datos?):', e.message);
      // Sin base de datos no sabemos qué permisos son válidos: se dejan de enviar heartbeats
      // y el watchdog del PLC retira cualquier permiso por sí solo.
    }
    await new Promise(r => setTimeout(r, Math.max(50, CICLO_MS - (Date.now() - t0))));
  }
}

// ---------- Arranque y paro seguro ----------
async function apagarTodo() {
  // PLC: se apaga el permiso. ESP32: NO se tocan los relés; una carga ya autorizada
  // termina con su fin de carga aunque el servicio se detenga.
  await Promise.allSettled([...conexiones.values()].filter(c => c.plc).map(async c => {
    try { await c.plc.escribirBits(DIR.permiso, [0]); } catch {}
    c.plc.cerrar();
  }));
}

async function main() {
  console.log('Servicio puente Validador ⇄ ESP32 (relés) / PLC Mitsubishi (MC Protocol 3E)');
  db = mysql.createPool({ ...cfg.db, waitForConnections: true, connectionLimit: 4, timezone: 'local', dateStrings: true });
  await q('SELECT 1');
  log('✓ Conectado a la base de datos', cfg.db.database);
  const n = await q(`SELECT control_tipo, COUNT(*) n FROM maquinas WHERE plc_activo = 1 GROUP BY control_tipo`);
  log('Máquinas con comunicación activa:', n.map(x => `${x.n} ${x.control_tipo === 'ESP32' ? 'ESP32' : 'PLC'}`).join(', ') || 'ninguna');
  bucle();
}

for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => {
  if (deteniendo) process.exit(1);
  deteniendo = true;
  log('Deteniendo: apagando permisos en todos los PLC…');
  await apagarTodo();
  await db?.end().catch(() => {});
  process.exit(0);
});

main().catch(e => { console.error('No se pudo iniciar:', e.message); process.exit(1); });
