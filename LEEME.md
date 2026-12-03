# Servicio puente Validador ⇄ ESP32 (relés) / PLC Mitsubishi

> **Desde la versión con ESP32:** cada máquina tiene **su propio ESP32 con relés** (Wi-Fi, ver la carpeta `firmware`) o un **PLC Mitsubishi** (MC Protocol, descrito abajo). El tipo se elige en ⚙ Máquinas → *Control de la máquina*.
>
> **Con ESP32:** al verificar en la máquina (última etiqueta escaneada), el puente llama a `/autorizar` y se activan **todas las salidas** del ESP32, que se quedan activas (estado **CONFIRMADO**). Cuando el proceso termina, el operador **libera la máquina** en el tablero (botón **🔓 Liberar**, con confirmación). El permiso pasa a **FINALIZADO** y en ≤1 s el puente apaga **todas las salidas** con `/revocar`. Si el ESP32 se reinició y las salidas quedaron apagadas, la autorización se cancela. La entrada física de fin de carga es opcional (`USAR_ENTRADA_FIN_CARGA` en el firmware). El token va en `config.json` → `esp32.token`, igual que `TOKEN` en el firmware.
>
> **Base de datos:** importa `sql/11_liberacion_manual.sql`. Ese script le da a `puente_esp` el permiso para registrar el fin de carga.
>
> El **simulador** también simula 2 ESP32 (STI-91 en el puerto 8101 y STI-92 en el 8102). Tiene un botón de entrada de fin de carga (opcional), otro para reiniciar el ESP32 y otro para cortar la red. Para probarlos, en ⚙ Máquinas pon IP `127.0.0.1` y el puerto correspondiente.

Este servicio pasa el **permiso de arranque** del sistema a cada máquina. Primero el operador verifica en la máquina, con la tableta, que el hule es el correcto. Después el puente le avisa al PLC (Q03UDVCPU) con MC Protocol 3E por Ethernet.

> ⚠️ **El permiso es solo una condición adicional para arrancar (permisivo).**
> Los paros de emergencia, las guardas y los interlocks de la máquina **no dependen** de este sistema y no se modifican.
> Si se cae la red, el servidor o este servicio, el PLC retira el permiso por sí solo (watchdog).

## 1. Instalación (PC servidor)
1. Instala **Node.js LTS** (versión 18 o mayor) desde nodejs.org.
2. Copia esta carpeta a **`C:\validador-puente`**. ⚠️ **No la pongas dentro de `htdocs`**, porque `config.json` tiene la contraseña de la base de datos.
3. En phpMyAdmin importa `sql/07_plc_permisos.sql` (está en la carpeta del sistema web). Antes de importarlo, cambia ahí la contraseña de `puente_plc`.
4. Pon esa misma contraseña en `config.json` → `db.password`.
5. Ya viene con `node_modules`, así que funciona sin internet. Si quieres reinstalar las dependencias: `npm install`.

## 2. Probar todo sin máquinas (simulador)
1. Doble clic en **`iniciar_simulador.bat`**. Se abre `http://localhost:8090` con 3 PLC simulados (STI-90, STI-91 y STI-97, en los puertos 5002, 5003 y 5004).
2. En el sistema, entra a **⚙ Máquinas** → edita **STI-90** → IP `127.0.0.1`, puerto `5002` → marca **Comunicación PLC activa** → Guardar.
3. Doble clic en **`iniciar_puente.bat`**. Debe decir `✓ STI-90: comunicación OK`.
4. En una tableta:
   - Modo **📦 Surtir**: escanea el hule y luego la STI-90.
   - Cambia a **🏭 Verificar en máquina**: escanea la STI-90 y luego el hule.
   - La tableta muestra **▶ PERMISO ACTIVO**.
5. En el simulador presiona **▶ ARRANQUE**. La tableta muestra **✅ Arranque confirmado**.
6. Presiona **⏹ Fin de carga**. La máquina queda **EN ESPERA · 1 carga** y se puede surtir de nuevo. En modo **Auto**, el simulador arranca solo y reporta fin de carga al terminar el ciclo.
7. Pruebas de falla:
   - Cierra la ventana del puente: a los 5 s el simulador dice *Arranque BLOQUEADO (watchdog)*.
   - Presiona "✂ Cortar red": el sistema marca *Sin comunicación*.

## 3. Señales (deben coincidir con el programa del PLC)
| Dirección | Quién la escribe | Significado |
|---|---|---|
| `D1000` | Puente | **Heartbeat**: contador que cambia cada segundo |
| `D1001-D1002` | Puente | Id de la orden (32 bits: baja, alta) |
| `D1003-D1007` | Puente | Código de hule en ASCII (10 caracteres) |
| `M1000` | Puente | **Permiso del sistema** |
| `M1001` | PLC | **Acuse**: la máquina arrancó con el permiso |
| `M1002` | PLC → lo apaga el puente | **Fin de carga**: el PLC hace SET cuando se termina la carga de hule. El sistema regresa la máquina a espera y apaga M1002 |
| `M1010` | PLC | Falla de comunicación (watchdog) |
| `M1011` | PLC | **Permiso efectivo** = M1000 Y heartbeat OK |
| `D1020`, `D1021` | PLC (opcional) | Contador de ciclos / en ciclo, para mostrarlos en el sistema |

Las direcciones se cambian en `config.json` → `direcciones`. Usa un rango que el programa actual **no use** y que **no esté en la zona retentiva (latch)**, para que al apagar el PLC se borren.

