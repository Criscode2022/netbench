---
title: Testing · visión
---

# Testing · visión

NetBench tiene **141 tests**. Los tests usan Vitest; los del motor no necesitan nada levantado, y los de la API levantan la aplicación Nest en un puerto aleatorio.

| Capa | Ficheros | Pruebas | Qué cubre |
| --- | --- | --- | --- |
| [Motor](./13-testing-unit.md) | 1 | 64 | Reenvío, CLI, perfiles de switch, VLAN, OSPF, DHCP, Wi-Fi, NAT, cables, los 48 laboratorios y el constructor |
| [API](./14-testing-integration.md) | 5 | 77 | Rutas HTTP, laboratorios de dos cuentas, sesiones de dos visitantes, límite de inicio de sesión, sesiones, tokens de Eve, idempotencia, límite de llamadas, Postgres tras un reinicio, el WebSocket |
| [Eve y navegador](./15-testing-e2e.md) | — | — | Lo que Eve responde y hace con un modelo de verdad (24 de diciembre de 2026: 83 de 87 intentos; en los casos reservados, 29 de 30); la web, a mano |
| [CI](./16-testing-ci.md) | — | — | GitHub Actions en cada push, y los tests como puerta de cada despliegue de la API |

## Comandos

```bash
npm test                          # motor y API
npm test -w @netbench/engine      # 64, sin nada levantado
npm test -w @netbench/api         # 77, la aplicación Nest en memoria
npm run build -w @netbench/engine # tsc --noEmit
npm run build -w @netbench/api    # tsc --noEmit
npm run test:evals                # las reglas de los evals y las guardas de Eve, sin modelo
npm run evals                     # los evals de Eve, con el modelo local; tardan unas horas
```

## Convenciones

- **El nombre es una frase del comportamiento**: «exercises fail as shipped and pass once their solution is applied», «get_path drop reason equals packet inspector reason».
- **El motivo exacto, no solo el resultado.** Un test de una caída comprueba la frase que devuelve el motor (`Interface Gi0/1 is administratively down`, `No subinterface for VLAN 20`), porque esa frase es lo que lee el alumno y lo que lee Eve.
- **El temario es un test.** Cada laboratorio incluido se valida, se arranca y se comprueba en cada ejecución. Añadir uno que no pase rompe los tests.
- **Sin mocks del motor.** La API se prueba con el motor real. Lo único que se sustituye es Postgres, por `MemoryPool`, que responde a las mismas consultas.
- **Los escenarios de Eve, dos veces.** Las situaciones de los evals se prueban también sin modelo: en el motor (que el motivo nombra la causa) y en la API (que las herramientas devuelven lo que Eve necesita). Si un eval falla, se sabe si fue el modelo o el sistema.

## Qué no está cubierto

- **La web no tiene tests automáticos.** Se comprueba con el build de producción, que verifica los tipos de las plantillas, y a mano en el navegador, a 390 × 844 y a 1280 × 800.
- **Los evals no corren solos**: necesitan el modelo local, tardan unas horas y su resultado depende del modelo. Sus reglas sí se prueban en cada push, sin modelo. Ver [los resultados](./15-testing-e2e.md#resultados).
