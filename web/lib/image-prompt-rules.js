'use strict';

// Shared instructions for portrait and location prompts. Keep the generation
// contracts endpoint-specific; this module contains only reusable visual rules.
const PORTRAIT_NEGATIVE_PROMPT = 'photorealistic photo, hyperrealistic photograph, anime, cartoon, flat illustration, plastic skin, 3D render, CGI, watermark, text overlay, blurry, low quality, artifacts, deformed anatomy, extra limbs, oversaturated colors, bright white background, cracked skin, marble skin, stone texture skin, nebula background, galaxy background, cosmic energy background, swirling portal background';
// Эпоха из негатива убрана (location-image-quality FR5): «modern post-2010 elements» гнало модель
// в абстракцию — период называется позитивом, годом города. Псевдобуквы на вывесках и табло
// («gibberish text») штатный «text overlay» не ловит — на замерах табло терминала покрывались мусором.
const LOCATION_NEGATIVE_PROMPT = 'daytime, sunlight, crowds of people, faces in foreground, anime, cartoon, flat lighting, low quality, blurry, text overlay, gibberish text, garbled lettering, distorted letters, watermark, oversaturated colors, 3D plastic render, deformed';

// Негатив районов — тот же список без «daytime» и «flat lighting»: правила районов
// (DISTRICT_IMAGE_RULES ниже) разрешают «neutral overcast daylight», когда ночь контекстом не
// подтверждена, и запрещать день тем же запросом значит тянуть модель в две стороны. «sunlight»
// остаётся: пасмурный день прямого солнца не даёт. Производим из списка локаций, чтобы при
// правке негатива локаций район не отставал.
const DISTRICT_NEGATIVE_DROP = new Set(['daytime', 'flat lighting']);
const DISTRICT_NEGATIVE_PROMPT = LOCATION_NEGATIVE_PROMPT.split(', ').filter(w => !DISTRICT_NEGATIVE_DROP.has(w)).join(', ');

