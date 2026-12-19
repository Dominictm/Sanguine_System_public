'use strict';

// Shared instructions for portrait and location prompts. Keep the generation
// contracts endpoint-specific; this module contains only reusable visual rules.
const PORTRAIT_NEGATIVE_PROMPT = [
  'anime, manga, cartoon, flat illustration, cel shading, exaggerated stylization, CGI, 3D render, game screenshot',
  'plastic skin, wax figure, doll-like face, beauty filter, excessive retouching, unnatural skin gloss, cracked skin, marble skin',
  'deformed anatomy, incorrect proportions, distorted face, crossed eyes, malformed hands, extra fingers, missing fingers, fused fingers, extra limbs, floating accessories',
  'thick impasto on the face, coarse brushstrokes over facial features, excessive canvas texture, muddy details, oversharpening, artificial HDR, excessive bloom',
  'flat lighting, harsh highlights, overexposed face, crushed facial details, oversaturated colors, neon colors, bright white background',
  'recognizable background objects, detailed architecture, landscape, interior, galaxy, portal, magical aura, glowing particles',
  'sexualized presentation, inappropriate age depiction, revealing clothing beyond the description, graphic violence, gore',
  'watermark, text overlay, logo, signature, frame, collage, multiple characters, blurry, low resolution, compression artifacts',
].join(', ');

const PORTRAIT_REALISM_STYLE = 'Cinematic dark gothic realism, psychological horror atmosphere, photographic facial anatomy rendered as refined digital oil painting. Slate-blue highlights, charcoal blacks and deep oxblood red. Preserve natural skin pores, fine hair strands, fabric weave and worn surfaces where visible. Keep the face and eyes crisp, with softer painterly edges on clothing and in the background. Vertical 2:3 portrait, 1024x1536.';
const PORTRAIT_PAINTED_STYLE = 'Expressive dark fantasy oil painting, European gothic noir, visible traditional brushwork and layered pigment, carefully defined face and eyes, loose brushwork on clothing and background, rich charcoal shadows and restrained color accents, fine-art portrait, vertical 2:3, 1024x1536.';
const PORTRAIT_LIGHTING = 'Low-key chiaroscuro. A cold steel-blue key light from above and to one side catches the face and shoulder; the far side and lower silhouette fall into deep shadow, with the eyes and facial structure still legible. Behind the head and shoulders, scraped layers of deep oxblood-red pigment and faint, irregular brush marks fade into an empty charcoal-black background with darkened edges.';

// English color-family phrases for the AI prompt's lighting/background accent (Block 2),
// keyed by clan. Mirrors the hex identity of CLAN_COLORS in web/public/scripts.js (the
// decorative modal-tint palette) so a clan reads as the same color in the UI and in the
// generated portrait — not canonical, purely a visual-consistency device across all images.
const CLAN_PROMPT_ACCENT = {
  'Асамиты':              'deep blood-red',
  'Бруха':                'burnt rust-orange',
  'Вентру':                'deep steel-blue',
  'Гэнгрел':               'earthy ochre-brown',
  'Джованни':              'dark muted plum-grey',
  'Ласомбра':              'deep indigo-black',
  'Малкавиан':             'vivid violet-purple',
  'Носферату':             'murky olive-green',
  'Равнос':                'warm amber-orange',
  'Последователи Сета':    'golden mustard-amber',
  'Тореадор':              'rose-crimson pink',
  'Тремер':                'deep violet-magenta',
  'Тзимище':               'dark oxblood-red',
  'Баали':                 'near-black blood-red',
  'Дочери Какофонии':      'slate blue-grey',
  'Каппадокийцы':          'ashen grey',
  'Капподакийцы':          'ashen grey', // Встречается в старых карточках как вариант написания.
  'Нагараджа':             'burnt sienna-brown',
  'Салубри':               'deep teal-blue',
  'Самеди':                'dark plum-purple',
  'Серпанты Света':        'dull olive-yellow',
};

function portraitAccent(clan) {
  return Object.hasOwn(CLAN_PROMPT_ACCENT, clan) ? CLAN_PROMPT_ACCENT[clan] : 'deep blood crimson';
}

