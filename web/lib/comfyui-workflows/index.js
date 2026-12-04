'use strict';
// Воркфлоу под разные семейства моделей (спека doc/design/model-families-2026-11-21).
//
// Исторический workflow в lib/comfyui.js — SDXL: CheckpointLoaderSimple → LoraLoader →
// CLIPTextEncode ×2 → KSampler. Для FLUX.2 и SD 3.5 граф другой, поэтому каждое семейство
// строит свой: flux2.js и sd35.js. Все узлы — штатные (nodes.py, comfy_extras/), кастомные
// ноды не нужны: проверено на установке пользователя 2026-11-21.
//
// Идентификаторы узлов общие с SDXL-воркфлоу, чтобы карта фаз и счётчик шагов
// (PHASE_BY_NODE в lib/comfyui.js) работали без изменений:
//   '3' — сэмплирование, '5' — латент, '6'/'7' — позитив/негатив, '8' — VAEDecode,
//   '9' — SaveImage, 10–13 — LoRA, 30–33 — финальный апскейл.
// Служебные узлы семейства занимают 40+ и не пересекаются с хвостом апскейла.

const UPSCALER_NODE = '30', IMG_UPSCALE_NODE = '31', IMG_SCALE_NODE = '32', IMG_PRE_SCALE_NODE = '33';

// Семейство по имени файла модели. Явное значение профиля (profile.family) важнее догадки:
// пользователь может назвать файл как угодно.
const FAMILY_RE = [
  [/flux[ _.-]?2|klein/i, 'flux2'],
  [/sd[ _.-]?3[._]?5|sd35/i, 'sd35'],
];
function detectFamily(name, explicit) {
  const e = String(explicit || '').trim();
  if (e === 'flux2' || e === 'sd35' || e === 'sdxl') return e;
  const n = String(name || '');
  for (const [re, family] of FAMILY_RE) if (re.test(n)) return family;
  return 'sdxl';
}

// Хвост финального апскейла — общий для всех семейств (location-upscale FR1-FR2).
// src — узел с картинкой после VAEDecode. Возвращает узел, который отдаёт картинку в SaveImage.
function appendUpscale(wf, src, upscale) {
  if (!upscale) return src;
  wf[UPSCALER_NODE] = { class_type: 'UpscaleModelLoader', inputs: { model_name: upscale.model } };
  let from = src;
  if (upscale.pre) {
    wf[IMG_PRE_SCALE_NODE] = { class_type: 'ImageScale',
      inputs: { image: src, upscale_method: upscale.method, width: upscale.pre.width, height: upscale.pre.height, crop: 'disabled' } };
    from = [IMG_PRE_SCALE_NODE, 0];
  }
  wf[IMG_UPSCALE_NODE] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: [UPSCALER_NODE, 0], image: from } };
  wf[IMG_SCALE_NODE] = { class_type: 'ImageScale',
    inputs: { image: [IMG_UPSCALE_NODE, 0], upscale_method: upscale.method, width: upscale.width, height: upscale.height, crop: 'disabled' } };
  return [IMG_SCALE_NODE, 0];
}

const BUILDERS = {
  flux2: require('./flux2'),
  sd35: require('./sd35'),
};

// Параметры сэмплера по семейству. SDXL-значения остаются в KIND_PARAMS (lib/comfyui.js):
// здесь только то, чем семейства принципиально отличаются.
const FAMILY_PARAMS = {
  // Дистиллят Klein рассчитан на 4 шага; guidance у FLUX.2 заменяет CFG, негатива нет вовсе.
  flux2: { steps: 4, guidance: 4, sampler: 'euler' },
  // SD 3.5 Medium: шаг сдвига по рекомендации Stability, CFG заметно ниже SDXL.
  sd35: { steps: 30, cfg: 4.5, sampler: 'euler', scheduler: 'sgm_uniform', shift: 3.0 },
};

/**
 * Собирает workflow для семейства, отличного от SDXL.
 * SDXL строится своим builder'ом в lib/comfyui.js и сюда не попадает.
 *
 * @param {'flux2'|'sd35'} family
 * @param {object} opts — positive, negative, width, height, seed, models, loras, params, detail, upscale, prefix
 * @returns {object} граф в API-формате ComfyUI
 */
function build(family, opts) {
  const make = BUILDERS[family];
  if (!make) throw new Error(`Неизвестное семейство моделей: ${family}`);
  // Параметры СЕМЕЙСТВА — последние и неперебиваемые (bagreport-fixes FR15). Прежний порядок
  // отдавал приоритет вызывающему, а вызывающий передаёт KIND_PARAMS, рассчитанные на SDXL:
  // 30+ шагов и свой сэмплер затёрли бы 4 шага euler дистиллята FLUX.2, на которые он и
  // рассчитан. Поля, которых у семейства нет (seed, размеры кадра), по-прежнему от вызывающего.
  return make({ ...opts, params: { ...(opts.params || {}), ...FAMILY_PARAMS[family] } }, { appendUpscale });
}

// Какие файлы нужны семейству, чтобы профиль считался заполненным.
// Для SDXL хватает чекпоинта; FLUX.2 грузится тремя файлами из разных папок ComfyUI.
// У SD 3.5 обязателен чекпоинт, а три энкодера (clipL/clipG/t5) нужны только для «голой»
// поставки — в сборке «всё в одном» они внутри чекпоинта. Проверку «все три или ни одного»
// делает сам sd35.js.
const REQUIRED_FILES = {
  sdxl: ['ckpt'],
  sd35: ['ckpt'],
  flux2: ['unet', 'clip', 'vae'],
};
const OPTIONAL_FILES = { sd35: ['clipL', 'clipG', 't5'] };

module.exports = { detectFamily, build, appendUpscale, FAMILY_PARAMS, REQUIRED_FILES, OPTIONAL_FILES };
