---
title: Testing · CI
---

# Testing · CI

Hay dos sitios que prueban cada push: GitHub Actions, en cualquier rama, y el despliegue de la API, en `main`.

## GitHub Actions

`.github/workflows/ci.yml` corre con Node 24 y sin secretos: con `DATABASE_URL` vacío la API usa la memoria, y los tests de Postgres usan `MemoryPool`.

```bash
npm ci
npm run build -w @netbench/engine      # tsc --noEmit
npm run build -w @netbench/api         # tsc --noEmit
npm test -w @netbench/engine
npm test -w @netbench/api
npm run build -w @netbench/web         # con las plantillas en modo estricto
npm run build -w @netbench/eve-agent   # eve build
```

Un rojo aquí avisa, pero no para el despliegue de la web ni el de Eve: la plataforma construye cada push a `main` sin mirar GitHub Actions.

## Los tests como puerta del despliegue

Cada push a `main` hace que una plataforma de hosting propia clone el repositorio y construya `netbench-api`. Como la API corre con `tsx` y no se compila, su paso de build es:

```bash
npm test -w @netbench/engine && npm test -w @netbench/api
```

| Paso | Qué para |
| --- | --- |
| `npm ci` del motor y la API | Un lockfile desfasado |
| Tests del motor | Una regla de reenvío rota, un laboratorio del temario que no pasa o cuyo parche no lo arregla |
| Tests de la API | Una ruta rota, un token de Eve que deja de exigirse, una idempotencia que aplica dos veces |

Si algo falla, ese commit queda como fallido y la API anterior sigue sirviendo. El resultado está en el panel de la plataforma y en `GET /api/health` (`version` es el commit que sirve).

## Lo que no cubre

- **La web y Eve no pasan por esa puerta.** Son otros dos proyectos de la misma plataforma, y su build no corre los tests. Un commit que solo toca `apps/web` llega a producción aunque el motor esté roto, porque el build de Angular no importa el motor; GitHub Actions lo marca en rojo.
- **Los evals** no corren solos, porque necesitan el modelo del Mac. GitHub Actions prueba sus reglas sin modelo (ver [Testing · Eve y navegador](./15-testing-e2e.md)).