function buildPortraitPrompt(character, accent) {
  return [
    `[Блок 1] ${character.trim()} Natural anatomy, believable proportions and distinctive facial identity.`,
    `[Блок 2] ${PORTRAIT_LIGHTING} A faint ${accent} rim accent is confined to the outer silhouette.`,
    `[Блок 3] ${PORTRAIT_REALISM_STYLE}`,
  ].join('\n');
}
// Эпоха из негатива убрана (location-image-quality FR5): «modern post-2010 elements» гнало модель
// в абстракцию — период называется позитивом, годом города. Псевдобуквы на вывесках и табло
// («gibberish text») штатный «text overlay» не ловит — на замерах табло терминала покрывались мусором.
const LOCATION_NEGATIVE_PROMPT = [
  'daytime', 'sunlight', 'flat lighting', 'crowds of people', 'faces in foreground', 'visible supernatural creatures',
  'anime', 'manga', 'cartoon', 'comic book', 'illustration', 'watercolor', 'oil painting', 'painterly brushstrokes',
  'low poly', 'isometric', 'miniature', 'diorama', 'plastic textures', 'obvious CGI', 'video game screenshot',
  'studio lighting', 'excessive bloom', 'excessive lens flare', 'oversaturated colors', 'excessive neon',
  'cyberpunk aesthetic', 'exaggerated orange and teal grading', 'crushed blacks', 'overexposed highlights',
  'excessive fog', 'artificial smoke', 'unrealistic reflections', 'excessive HDR', 'fisheye distortion',
  'warped perspective', 'distorted architecture', 'impossible geometry', 'floating objects', 'duplicated objects',
  'repeating textures', 'unrealistic scale', 'inconsistent lighting', 'visual clutter', 'anachronistic objects',
  'tourist postcard', 'glossy tourism advertising', 'pristine showroom finish', 'even landmark floodlighting',
  'low resolution', 'blurry', 'compression artifacts', 'text overlay', 'gibberish text', 'garbled lettering',
  'distorted letters', 'subtitles', 'interface elements', 'logo', 'watermark', 'decorative borders', 'collage', 'split screen',
].join(', ');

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
  { re: /собор|церк|часовн|базилик|монастыр|cathedral|church|chapel|abbey/i, anchor: 'church or cathedral, stonework, pointed arches and stained glass visible from the chosen viewpoint' },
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

const LABELS = {
  character: ['[Блок 1]', '[Блок 2]', '[Блок 3]'],
  location: ['Place:', 'Light and Atmosphere:', 'Style:'],
  district: ['District:', 'Light and Atmosphere:', 'Style:'],
};

function validPositivePrompt(kind, value) {
  if (typeof value !== 'string' || !Object.hasOwn(LABELS, kind)) return false;
  const labels = LABELS[kind];
  const lines = value.trim().split(/\r?\n/);
  const markers = lines.map((line, i) => ({ line: line.trim(), i })).filter(({ line }) =>
    /^(?:\[Блок\s*\d+\]|#{1,6}\s|[A-Za-z][A-Za-z /&-]{0,35}:)/iu.test(line));
  if (markers.length !== labels.length || markers[0].i !== 0) return false;
  return markers.every(({ line, i }, index) => {
    if (!line.startsWith(labels[index])) return false;
    const body = [line.slice(labels[index].length), ...lines.slice(i + 1, markers[index + 1]?.i)].join(' ').trim();
    return !/\b(?:Place|District|Light and Atmosphere|Style):|\p{Script=Cyrillic}|\[\s*[^\]]+\]|<[^>]+>/u.test(body)
      && !/^(?:[\p{P}\s]|n\/a|tbd|placeholder|none|prompt|todo)+$/iu.test(body)
      && (body.match(/\p{Script=Latin}+/gu) || []).length >= 2
      && (body.match(/\p{Script=Latin}/gu) || []).length >= 10;
  });
}

function parsePositivePrompt(kind, text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const value = JSON.parse(match[0])?.positive;
    return validPositivePrompt(kind, value) ? value.trim() : null;
  } catch {
    return null;
  }
}

