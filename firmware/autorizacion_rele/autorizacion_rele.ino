/*
  =====================================================================
   Validador de Surtido · ESP32 de autorización por relevadores
   Un ESP32 por máquina, con shield de 6 relés.

   Funcionamiento:
     · El servicio puente (PC servidor) envía AUTORIZAR cuando el hule se validó
       en despacho y en la máquina (última etiqueta escaneada)  →  se activan
       TODAS las salidas (SALIDAS_AUTORIZACION) y se quedan activas mientras
       dure el proceso.
     · Cuando el proceso termina, el operador LIBERA la máquina en el sistema
       (botón "🔓 Liberar" del tablero) y el puente envía REVOCAR  →  se apagan
       todas las salidas.
     · Entrada de FIN DE CARGA: OPCIONAL y desactivada por omisión
       (USAR_ENTRADA_FIN_CARGA). Cuando se definan las señales de la máquina se
       puede activar para que el fin de proceso se detecte solo.
     · Al encender o reiniciarse, TODOS los relés arrancan apagados.
     · Nunca se activan las salidas sin una orden nueva del servidor.

   API HTTP (puerto 80). Las peticiones que cambian algo llevan el
   encabezado  X-Token: <TOKEN>  (debe coincidir con puente/config.json):
     GET  /estado      → estado en JSON (sin token)
     POST /autorizar   → orden=<id>&hule=<código>     activa TODAS las salidas
     POST /revocar     → apaga TODAS las salidas (máquina liberada / cancelación)
     POST /ack_fin     → el puente confirma que ya procesó el fin de carga

   Probado para: Arduino IDE 2.x con "esp32 by Espressif" 2.x o 3.x.
   Placa: "ESP32 Dev Module" (o la de tu shield).
  =====================================================================
*/
#include <WiFi.h>
#include <WebServer.h>

// ======================= CONFIGURACIÓN (EDITAR) =======================
// --- Identidad ---
const char* NOMBRE_MAQUINA = "STI-91";          // solo informativo (aparece en /estado)

// --- Red Wi-Fi de planta ---
const char* WIFI_SSID     = "IMS";
const char* WIFI_PASSWORD = "IMSAutomation";

// --- IP fija (el servidor debe saber dónde está cada ESP32) ---
IPAddress IP_ESP32 (192, 168, 0, 101);
IPAddress PUERTA   (192, 168, 0, 1);
IPAddress MASCARA  (255, 255, 255, 0);

// --- Seguridad: mismo valor que "esp32.token" en puente/config.json ---
const char* TOKEN = "1";

// --- Shield de 6 relés: pines GPIO de cada relé (ajusta a tu shield) ---
const uint8_t PINES_RELE[6] = {32, 33, 27, 14, 12, 13};
// Muchos módulos de relés se activan con nivel BAJO. true = activo en LOW.
const bool RELE_ACTIVO_EN_BAJO = false;
// Salidas que se activan al autorizar. Por ahora: TODAS.
// Cuando se definan las señales de la máquina, pon false en las que no deban activarse.
const bool SALIDAS_AUTORIZACION[6] = {true, true, true, true, true, true};

// --- Entrada de FIN DE CARGA (opcional) ---
// false = el fin de proceso se marca desde el sistema (botón "🔓 Liberar").
// true  = además, un botón / contacto seco / optoacoplador entre PIN_FIN_CARGA y GND
//         apaga las salidas al instante y avisa al sistema.
const bool USAR_ENTRADA_FIN_CARGA = false;
// No usar GPIO 0, 2, 5, 12, 15 (arranque) ni 6-11 (memoria flash).
const uint8_t PIN_FIN_CARGA      = 23;
const uint16_t ANTIRREBOTE_MS    = 80;    // la señal debe sostenerse este tiempo

// --- LED de estado (LED de la placa; -1 si no tiene) ---
const int PIN_LED = 2;

// --- Opcional: apagar las salidas si el servidor deja de comunicarse ---
// 0 = NO apagar (un proceso ya autorizado sigue aunque falle la red).
const uint32_t APAGAR_SIN_SERVIDOR_S = 0;
// =====================================================================

const char* VERSION = "1.1.0";
WebServer servidor(80);

bool     autorizado     = false;     // salidas de autorización activas
bool     finPendiente   = false;     // hubo fin de carga y el puente aún no lo confirma
uint32_t ordenId        = 0;
String   hule           = "";
uint32_t cargas         = 0;         // fines de carga desde que encendió
uint32_t ultimoServidor = 0;         // millis() de la última petición del puente
uint32_t autorizadoDesde = 0;
String   ultimoEvento   = "Encendido: relés apagados";

