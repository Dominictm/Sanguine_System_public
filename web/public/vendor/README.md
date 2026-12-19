# `web/public/vendor/` — сторонние библиотеки, лежащие в репозитории

Приложение — локальный инструмент Рассказчика и обязано полностью работать
**без интернета**. Поэтому всё стороннее подключается только отсюда, никаких
`<script src="https://…">` в `public/index.html`.

## `d3.v7.min.js` — 7.9.0

Граф связей персонажей (`public/scripts/graph.js`). Используется небольшая часть
API — `select`, `drag`, `zoom`/`zoomIdentity`/`zoomTransform` и модуль force
(`forceSimulation`, `forceLink`, `forceManyBody`, `forceCenter`, `forceCollide`),
но берётся полная сборка: собственного бандлера в проекте нет, а один UMD-файл
не требует шага сборки ни у разработчика, ни у пользователя.

Обновление (руками, при необходимости — версия не обновляется автоматически):

```sh
curl -sSL -o web/public/vendor/d3.v7.min.js https://d3js.org/d3.v7.min.js
```

После обновления открыть вкладку с графом связей и убедиться, что узлы
раскладываются, тянутся мышью и зумятся — контракт `graph.js` завязан на
перечисленные выше функции.

Лицензия: ISC (Mike Bostock).

## Leaflet 1.9.4

Локальные `leaflet/leaflet.js` и `leaflet/leaflet.css` загружаются при открытии
карты территорий. CSS указывает на локальные `web/public/img/leaflet/`.
Дистрибутив получен из пакета `leaflet@1.9.4`. Лицензия BSD-2-Clause находится
в `leaflet/LICENSE`.

---

Шрифты вендорятся отдельно — `web/public/fonts/`, инструкция в шапке
`fonts/google-fonts.css`.
