# Sanguine System

Локальный менеджер хроник V20 для Рассказчика. Начни с [рабочих правил и маршрута ролей](.claude/skills/agent-rules/SKILL.md), [контекста](doc/project-context.md) и [состояния сессии](doc/session-state.md). При смене клиента проверь [способ загрузки](.agent/adapter.md). Сверяй факты с источниками, обозначай гипотезы и непроверенные результаты.

Города и хроники хранятся в `cities/`, общие правила и библиотека — в `system/`. Сервер, интерфейс и тесты — в `web/`, обслуживающие скрипты — в `tools/`. Рабочие документы — в `doc/`, пользовательские — в `docs/`. Скилл затронутого модуля выбери по [проектному справочнику](.claude/project-reference.md) и обнови вместе с изменением его контракта.

Запуск из корня — `start.bat`. Безопасная проверка — `node --test --test-isolation=none web/tests/territory-map.test.js`. Полный набор и Selenium запускай по [testing](.claude/skills/testing/SKILL.md). Проверка схемы карточек — `node system/schema/validate_cards.js --strict`. Отдельного npm-скрипта линтера JavaScript нет. Для UI соблюдай офлайн-режим, токены тем, RU/EN и 44 × 44 CSS-пикселя на coarse pointer. Условия Dark Pack, атрибуция и порядок независимого ревью описаны в [CLAUDE.md](CLAUDE.md).

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
