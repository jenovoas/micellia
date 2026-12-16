# AGENTS — Micelia

Contexto para agentes que trabajen en este repositorio. La memoria operativa compartida vive en `../personalvault/`: leer `HANDOFF.md` primero si hay acceso; si no lo hay, declararlo en vez de suponer. `PIZARRA.md`, `README.md` e `INTEGRACION.md` contienen registros históricos y documentación conceptual; no son instrucciones operativas vigentes.

## Estado operativo y alcance

- No hay destino de producción confirmado para Micelia en estas notas: `micelia.pinguinoseguro.cl` no tiene servicio, vhost, contenido ni certificado definidos.
- El target `deploy-fenix` de `system/Makefile` es legado. No ejecutarlo, ni aprovisionar, ni modificar DNS, TLS, proxy o firewall sin autorización explícita para esa acción concreta y plan de reversión.
- La presencia de un script o target en el repo no equivale a autorización.

## Estructura y verificación

- Workspace Rust en `system/` con miembros `cortex`, `firmware`, `firmware-sim` y `s60` (`system/Cargo.toml`).
- `make -C system check` (`cargo check`), `make -C system test` (`cargo test`), `make -C system build` (`cargo build --release`); todos con `PYO3_USE_ABI3_FORWARD_COMPATIBILITY=1`.
- Dashboard estático y biblioteca en `system/dashboard/`; artículos en `system/dashboard/docs/`; páginas SEO con `node system/dashboard/scripts/build-seo-pages.mjs` (`build-seo`).
- Contenedor: `Dockerfile` y `compose.yaml` en la raíz; `build-image` usa `podman build -f ../Dockerfile ..` desde `system/`.
- Grafo de código: MCP global `codebase-memory-mcp` (índice central en `~/Proyectos/.codebase-memory`); no exigir herramientas anteriores.

## Reglas de dominio (no romper)

- Telemetría Yatra S60: toda lectura de sensores (temperatura, humedad, CO₂) se procesa en base sexagesimal mediante la librería interna `system/s60/`.
- Rangos fúngicos ideales a destacar en la UI: humedad 85–95 %, CO₂ < 900 ppm, temperatura 18–22 °C.
- Ledger TruthSync: cada pedido y cambio de despacho se firma con SHA-256 encadenado y se guarda en la tabla `truthsync_orders` de PostgreSQL.
- Cortex ML: regresión por mínimos cuadrados en Rust (`system/cortex/src/lib.rs`) expuesta por PyO3; en Linux con Python 3.14 exigir `PYO3_USE_ABI3_FORWARD_COMPATIBILITY="1"`.
- UI: verde bosque profundo con acentos oro crema `#c3b59f`; flujo de adulto mayor con pedido por WhatsApp del Pack Adulto Mayor 500 g y mensaje pre-redactado.

## Git y cierre

- Inspeccionar `git status` antes de editar; no tocar cambios ajenos ni commitear trabajo en progreso de otro agente.
- No crear commits ni push sin petición explícita del dueño.
- Si queda trabajo abierto, registrarlo en `../personalvault/HANDOFF.md` (en sitio) y señalar qué está verificado localmente y qué no.

## Rigor

- Cero especulación: contrastar afirmaciones con código fuente, documentación oficial o salidas reales; si falta un dato, pedirlo.
- Sin condescendencia: señalar errores técnicos con la evidencia correspondiente; respuestas en español técnico directo.
