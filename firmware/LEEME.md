# ESP32 de autorización por relevadores

Hay **un ESP32 por máquina**, con un shield de 6 relés. Cuando el hule se valida en despacho y en la máquina (última etiqueta escaneada), el sistema activa **todas las salidas** del ESP32. Las salidas se quedan **activas durante todo el proceso**. Cuando el proceso termina, el operador **libera la máquina** en el sistema (botón **🔓 Liberar** del tablero) y el puente apaga **todas las salidas**.

Las salidas que se activan se definen en `SALIDAS_AUTORIZACION`; por ahora son todas. La **entrada de fin de carga** física es opcional y viene desactivada (`USAR_ENTRADA_FIN_CARGA = false`) hasta que se definan las señales de la máquina.

> ⚠️ **El relé es una autorización (permisivo), no un dispositivo de seguridad.**
> Su contacto se conecta como una condición más en el circuito que habilita la carga o el arranque.
> Los paros de emergencia, las guardas y los interlocks de la máquina **no se tocan** y no pasan por este relé.
> La conexión a la máquina la debe hacer y validar un electricista o el responsable de mantenimiento.

## 1. Cómo funciona
| Evento | Qué hace el ESP32 | Qué hace el sistema |
|---|---|---|
| Se verifica en la máquina (máquina + hule) | Activa **todas las salidas** y las mantiene | Tableta: **🟢 AUTORIZADO**; mapa: **AUTORIZADA** con botón **🔓 Liberar** |
| Se **libera la máquina** en el tablero (confirmación escribiendo su nombre) | **Apaga todas las salidas** (`/revocar`, ≤1 s) | Orden → SIN SURTIR, +1 carga, máquina **EN ESPERA**; bitácora **LIBERACION** |
| Entrada de fin de carga (solo si `USAR_ENTRADA_FIN_CARGA = true`) | **Apaga todas las salidas al instante**, aunque no haya red | Igual que liberar, registrado como **REINICIO** |
| Se pierde el Wi-Fi a media carga | **Las salidas siguen activas** | Muestra "ESP32 sin com."; al volver la red se aplica lo que diga el sistema |
| El ESP32 se reinicia o se queda sin energía | Arranca con **todos los relés apagados** | Cancela la autorización; hay que volver a verificar |
| Alguien quiere verificar otra vez con el proceso en curso | — | Rechaza: "ya tiene un proceso autorizado en curso" |
| Hay salidas activas sin autorización en el sistema | — | El puente las apaga (`/revocar`) |
| Se detiene el servicio puente | No cambia nada | Si se libera con el puente detenido, las salidas se apagan cuando el puente vuelve |

## 2. Material
- ESP32 DevKit (o la placa de tu shield) y shield o módulo de **6 relés** (5 V o 3.3 V, según tu modelo).
- Para la **entrada de fin de carga**, una de estas opciones:
  - un **botón** normalmente abierto, o
  - un **contacto seco** de la máquina (relé auxiliar), o
  - si la señal de la máquina es de **24 V DC**: un **optoacoplador** (por ejemplo, un módulo PC817 de 24 V). **Nunca conectes 24 V directo al ESP32.**
- Fuente de 5 V estable para el ESP32 y los relés.

## 3. Conexiones (valores por defecto; se cambian en el firmware)
| Función | GPIO del ESP32 | Nota |
|---|---|---|
| Relé 1 a 6 | 16, 17, 18, 19, 21, 22 | Ajusta `PINES_RELE` a tu shield |
| Salidas que se activan al autorizar | **Todas (1 a 6)** | `SALIDAS_AUTORIZACION`; pon `false` en las que no deban activarse |
| Entrada de fin de carga (opcional) | **23** ↔ **GND** | Solo con `USAR_ENTRADA_FIN_CARGA = true`. Usa pull-up interno. Activa = contacto cerrado a GND |
| LED de estado | 2 | Encendido = autorizado |

- **Pines que NO debes usar:** GPIO 0, 2 (si no es el LED), 5, 12 y 15, porque afectan el arranque, y del 6 al 11 (memoria flash). Del 34 al 39 solo funcionan como entradas.
- **Si tu módulo de relés se activa con nivel bajo (lo más común):** deja `RELE_ACTIVO_EN_BAJO = true`. Si al encender el ESP32 los relés se activan, cámbialo a `false`.
- **Conexión del contacto del relé:** usa el contacto **NA (normalmente abierto)** en el circuito que habilita la carga. Así, si el ESP32 se apaga o se desconecta, el contacto queda abierto y la máquina no está autorizada.

## 4. Programar el ESP32 (Arduino IDE 2.x)
1. En **Gestor de tarjetas** instala **"esp32 by Espressif Systems"**.
2. Abre `autorizacion_rele/autorizacion_rele.ino`.
3. Edita la sección **CONFIGURACIÓN**:
   - `NOMBRE_MAQUINA` (ej. "STI-91").
   - `WIFI_SSID` y `WIFI_PASSWORD`.
   - `IP_ESP32`, `PUERTA` y `MASCARA`: una **IP fija distinta para cada ESP32** (ej. 192.168.0.101, .102…), dentro de la red de planta y fuera del rango que reparte el router.
   - `TOKEN`: el mismo valor que `esp32.token` en `C:\validador-puente\config.json`.
   - `PINES_RELE`, `RELE_ACTIVO_EN_BAJO` y `PIN_FIN_CARGA`, según tu shield.
4. Placa **"ESP32 Dev Module"** → elige el puerto COM → **Subir**.
5. Abre el **Monitor serie** a 115200. Debe aparecer `Wi-Fi conectado. IP: 192.168.0.101`.

## 5. Probar el ESP32 antes de conectarlo al sistema
Desde la PC servidor (CMD):
```
curl http://192.168.0.101/estado
curl -X POST -H "X-Token: CambiaEsteToken_2026" -d "orden=1&hule=PRUEBA" http://192.168.0.101/autorizar
```
Con la segunda línea se debe escuchar el clic de **los 6 relés** y `/estado` debe mostrar `"reles":[1,1,1,1,1,1]`. Para apagarlos todos (lo mismo que hace el puente al liberar la máquina):
```
curl -X POST -H "X-Token: CambiaEsteToken_2026" -d "ok=1" http://192.168.0.101/revocar
```
Solo si activaste `USAR_ENTRADA_FIN_CARGA`: al cerrar la entrada, las salidas se apagan y `/estado` muestra `"fin_carga":true`. Para limpiar ese aviso:
```
curl -X POST -H "X-Token: CambiaEsteToken_2026" -d "ok=1" http://192.168.0.101/ack_fin
```

## 6. Darlo de alta en el sistema
En **⚙ Máquinas** → edita la máquina:
- **Control:** ESP32 con relés (Wi-Fi).
- **IP del controlador:** la IP fija del ESP32. **Puerto:** 80, o vacío para usar 80.
- Marca **Comunicación activa** → Guardar.

El servicio puente lo toma en menos de 1 s, y en la columna **Control** aparece **Conectado**.

## 7. Opcional: retirar la autorización si se pierde el servidor
Por defecto, una carga ya autorizada **no se interrumpe** si se cae el Wi-Fi o el servidor (`APAGAR_SIN_SERVIDOR_S = 0`). Si prefieres que el relé se apague después de N segundos sin comunicación, pon ese valor, por ejemplo `30`. Ojo: un corte de Wi-Fi de más de N segundos apagaría el relé a media carga.