// ---------- Relés ----------
void escribirRele(uint8_t canal, bool encendido) {           // canal 1..6
  if (canal < 1 || canal > 6) return;
  bool nivel = RELE_ACTIVO_EN_BAJO ? !encendido : encendido;
  digitalWrite(PINES_RELE[canal - 1], nivel ? HIGH : LOW);
}
bool leerRele(uint8_t canal) {
  bool nivel = digitalRead(PINES_RELE[canal - 1]) == HIGH;
  return RELE_ACTIVO_EN_BAJO ? !nivel : nivel;
}
// Encender: solo las SALIDAS_AUTORIZACION. Apagar: TODAS, sin excepción.
void aplicarAutorizacion(bool si) {
  bool antes = autorizado;
  autorizado = si;
  for (uint8_t i = 1; i <= 6; i++) escribirRele(i, si && SALIDAS_AUTORIZACION[i - 1]);
  if (PIN_LED >= 0) digitalWrite(PIN_LED, si ? HIGH : LOW);
  if (si && !antes) autorizadoDesde = millis();
  if (!si) autorizadoDesde = 0;
}
uint8_t salidasActivas() {
  uint8_t n = 0;
  for (uint8_t i = 1; i <= 6; i++) if (leerRele(i)) n++;
  return n;
}

// ---------- Utilidades HTTP ----------
bool tokenValido() {
  if (servidor.header("X-Token") == TOKEN) return true;
  servidor.send(401, "application/json", "{\"ok\":false,\"error\":\"token invalido\"}");
  return false;
}
String escaparJson(const String& s) {
  String r;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '"' || c == '\\') { r += '\\'; r += c; }
    else if ((uint8_t)c >= 0x20) r += c;
  }
  return r;
}
String estadoJson() {
  String j = "{\"ok\":true";
  j += ",\"maquina\":\"" + escaparJson(NOMBRE_MAQUINA) + "\"";
  j += ",\"version\":\"" + String(VERSION) + "\"";
  j += ",\"autorizado\":" + String(autorizado ? "true" : "false");
  j += ",\"fin_carga\":" + String(finPendiente ? "true" : "false");
  j += ",\"orden\":" + String(ordenId);
  j += ",\"hule\":\"" + escaparJson(hule) + "\"";
  j += ",\"salidas_activas\":" + String(salidasActivas());
  j += ",\"reles\":[";
  for (uint8_t i = 1; i <= 6; i++) { j += leerRele(i) ? "1" : "0"; if (i < 6) j += ","; }
  j += "]";
  j += ",\"usa_entrada_fin\":" + String(USAR_ENTRADA_FIN_CARGA ? "true" : "false");
  j += ",\"entrada_fin\":" + String(USAR_ENTRADA_FIN_CARGA && digitalRead(PIN_FIN_CARGA) == LOW ? "true" : "false");
  j += ",\"cargas\":" + String(cargas);
  j += ",\"autorizado_s\":" + String(autorizado ? (millis() - autorizadoDesde) / 1000 : 0);
  j += ",\"rssi\":" + String(WiFi.RSSI());
  j += ",\"uptime_s\":" + String(millis() / 1000);
  j += ",\"evento\":\"" + escaparJson(ultimoEvento) + "\"";
  j += "}";
  return j;
}
void responderEstado() { servidor.send(200, "application/json", estadoJson()); }

// ---------- Rutas ----------
void rutaEstado() { ultimoServidor = millis(); responderEstado(); }

void rutaAutorizar() {
  if (!tokenValido()) return;
  ultimoServidor = millis();
  if (finPendiente) {   // primero se debe procesar el fin de carga anterior
    servidor.send(409, "application/json", "{\"ok\":false,\"error\":\"fin de carga pendiente de confirmar\"}");
    return;
  }
  ordenId = (uint32_t)servidor.arg("orden").toInt();
  hule = servidor.arg("hule").substring(0, 20);
  aplicarAutorizacion(true);                 // idempotente: si ya estaba autorizado, reafirma todas las salidas
  ultimoEvento = "Autorizado: salidas activas, orden " + String(ordenId) + ", hule " + hule;
  Serial.println(ultimoEvento);
  responderEstado();
}