// ── Якоря предметности (location-image-quality FR2) ───────────────────────────────────────────
// Признаки, по которым место опознаётся на картинке: без них модель рисует «атмосферу вообще»
// (замер §7 спеки: разница между прогонами 4 и 5 — только якорь). Подбираются по «Типу», затем
// по «Названию» карточки. Порядок важен — конкретное раньше общего: «паркинг» до «парка»,
// «усадьба» до «сада», «аэропорт» до «порта». Короткие корни («бар», «порт», «сад», «док», «мост»,
// «парк», «клуб») ограничены lookaround'ами: \b в JS считает буквами только латиницу и на кириллице
// не работает, а без границы «городок» уходил в порт, «Помост» — в мост, «Технопарк» — в парк,
// «Клубок» — в клуб. Цена границы — падежи («в клубе», «мосты») якоря не получают: поля «Тип»
// и «Название» карточки пишутся в именительном.
const PLACE_ANCHORS = [
  { re: /аэропорт|airport/i, anchor: 'airport terminal building, jet bridges and parked airliners, departures concourse' },
  { re: /метро|подземк|metro|subway|underground station/i, anchor: 'underground metro station, tiled platform beside a tunnel mouth, turnstiles and platform signage' },
  { re: /вокзал|железнодорожн|railway|train station|станци/i, anchor: 'railway station hall, platforms under a steel train shed, departure boards and waiting benches' },
  { re: /собор|церк|часовн|базилик|монастыр|cathedral|church|chapel|abbey/i, anchor: 'church interior with stone vaults and pointed arches, stained glass windows, altar and rows of pews' },
  { re: /кладбищ|некропол|склеп|мавзолей|cemetery|graveyard|crypt/i, anchor: 'cemetery with rows of stone tombstones and family crypts, wrought-iron gates, bare winter trees' },
  { re: /катакомб|туннел|тоннел|коллектор|канализац|catacomb|tunnel|sewer/i, anchor: 'underground stone tunnel with a low vaulted ceiling, damp brick walls, a narrow passage receding into darkness' },
  { re: /клуб(?![а-яё])|дискотек|nightclub|\bclub\b/i, anchor: 'nightclub interior with a dance floor and DJ booth, bar counter along the wall, coloured stage lighting rigs' },
  // Ратуша — до отеля: парижская «Отель-де-Виль» (Hôtel de Ville) — мэрия, а не гостиница.
  { re: /ратуш|мэри|муниципалитет|town hall|city hall|h[oô]tel[\s-]*de[\s-]*ville|отель[\s-]*де[\s-]*вил/i, anchor: 'town hall facade with an ornate stone frontage, arched windows and a clock, flagpoles above a paved forecourt' },
  { re: /отел|гостиниц|хостел|hotel|hostel/i, anchor: 'hotel lobby with a reception desk and key racks, luggage trolley, upholstered armchairs and a staircase' },
  { re: /(?<![а-яё])бар(?![а-яёa-z])|паб(?![а-яё])|пивн|кафе|бистро|рестора|brasserie|\bbar\b|\bpub\b|caf[eé]|restaurant/i, anchor: 'bar interior with a long counter and lit bottle shelves, bar stools, small tables and low lamps' },
  { re: /больниц|клиник|госпитал|морг|лазарет|hospital|clinic|morgue/i, anchor: 'hospital corridor with gurneys and medical equipment, examination room doors, cold ceiling lights' },
  { re: /театр|опер|концертн|филармон|мюзик-?холл|theatre|theater|opera|concert hall/i, anchor: 'theatre auditorium with tiered balconies and rows of velvet seats, proscenium stage and heavy curtain' },
  { re: /музей|галере|museum|gallery/i, anchor: 'museum gallery with framed exhibits along the walls, glass display cases and plinths, picture lighting' },
  { re: /библиотек|архив|book ?shop|library|archive/i, anchor: 'library hall with tall bookshelves and sliding ladders, long reading tables with desk lamps' },
  { re: /завод|фабрик|(?<![а-яё])цех|склад|промышленн|мастерск|factory|warehouse|workshop|industrial/i, anchor: 'industrial hall with steel gantries and machinery, bare concrete floor, high windows and roller shutter doors' },
  // Набережная — до порта: это городская каменная набережная с парапетом, а не грузовой терминал.
  { re: /набережн|embankment|riverside|riverbank/i, anchor: 'stone river embankment with a quay wall and iron railings, moored barges below, bridges receding into the distance' },
  { re: /(?<![а-яё])порт(?![а-яё])|портов|прича|гавань|(?<![а-яё])док[аи]?(?![а-яё])|harbou?r|\bdock|quay(?!side street)/i, anchor: 'harbour quay with moored ships and gantry cranes, bollards and mooring ropes, stacked containers' },
  { re: /(?<![а-яё])мост(?![а-яё])|виадук|bridge|viaduct/i, anchor: 'bridge over water with its span and piers visible, railings and roadway lamps, the city skyline beyond' },
  { re: /рынок|рынк|базар|market|bazaar/i, anchor: 'market hall with rows of trading stalls under a canopy, produce crates and hanging scales' },
  { re: /паркинг|парковк|стоянк|гараж|parking|garage/i, anchor: 'multi-level concrete parking garage with marked bays and parked cars, ramps and a pipe-lined ceiling' },
  { re: /особняк|усадьб|поместь|вилл|дворец|mansion|manor|estate|palace/i, anchor: 'stone mansion facade with a columned portico and tall windows, carriage drive and iron gates' },
  { re: /полиц|комиссариат|участок|жандарм|police|precinct|gendarmerie/i, anchor: 'police station interior with a duty desk and notice boards, office cubicles, holding cell bars' },
  { re: /(?<![а-яё])парк(?![а-яё])|сквер|ботаническ|(?<![а-яё])сад(?![а-яё])|\bpark\b|garden/i, anchor: 'city park with gravel paths between old trees, benches and cast-iron lamp posts, a wrought-iron fence' },
];

/**
 * Якорь предметности по типу/названию места. Значения проверяются по порядку: «Тип» карточки,
 * затем «Название». Совпадения нет — null, промт строится как раньше (FR2).
 * @param {...string} values
 * @returns {string|null}
 */
function anchorFor(...values) {
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (!s) continue;
    const hit = PLACE_ANCHORS.find(a => a.re.test(s));
    if (hit) return hit.anchor;
  }
  return null;
}

const LOCATION_PROMPT_STRUCTURE = `# LOCATION IMAGE PROMPT RULES
Write the image prompt entirely in English. Build a coherent gothic-noir image from the location description and confirmed city context; do not add unsupported historical claims.
- The positive prompt has exactly three labeled blocks: Place, Light and Atmosphere, Style.`;

const LOCATION_CARD_IMAGE_RULES = `${LOCATION_PROMPT_STRUCTURE}
Use one viewpoint and photorealistic architectural photography. Exclude blood and violence.`;

