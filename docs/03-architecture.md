---
title: Arquitectura
---

# Arquitectura

## Las piezas

```
Navegador (Angular)  --REST, cada 1,5 s el estado-->  API Nest  -->  Engine (uno por sesión)
                                                         |
Cajón de Eve  --NDJSON-->  Eve (mismo Mac)  --HTTP-->  /api/eve/tools/*
                               |
                    Model Guard (Pack of Pups)      
                                                         |
                                                      Postgres (Neon): usuarios y laboratorios
```

| Pieza | Dónde corre | Por qué ahí |
| --- | --- | --- |
| Web (Angular) | Cloudflare Pages, estática, publicada por la plataforma de hosting como `netbench.cristiancode.dev` | Son ficheros; un CDN basta, y sigue en pie con el Mac apagado |
| Eve | Un proceso de Node en el mismo Mac, publicado como `netbench-eve.cristiancode.dev` | El modelo es local (Pack of Pups vía Model Guard), así que Eve va donde está; llama a la API por la red local del Mac |
| API + motor | Un proceso de Node en un Mac propio, publicado como `netbench-api.cristiancode.dev` | El motor guarda cada laboratorio en memoria y lo hace avanzar en el tiempo; no cabe en una función de 10 segundos |
| Postgres | Neon | Cuentas y laboratorios guardados |

## El motor es la fuente de verdad

`packages/engine` no sabe nada de HTTP ni de Angular. Expone una clase `Engine` con lo que hace falta para enseñar redes:

| Método | Qué hace |
| --- | --- |
| `exec(deviceId, line)` | Ejecuta una línea en la terminal de un equipo y devuelve salida, prompt, error y los eventos de paquete que produjo |
| `getPath(src, dst, proto, family)` | La ruta de un paquete salto a salto. Si no llega, el último evento es la caída con su motivo; nunca hay una caída silenciosa |
| `check()` | Las comprobaciones del laboratorio: ping, SSH, asociación Wi-Fi, concesión DHCP, vecindad OSPF |
| `getState()` | Equipos, interfaces con su par y su estado, enlaces y los últimos 80 paquetes |
| `toLab()` | El laboratorio vivo como JSON, para guardarlo o compartirlo |

La API, la web y Eve usan esos mismos métodos. Por eso el motivo de una caída es idéntico en el inspector de paquetes, en Troubleshoot y en lo que lee Eve con `get_path`: hay un test que lo comprueba.

## Una sesión

1. `POST /api/sessions` con un `labId` del temario o un laboratorio entero. La API crea un `Engine`, ejecuta las líneas de arranque de cada equipo y devuelve `sessionId` y el estado.
2. La web pinta el estado. Cada cambio del usuario (cable, equipo, mover) va por `POST /sessions/:id/edit`; cada comando, por `POST /sessions/:id/cli`.
3. Mientras la sesión está abierta, la web lee el estado cada 1,5 segundos y pasa al lienzo los paquetes que no ha visto. En local, en vez de eso, hay un WebSocket en `/ws` que empuja el estado cada segundo.
4. La sesión vive en memoria. Si la API se reinicia, la siguiente llamada devuelve `404 session not found`, y la web reabre el último laboratorio guardado en una sesión nueva, sin que el usuario haga nada.

### Por qué en producción no hay socket

La API se publica a través de una plataforma de hosting propia: Cloudflare recibe la petición y la manda por Tailscale Funnel a un proceso del Mac. Cuando se montó, en noviembre de 2026, ese camino no dejaba pasar WebSockets, y la web se hizo para no necesitarlos: fuera de localhost `WS` es `null`, y lee el estado en vez de esperar a que se lo empujen. Hoy la dirección pública sí los acepta (comprobado el 27 de diciembre de 2026), pero la web sigue leyendo por HTTP. El cliente envía el comando por HTTP igualmente cuando el socket no está, así que el resultado es el mismo con una petición más cada 1,5 segundos. La API deja que el navegador guarde el preflight de CORS 10 minutos, para que cada lectura sea una sola petición. Ver [Decisiones](./09-decisions.md).

## Eve dentro de la arquitectura

Eve no habla con el motor directamente. Sus herramientas son llamadas HTTP a `/api/eve/tools/*`, que usan el id de sesión que la web manda en cada mensaje. Las que cambian algo (`apply_device_config`, `apply_lab_patch`, `build_lab`) necesitan un `confirmToken` que la API emite con `POST /api/eve/tools/confirm` y que solo vale una vez, más una `idempotencyKey` para que un reintento no aplique dos veces el mismo cambio. Ver [Eve](./18-eve.md).

## Qué pasa si algo cae

| Cae | Qué sigue funcionando |
| --- | --- |
| La API | La web carga y enseña el último laboratorio guardado en el navegador; los comandos fallan con «Cannot reach the lab API» y el pie lo dice |
| Postgres | Invitados y laboratorios en memoria; iniciar sesión y «My labs» fallan |
| Eve o Model Guard | Todo menos el cajón de Eve: en unos segundos dice «The local model is unavailable…» y reintenta el turno tres veces |
| Ese Mac | La web, que está en Cloudflare; la API y Eve no, porque viven en él |
