---
title: Eve, el instructor
---

# Eve, el instructor

Eve es un agente de [eve](https://www.npmjs.com/package/eve) 0.47 que corre en el mismo Mac que la API, con modelos locales. En la interfaz es el botón **Agent**: un cajón lateral en escritorio y una pestaña en el móvil. Explica por qué algo falla, lo arregla con el cambio más pequeño o construye un laboratorio desde una frase.

## La regla

Eve **lee el motor**: no se inventa una topología ni da por buena una red rota. Antes de responder llama a sus herramientas (`get_lab_state`, `get_path`, `run_check`), y lo que dice sale de lo que devuelven. Si la API no responde, lo dice con `api_status` en vez de adivinar.

## Qué recibe

Cada mensaje de la web lleva delante un bloque `[NetBench context]` con la topología entera (equipos, direcciones, puertas de enlace, estado de los puertos, hasta 40 equipos), el último Check, las últimas caídas y la última traza, más el id de la sesión, el único dato con el que sus herramientas la encuentran. La web comprueba la sesión antes de cada mensaje; si la API se reinicia a mitad de una respuesta, Eve recibe un 404 y hay que volver a preguntar.

## Herramientas

| Herramienta | Cambia algo | Para |
| --- | :---: | --- |
| `get_lab_state` | | El estado de la sesión |
| `get_device` | | Un equipo y su configuración |
| `get_path` | | La ruta de un paquete y su caída |
| `run_check` | | Las comprobaciones |
| `list_commands` | | Los comandos de un tipo de equipo |
| `highlight_devices` | | Señalar equipos en el lienzo |
| `api_status` | | La salud y la versión de la API, si una `labId` sigue viva, el modelo en uso |
| `apply_device_config` | ✔ | Comandos en un equipo |
| `apply_lab_patch` | ✔ | Equipos y cables |
| `build_lab` | ✔ | Un laboratorio desde una frase o un JSON (40 equipos y 80 cables como mucho) |

## Subagentes y habilidades

| Subagente | Hace |
| --- | --- |
| `explainer` | Solo lee. Un veredicto de una o dos frases, la ruta o la configuración que lo prueba, y el siguiente comando que escribir |
| `fixer` | Lee el contexto, corre `run_check` y `get_path` del par que falla, aplica el cambio más pequeño y vuelve a comprobar |

Construir lo hace Eve misma, con la habilidad `build-lab`. Hasta el 27 de diciembre de 2026 lo hacía un tercer subagente, `builder`, que a veces perdía el identificador del laboratorio ([la historia](./15-testing-e2e.md#un-fallo-de-verdad-el-ayudante-que-perdió-el-laboratorio)).

Las 8 habilidades (`agent/skills/`) son notas en Markdown que Eve carga según el tema: cómo construir un laboratorio, cómo hablar, el perfil del alumno, IPv4 e IPv6, VLAN, OSPF área 0, Wi-Fi con PSK y cortafuegos con ACL.

## Cambios con permiso

1. Antes de cada cambio, la herramienta pide a la API un `confirmToken` para ese propósito (`POST /api/eve/tools/confirm`). Nunca acepta uno que diga el modelo.
2. Manda el cambio con el token y una `idempotencyKey` nueva. Si la llamada se corta y se repite, la API devuelve la primera respuesta en vez de aplicar dos veces.
3. La aprobación humana es configurable con `EVE_APPROVAL`: `dangerous` (por defecto; pide permiso para reemplazar el laboratorio, borrar equipos, quitar más de dos cables o apagar un puerto), `auto` (nunca), `once` o `always`. En la web, el interruptor **Auto-approve** del cajón está encendido de entrada y responde que sí por el usuario; al apagarlo, la pregunta llega a la persona. Hasta el 27 de diciembre de 2026 el valor por defecto era `auto` y apagar el interruptor no servía de nada: Eve no preguntaba.
   Un cambio se pregunta **una vez**. Si el equipo rechaza una línea, Eve puede corregirla sin volver a preguntar, pero solo en el mismo turno y solo si es el mismo cambio: puede quitar lo que ya se aplicó y la línea rechazada, nada más (`approved-change.ts`). Otro puerto, otro equipo, una línea de más o repetir un cambio que ya funcionó vuelven a preguntar. En un laboratorio nuevo solo se puede corregir la configuración del equipo que falló, o mover un cable de puerto.
4. Antes de llamar a la API, `guards.ts` descarta entradas que no tienen sentido: una `labId` de ejemplo, comandos vacíos o fuera de alcance, parches vacíos, cables mal escritos. También escribe los comandos como los entiende el equipo: `enable` delante de `conf t`, y `Gi0/2` en vez de `GigabitEthernet0/2`. Un error del modelo no cuesta un viaje a la red.

## Los modelos

Ningún mensaje sale del Mac: eve llama a un motor local por su API compatible con OpenAI (el paquete `@ai-sdk/openai-compatible`), sin claves.

| Motor | Modelo | Contexto que Eve usa |
| --- | --- | --- |
| Bionic (la app de LM Studio), `127.0.0.1:1235` | `qwen4-35b-a3b-gsq-rco` (Qwen4 35B A3B) | 32.768 tokens |

- **Por qué Qwen4 en Bionic.** Está siempre cargado en la GPU, responde a unos 44 tokens/s, deja el razonamiento en `reasoning_content` y hace llamadas a herramientas en JSON.
- **Antes, Qwen3.8 9B.** Hasta el 9 de diciembre de 2026 el principal era `qwen3.8-9b-heretic-uncensored-mtplx` (65.536 tokens). El dueño lo retiró ese día y se cambió a Qwen4.
- **Sin Ollama desde el 10 de diciembre de 2026.** Hasta entonces el respaldo era `netbench-eve` en Ollama (`qwen3.5:9b-mlx` con 32.768 tokens). Al cargarse, sus 9 GB se sumaban a Qwen4, que ya llena la GPU, y el Mac tiraba de swap; el dueño pasó todas las apps del Mac a Bionic.
- **Por qué 32.768 y no 65.536.** Bionic tiene un solo contexto de 65.536 tokens repartido entre todas las peticiones a la vez (4 huecos), y OpenCode suele usar unos 50.000. Eve compacta la conversación al 80 % de su ventana: con 65.536 llegaría a unos 52.000 tokens y no cabría junto a OpenCode. Con 32.768 compacta hacia los 26.000; el primer mensaje tiene unos 9.300.
- **Si Bionic no puede.** Antes de cada llamada Eve pregunta a Bionic por sus modelos (5 segundos como mucho). Si no responde, está parado o colgado, el paso falla enseguida con «The local model is unavailable (Bionic: …)», en vez de esperar minutos. Si Bionic responde que el contexto está lleno, que está ocupado o que su motor falló («Compute error»), Eve lo intenta una vez más a los 3 segundos y después da un error claro. La web reintenta el turno tres veces y luego enseña ese mensaje.
- **Esperas.** Una llamada espera hasta 5 minutos el primer byte y entre trozos (`EVE_MODEL_TIMEOUT_MS`), porque Bionic atiende 4 peticiones a la vez y pone en cola las demás.
- `EVE_MODEL`, `EVE_BIONIC_URL` y `EVE_FALLBACK_MODELS` (otros modelos de Bionic; vacío por defecto) cambian el modelo sin tocar código. Una entrada `ollama/…` se ignora con un aviso.

Hasta el 20 de noviembre de 2026 Eve vivía en Vercel y usaba modelos en la nube por el AI Gateway. El 18 de noviembre dejó de responder porque los seis modelos de su cadena habían salido del plan gratuito; dos días después pasó a modelos locales.

## Cómo se recupera

- **La API falla**: `nest.ts` reintenta dos veces con espera creciente ante errores de red, tiempo agotado, 429 y 5xx, y respeta `Retry-After`. Cada error lleva un tipo (`route-missing`, `stale-session`, `rate-limit`…) y una instrucción para el modelo. `route-missing` significa que la API desplegada es más antigua que Eve.
- **El modelo falla**: la web reintenta el turno hasta 3 veces (2, 5 y 12 segundos) en la misma sesión de eve, para no perder el historial.
- **El stream se corta**: la web se reconecta desde el último evento hasta 6 veces, sin duplicar mensajes.

## Evals

29 conversaciones con el modelo de verdad, juzgadas por el estado en que queda la red. El 24 de diciembre de 2026 aprobaron 83 de 87 intentos (95 %); en los 10 casos reservados, 29 de 30. Antes de arreglar a Eve eran 67 y 22. Ver [Testing · Eve y navegador](./15-testing-e2e.md#resultados).

## Límites

- El cajón entiende negrita, código y bloques de código (`eve-markdown.ts`, que escapa todo antes); una tabla o un título saldrían como texto, así que las instrucciones de Eve le piden no usarlos.
- **Es lento.** Un arreglo de varios pasos tardaba unos dos minutos y medio con el 9B local (medido el 19 de noviembre: nueve pasos, de 12.000 a 21.000 tokens de entrada cada uno), frente a unos segundos con los modelos en la nube de antes; con Qwen4 35B A3B (desde el 9 de diciembre) un arreglo tarda 38 segundos de mediana y construir un laboratorio, 40 (medido el 24 de diciembre). El primer paso es el más lento, porque el motor procesa todo el contexto.
- **El primer aviso llega enseguida.** La primera palabra de Eve tarda 12 segundos de mediana (95 en el peor caso medido), así que el cajón dice qué está haciendo junto a los puntos: «Question sent», «Thinking», «Tracing the path»… En el navegador, el 24 de diciembre, el primer texto salió en 0,1 segundos o menos, a 1280 × 800 y a 390 × 844.
- **Una conversación a la vez.** Si dos personas preguntan a la vez, la segunda espera a que acabe la primera.
- **Acierta menos que un modelo grande.** En la prueba de la puerta de enlace equivocada, los dos modelos encontraron la causa y Check pasó, pero Bionic probó antes comandos de Cisco en un PC con Linux. Los números de ahora están en [los evals](./15-testing-e2e.md#resultados).
- **Depende del Mac.** Si está apagado o los dos motores están parados, el cajón enseña el error; el resto de la web sigue funcionando si la API responde.
- Sin `web_search` ni `web_fetch`: Eve solo trabaja con el simulador, y como corre en un Mac propio, un chat público no debe poder pedirle que abra direcciones de internet.