const LOCATION_IMAGE_RULES = `${LOCATION_PROMPT_STRUCTURE}
- In Place, name the exact place type in the first sentence and make it unmistakable from its defining visible features. An airport must visibly read as an airport (terminal facade or concourse, check-in or gate signage shapes without readable text, jet bridges, apron, parked aircraft, runway lights); a generic parking garage, road, or industrial building is not an acceptable substitute. Choose only features that fit the card and viewpoint.
- Describe one specific viewpoint and a readable composition: the main subject occupies the frame, with its key identifying features visible. Avoid empty foreground dominating the image, abstract architecture, and generic city backdrops.
- Keep the scene to one primary place and a small number of supporting details. Do not turn a named venue into an unrelated location to satisfy mood or style.
- ONE SCENE ONLY: either an interior or an exterior, never both in the same prompt. Do not chain several vantage points ("interior and exterior of…", "a view of the approach road…") — one image shows one place from one viewpoint. Other views of the same location belong to separate prompts.
- LENGTH: keep the positive prompt under about 70 significant words, and put the identifying features of the place in its first 20 words. The image model only reads the prompt in 77-token chunks — anything pushed to the tail stops steering the frame.
- STYLE IS PHOTOREALISTIC: write it as photorealistic architectural photography — real lens, real materials, real light. Do not use painterly, illustrated, concept-art, matte-painting, or "digital painting" wording.
- Use a deliberate palette: primary hue, supporting secondary hue, and one restrained accent.
- State a plausible time of night and its lighting effect when the description supports one. Do not turn dusk into daylight.
- Set a clear mood and let it guide light, color, and composition.
- Match architectural detail and period to the supplied location and city facts. If the era is unknown, describe visible architecture without assigning a period.
- Specify lens and depth of field only when they improve the requested composition; keep film grain subtle or omit it.
- Prioritize atmosphere, architecture, or details according to the location's purpose.
- Include the standard location negative prompt: ${LOCATION_NEGATIVE_PROMPT}.
- Do not add blood, gore, wounds, or violence to the image prompt.
- Put image-prompt instructions and output in English; the location card itself remains in Russian.`;

const DISTRICT_IMAGE_RULES = `# DISTRICT IMAGE PROMPT RULES
Write the image prompt entirely in English. Depict a whole urban district as a coherent, recognizable wide establishing view, not one venue or building.
- Use exactly three labeled blocks: District, Light and Atmosphere, Style.
- In District, identify the district's documented character and visible building/street mix first. Use a high or elevated viewpoint that shows multiple blocks, street patterns, rooftops, and a distant skyline; establish a clear foreground, middle distance, and background.
- Translate only the supplied description and city facts into visible details. Do not invent decay, neon, rain, a historical era, landmarks, or a specific architectural style without support. If details are sparse, make a plausible ordinary city panorama rather than a collage of gothic clichés.
- Keep buildings and streets legible at district scale. Avoid a single close-up facade, isolated landmark, empty road, parking structure, or abstract skyline.
- Set night only when supported by the city/chronicle context; otherwise use the card's stated time or neutral overcast daylight. Pick lighting and weather that clarify the district's character.
- Use a restrained palette, coherent atmospheric perspective, realistic urban proportions, and a cinematic wide composition. No foreground people; distant figures only if useful.
- Do not include readable text, logos, brands, blood, gore, or violence. Return a concise, concrete prompt, not a list of genre clichés.`;

const CHARACTER_CARD_IMAGE_RULES = `Write an English portrait from the documented appearance in three blocks: character, lighting and atmosphere, style. Use an abstract single-hue color wash, painterly brushwork, sharp face and eyes, and a 1023x1537 vertical composition. Exclude gore, wounds and violence.`;

const CHARACTER_IMAGE_RULES = `# CHARACTER IMAGE PROMPT RULES
- Match clothing and styling to the character's documented era and role. If dates are missing, use the documented setting and appearance without inventing a precise historical period.
- Let documented motives and personality shape expression and body language; do not invent motives when the card has none.
${CHARACTER_CARD_IMAGE_RULES}
- Keep Block 2 an abstract color-wash background, never a location. A known key location may influence only its dominant hue, not add buildings, interiors, landscapes, or recognizable places.
- Keep clan accent restricted to rim light/background tint; never alter skin, eyes, or hair to match it.
- Exclude blood, gore, wounds, injuries, and violence from the positive prompt.
- Shared negative prompt: ${PORTRAIT_NEGATIVE_PROMPT}.`;

module.exports = { CHARACTER_CARD_IMAGE_RULES, LOCATION_CARD_IMAGE_RULES, PORTRAIT_NEGATIVE_PROMPT, LOCATION_NEGATIVE_PROMPT, DISTRICT_NEGATIVE_PROMPT, LOCATION_IMAGE_RULES, DISTRICT_IMAGE_RULES, CHARACTER_IMAGE_RULES,
  PLACE_ANCHORS, anchorFor };