## 4. Lógica sugerida para el PLC (GX Works2, escalera)
```
 Watchdog del heartbeat (T100 de 100 ms: K50 = 5 s)
 |--[<> D1000 D1009]-------------------------[MOV D1000 D1009]--|
 |                                           [RST T100       ]--|
 |--[=  D1000 D1009]----------------------------( T100 K50  )---|
 |--[ T100 ]------------------------------------( M1010     )---|   falla de comunicación

 Permiso efectivo
 |--[ M1000 ]--[/ M1010 ]-----------------------( M1011     )---|

 Usar M1011 SOLO en el momento del arranque / carga de hule (en serie con la condición
 de arranque existente). NO en la condición de "mantener en marcha": el sistema apaga
 M1000 en cuanto recibe el acuse, y la máquina debe seguir su ciclo normal.
 |--[ M1011 ]--[ <condición de arranque existente> ]--------( <arranque> )--|

 Acuse al sistema (cuando arrancó con permiso) y limpieza
 |--[ M1011 ]--[ <señal "inició ciclo"> ]----------------[SET M1001]--|
 |--[/ M1000 ]-------------------------------------------[RST M1001]--|

 Fin de carga → regresar la máquina a espera en el sistema
 Usar SET (pulso, por flanco) y NUNCA una bobina OUT sostenida: el puente apaga M1002
 al procesarla; si el PLC la mantiene encendida, cada nueva carga se reiniciaría de inmediato.
 |--[ <señal "terminó la carga de hule"> ]--[PLS M1003]--------------|
 |--[ M1003 ]---------------------------------------------[SET M1002]--|
```
La "señal de terminó la carga" depende de la máquina. Por ejemplo: la tolva vacía, se completaron N ciclos de la carga, o el operador presiona fin de lote en la HMI.
**Quién debe hacer y validar este cambio:** la persona responsable del programa de la máquina (mantenimiento o el fabricante). Antes de tocarlo, **respalda el programa** y prueba primero en una sola máquina.

## 5. Configuración del puerto Ethernet del PLC (GX Works2)
*PLC Parameter → Built-in Ethernet Port Setting*
1. Revisa la **IP** del PLC (dentro de la red de la máquina; de fábrica suele ser 192.168.3.x).
2. **Communication Data Code: Binary.**
3. Marca **"Enable online change (FTP, MC Protocol)"**. Sin esto, el PLC rechaza escrituras estando en RUN.
4. **Open Setting** → agrega una conexión: Protocol **TCP**, Open System **MC Protocol**, Host Station Port No. (ej. **5002**).
5. Escribe los parámetros al PLC y reinícialo (STOP/RUN o reset) según su procedimiento.

Para revisar la conexión **sin escribir nada** en el PLC:
```
node probar_conexion.js 192.168.3.39 5002 D1000 M1000
```

## 6. Red
- Lo más probable es que el PLC esté en la **red interna de la máquina** (el switch TP-Link). Si varias máquinas usan las **mismas IPs**, no conectes los switches directo a la red de planta. Usa un **router con NAT por máquina** o asigna IPs únicas con el fabricante.
- MC Protocol no tiene contraseña. Los PLC solo deben ser accesibles desde el servidor (VLAN o firewall).

## 7. Dejarlo como servicio de Windows (arranca solo)
Con **NSSM** (nssm.cc, un solo .exe, sin instalación):
```
nssm install ValidadorPuente "C:\Program Files\nodejs\node.exe" "C:\validador-puente\puente.js"
nssm set ValidadorPuente AppDirectory C:\validador-puente
nssm set ValidadorPuente AppStdout C:\validador-puente\puente.log
nssm set ValidadorPuente AppStderr C:\validador-puente\puente.log
nssm start ValidadorPuente
```

## 8. Cómo funciona cada ciclo (1 s)
1. Los permisos vencidos (`MINUTOS_PERMISO` en `api.php`, 10 min por defecto) pasan a **EXPIRADO**.
2. Por cada máquina con *Comunicación PLC activa*:
   - Escribe el heartbeat.
   - Si hay un permiso **PENDIENTE**: escribe la orden y el hule, apaga el acuse, enciende `M1000` → **ENVIADO**.
   - Si hay un permiso **ENVIADO**: lee `M1001`. Si está encendido → **CONFIRMADO** y apaga `M1000`.
   - Si no hay permiso vigente: apaga `M1000` en cada ciclo, para asegurar que siga apagado.
3. Si el PLC encendió **FIN DE CARGA** (`M1002`): la orden vuelve a **SIN SURTIR**, se cancelan los permisos abiertos, se suma 1 a las cargas completadas, se apaga `M1000` y se apaga `M1002` como acuse.
4. Guarda el estado de la comunicación en `plc_estado`. Eso es lo que muestran la pantalla Máquinas y el mapa de la tableta.
5. **Al cerrar con Ctrl+C:** apaga `M1000` en todos los PLC antes de salir.
6. **Si se cae la base de datos:** deja de mandar heartbeat y el PLC retira el permiso solo.

## 9. Errores comunes
| Mensaje | Causa probable |
|---|---|
| `ECONNREFUSED` / `Tiempo de conexión agotado` | IP o puerto incorrectos, falta la conexión "MC Protocol" en Open Setting, o no hay ruta de red |
| `código de error 0xC059` | El PLC no acepta el comando: revisa que el código de comunicación sea **Binario** |
| `código de error 0xC051` / `0xC056` | La dirección está fuera de rango o el dispositivo no existe |
| Las escrituras fallan solo con el PLC en RUN | Falta marcar "Enable online change (FTP, MC Protocol)" |
| `0x430D` ocasional | Mitsubishi publicó una nota técnica sobre esta respuesta en Q03UDV con SLMP; el puente reintenta. Si es frecuente, consulta al distribuidor (firmware) |