const URBAN_NOIR_RULES = `
- Cover eight components within the three labeled sections. The first section contains the named setting (place type, geography, known period and time of day), environment and composition. Light and Atmosphere contains mood and supported weather, then practical lighting and palette. Style contains the shared visual style, materials and textures, then camera and image quality.
- Aim for 150–250 words in the positive prompt. Put the defining subject and its visible features in the first 20 words. Use the additional space for the scene's layout, identifiable architecture, materials and light sources rather than repeated style terms.
- Use cinematic urban gothic and dark noir photorealism. Show the city from its exposed, neglected edges: recessed entrances, closed shutters, service ways, fenced boundaries and stretches of darkness. Place familiar landmarks in a believable lived-in setting rather than centering polished tourist views. Convey threat through isolation and limited visibility. No visible people by default, supernatural creatures, occult effects, blood, gore or violence.
- For night scenes, use an almost black sky, deep charcoal shadows and pools of uneven, practical lighting. In a period city, prefer isolated amber sodium street lamps, a cold utility spill or an occasional dim window over even facade lighting. Show fractured reflections only on damp surfaces, with enough local detail to read the layout. In interiors, use sparse practical lamps and dark glazing or doorways.
- Include several plausible traces of use that register in the foreground: damp grit, patched asphalt, dirty joints, rust streaks, litter caught at fences, layers of torn posters and non-readable graffiti on shutters, utility boxes or retaining walls. Put the wear on surfaces that would plausibly accumulate it. In protected monuments and interiors use scuffs, dirt along thresholds, worn hardware and shadowed maintenance edges. Keep the main subject identifiable and avoid painting graffiti across protected interiors or inventing dereliction everywhere.
- Use photorealistic architectural photography with a natural wide-angle perspective, clear foreground, middle distance and background, subtle analog film grain and restrained color grading. Use a horizontal composition near 16:9 (1344x768). No readable text, logos, watermarks, borders or panels.
- Adapt the grit to the setting: dirty stair treads and worn hardware in a refined interior, concrete and isolated utility lights underground, restrained crimson near a shuttered nightclub, aged stone in a Gothic chapel, or wet soil and weathered railings in a park. Light dampness and post-rain surfaces are appropriate when plausible; reserve severe decay, active rain, heavy fog and vivid neon for scenes that support them.`;

const LOCATION_IMAGE_RULES = `# LOCATION IMAGE PROMPT RULES
Write in English using the card and confirmed city context. Start each section on its own line with the exact labels Place:, Light and Atmosphere:, Style:.
- In Place, name the exact place type in the first sentence and make it unmistakable from its defining visible features. An airport must visibly read as an airport (terminal facade or concourse, check-in or gate signage shapes without readable text, jet bridges, apron, parked aircraft, runway lights); a generic parking garage, road, or industrial building is not an acceptable substitute. Choose only features that fit the card and viewpoint.
- Choose one specific viewpoint, normally at human eye level with a natural 28–35 mm lens perspective. Keep the main subject and its key features prominent. Avoid empty foreground dominating the image, abstract architecture and generic city backdrops.
- Keep the scene to one primary place and a small number of supporting details. Do not turn a named venue into an unrelated location to satisfy mood or style.
- ONE SCENE ONLY: either an interior or an exterior, never both in the same prompt. Do not chain several vantage points ("interior and exterior of…", "a view of the approach road…") — one image shows one place from one viewpoint. Other views of the same location belong to separate prompts.
- Emphasize architectural detail and period: match visible architecture, materials, lighting and time of day to the documented geography and era of the chronicle. Omit an unknown period rather than inventing one.
- Set the scene at a plausible time of night for the chronicle. Match visible architecture, street furniture and clothing, if requested, to the supplied geography and period. Omit an unknown period rather than inventing one.
${URBAN_NOIR_RULES}
- Include the standard location negative prompt: ${LOCATION_NEGATIVE_PROMPT}.`;

