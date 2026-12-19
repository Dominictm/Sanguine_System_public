# Правила промтов для локаций

## Структура папок

**Локации в пределах города** (`<slug>` — ASCII-слаг):
```
cities/<город>/locations/district_NN/<район>/<локация>/<локация>.md
```

**Локации вне города** (другие места, внегородские события модуля):
```
cities/<город>/locations/Другие/<модуль>/<локация>/<локация>.md
```

> Пример: «Замок в Провансе» для модуля `proval_v_provanse` →
> `cities/paris/locations/Другие/proval_v_provanse/zamok_v_provanse/zamok_v_provanse.md`

Формат карточки — **одинаковый** для обоих случаев. Промт адаптируется под реальное место и время суток (если не ночь — указать явно).

---

## Эталонный стиль — задаётся городом

Визуальная идентичность локаций (палитра, освещение, архитектура, время суток) — **городская специфика**: определяется в `cities/<город>/rules/`. Общая трёхблочная структура и обязательные элементы ниже — каркас, в который подставляются городские значения. Пример городской палитры приведён для Парижа.

> Париж 2010: ночь без дневного света, мокрые поверхности, янтарь vs холодная синь, Haussmann/брусчатка, атмосферный туман, без толпы, кинематографичная композиция; референсы — ночные фото Парижа + VtM: Bloodhunt + нуар. Полный эталон — [`cities/paris/rules/paris_canon.md`](../../cities/paris/rules/paris_canon.md).

---

## Отдельная локация

Начинай блоки на отдельных строках с точных меток `Place:`, `Light and Atmosphere:` и `Style:`. Укажи тип места и его узнаваемые признаки в начале. Выбери один ракурс и одну сцену. Опирайся на карточку, ключевые точки и правила города. Добавляй только признаки, видимые с указанного ракурса. Для фасада собора используй видимые детали экстерьера. Опиши эпоху через подтверждённые детали. Стиль — фотореалистичная архитектурная фотография, естественные материалы, оптика и освещение. Ориентир — до 70 значимых слов. Для карточки используй разделы позитивного и негативного промтов. Стандартный негатив локации задаёт LOCATION_NEGATIVE_PROMPT в web/lib/image-prompt-rules.js.

Пример для карточки с видом на фасад собора:

```text
Place: Stone cathedral facade seen from the square, with pointed portals and a rose window above.
Light and Atmosphere: Amber streetlamps pick out the carved stone against a blue dusk sky.
Style: Photorealistic architectural photography, eye-level framing and restrained contrast.
```

## Панорама района

Начинай блоки на отдельных строках с точных меток `District:`, `Light and Atmosphere:` и `Style:`. В начале опиши широкий ракурс с высоты, несколько кварталов и дальний горизонт в кадре. Сохрани рисунок улиц и видимость крыш. Определи эпоху и освещение по данным района и города. При отсутствии указаний о времени подходит нейтральный пасмурный день. Держи передний план свободным и сохраняй читаемость городской застройки.

```text
District: An elevated view across several residential blocks, with intersecting streets, tiled roofs and a distant skyline.
Light and Atmosphere: Neutral overcast daylight keeps the streets and rooftops legible.
Style: Photorealistic urban panorama, natural perspective and muted colors.
```