void rutaRevocar() {
  if (!tokenValido()) return;
  ultimoServidor = millis();
  bool habia = autorizado || salidasActivas() > 0;
  aplicarAutorizacion(false);                // siempre apaga TODAS las salidas
  ordenId = 0; hule = "";
  if (habia) { ultimoEvento = "Máquina liberada: todas las salidas apagadas"; Serial.println(ultimoEvento); }
  responderEstado();
}

void rutaAckFin() {
  if (!tokenValido()) return;
  ultimoServidor = millis();
  finPendiente = false;
  if (!autorizado) { ordenId = 0; hule = ""; }
  ultimoEvento = "Fin de carga registrado en el sistema";
  responderEstado();
}

// ---------- Entrada de fin de carga (opcional, con antirrebote) ----------
bool entradaEstable = false;     // true = activada (pin en LOW)
uint32_t cambioDesde = 0;
void revisarEntradaFin() {
  if (!USAR_ENTRADA_FIN_CARGA) return;
  bool activa = digitalRead(PIN_FIN_CARGA) == LOW;
  static bool ultimaLectura = false;
  if (activa != ultimaLectura) { ultimaLectura = activa; cambioDesde = millis(); }
  if (activa != entradaEstable && millis() - cambioDesde >= ANTIRREBOTE_MS) {
    entradaEstable = activa;
    if (activa) {                                  // flanco: se activó la entrada
      if (autorizado) {
        aplicarAutorizacion(false);                // corta las salidas de inmediato, sin depender de la red
        finPendiente = true;
        cargas++;
        ultimoEvento = "Fin de carga: salidas apagadas, esperando al sistema";
      } else {
        ultimoEvento = "Entrada de fin de carga activada sin autorización (ignorada)";
      }
      Serial.println(ultimoEvento);
    }
  }
}

// ---------- Wi-Fi ----------
uint32_t ultimoIntentoWifi = 0;
void conectarWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                      // menor latencia y conexión más estable
  WiFi.config(IP_ESP32, PUERTA, MASCARA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  ultimoIntentoWifi = millis();
}

void setup() {
  // 1) Relés APAGADOS antes que nada (se fija el nivel antes de configurar el pin como salida)
  for (uint8_t i = 0; i < 6; i++) {
    digitalWrite(PINES_RELE[i], RELE_ACTIVO_EN_BAJO ? HIGH : LOW);
    pinMode(PINES_RELE[i], OUTPUT);
    digitalWrite(PINES_RELE[i], RELE_ACTIVO_EN_BAJO ? HIGH : LOW);
  }
  if (USAR_ENTRADA_FIN_CARGA) {
    pinMode(PIN_FIN_CARGA, INPUT_PULLUP);
    entradaEstable = digitalRead(PIN_FIN_CARGA) == LOW;   // si arranca con la entrada activa, no cuenta como evento
  }
  if (PIN_LED >= 0) { pinMode(PIN_LED, OUTPUT); digitalWrite(PIN_LED, LOW); }

  Serial.begin(115200);
  delay(50);
  Serial.printf("\nValidador · ESP32 %s · %s\n", VERSION, NOMBRE_MAQUINA);

  conectarWifi();
  const char* encabezados[] = {"X-Token"};
  servidor.collectHeaders(encabezados, 1);
  servidor.on("/estado", HTTP_GET, rutaEstado);
  servidor.on("/autorizar", HTTP_POST, rutaAutorizar);
  servidor.on("/revocar", HTTP_POST, rutaRevocar);
  servidor.on("/ack_fin", HTTP_POST, rutaAckFin);
  servidor.onNotFound([]() { servidor.send(404, "application/json", "{\"ok\":false,\"error\":\"ruta no existe\"}"); });
  servidor.begin();
}

void loop() {
  revisarEntradaFin();          // primero la entrada física: tiene prioridad
  servidor.handleClient();

  // Reconexión Wi-Fi cada 10 s si se perdió (las salidas NO cambian por perder la red)
  static bool avisado = false;
  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - ultimoIntentoWifi > 10000) { WiFi.disconnect(); conectarWifi(); }
    avisado = false;
  } else if (!avisado) {
    Serial.print("Wi-Fi conectado. IP: "); Serial.println(WiFi.localIP());
    avisado = true;
  }

  // Opcional: retirar la autorización si el servidor no se comunica en N segundos
  if (APAGAR_SIN_SERVIDOR_S > 0 && autorizado && millis() - ultimoServidor > APAGAR_SIN_SERVIDOR_S * 1000UL) {
    aplicarAutorizacion(false);
    ultimoEvento = "Autorización retirada: sin comunicación con el servidor";
    Serial.println(ultimoEvento);
  }
  delay(2);
}