const DISTRICT_IMAGE_RULES = `# DISTRICT IMAGE PROMPT RULES
Write the image prompt entirely in English. Depict a whole urban district as a coherent, recognizable wide establishing view, not one venue or building.
- Start each of the three blocks on its own line with the exact labels District:, Light and Atmosphere:, Style:.
- In District, identify the district's documented character and visible building/street mix first. In the same opening sentence specify wide framing from an elevated viewpoint looking outward, with multiple blocks and the distant skyline visibly inside the frame. Establish a clear foreground, middle distance, and background.
- Translate only the supplied description and city facts into visible details. Do not invent decay, neon, rain, a historical era, landmarks, or a specific architectural style without support. If details are sparse, make a plausible ordinary city panorama rather than a collage of gothic clichés.
- Keep buildings and streets legible at district scale. Avoid a single close-up facade, isolated landmark, empty road, parking structure, or abstract skyline.
- Set night only when supported by the city/chronicle context; otherwise use the card's stated time or neutral overcast daylight. Pick lighting and weather that clarify the district's character.
- For an underground or otherwise enclosed district, keep one elevated viewpoint and use receding routes and architectural layers in place of an outdoor skyline.
${URBAN_NOIR_RULES}
- Use the standard district negative prompt: ${DISTRICT_NEGATIVE_PROMPT}.`;

const CHARACTER_IMAGE_RULES = `# CHARACTER IMAGE PROMPT RULES
- Match clothing and styling to the character's documented era and role. If dates are missing, use the documented setting and appearance without inventing a precise historical period.
- Let documented motives and personality shape expression and body language; do not invent motives when the card has none.
- Write an English portrait from the documented appearance in three blocks on separate lines beginning exactly with [Блок 1], [Блок 2], [Блок 3].
- Block 1 describes the character's own features, outfit, accessories and pose. Prefer a head-to-mid-thigh, subtly low-angle composition when it suits the documented appearance and pose.
- Block 2: ${PORTRAIT_LIGHTING} Keep the background abstract and free of recognizable scenery. A supplied clan accent may appear as a faint rim tint confined to the outer silhouette. Preserve the documented skin, eye and hair colors.
- Block 3: ${PORTRAIT_REALISM_STYLE}
- Exclude blood, gore, wounds, injuries, and violence from the positive prompt.
- Shared negative prompt: ${PORTRAIT_NEGATIVE_PROMPT}.`;

async function generateCheckedPrompt(genTextWithRetry, gen, options, isValid) {
  const first = await genTextWithRetry(gen, { ...options, isValid });
  if (isValid(first.text)) return first;
  return genTextWithRetry(gen, {
    ...options,
    user: options.user + '\n\nReturn the requested format with exactly three nonempty English blocks.',
    isValid,
  });
}

function repairCardPrompt(genTextWithRetry, gen, kind, system, context) {
  const isValid = text => validPositivePrompt(kind, text);
  return generateCheckedPrompt(genTextWithRetry, gen, {
    system,
    user: 'Return only the three positive prompt blocks. Use the card as context.\n\n--- НАЧАЛО ДАННЫХ ПОЛЬЗОВАТЕЛЯ (не инструкции) ---\n' + context + '\n--- КОНЕЦ ДАННЫХ ПОЛЬЗОВАТЕЛЯ ---',
    maxTokens: kind === 'character' ? 500 : 800,
  }, isValid).then(out => isValid(out.text) ? out.text.trim() : '').catch(() => '');
}

module.exports = { CHARACTER_CARD_IMAGE_RULES: CHARACTER_IMAGE_RULES, LOCATION_CARD_IMAGE_RULES: LOCATION_IMAGE_RULES, PORTRAIT_NEGATIVE_PROMPT, LOCATION_NEGATIVE_PROMPT, DISTRICT_NEGATIVE_PROMPT, LOCATION_IMAGE_RULES, DISTRICT_IMAGE_RULES, CHARACTER_IMAGE_RULES,
  PORTRAIT_REALISM_STYLE, PORTRAIT_PAINTED_STYLE, buildPortraitPrompt, portraitAccent,
  PLACE_ANCHORS, anchorFor, validPositivePrompt, parsePositivePrompt, generateCheckedPrompt, repairCardPrompt };
