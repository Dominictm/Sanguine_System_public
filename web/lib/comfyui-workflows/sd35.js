'use strict';
// Stable Diffusion 3.5 Medium — txt2img (спека doc/design/model-families-2026-11-21, FR4).
//
// Поддерживаются обе раскладки поставки:
//  * «всё в одном» (sd3.5_medium_incl_clips_t5xxlfp8scaled.safetensors) — три текстовых
//    энкодера внутри чекпоинта, хватает CheckpointLoaderSimple;
//  * «голая» модель (sd3.5_medium.safetensors) + три энкодера отдельными файлами
//    (clip_l, clip_g, t5xxl) — тогда нужен TripleCLIPLoader. Именно так SD 3.5 лежит на
//    зеркале ModelScope, откуда её качают, когда CDN Hugging Face недоступен.
// Раскладка определяется по заполненности models.clipL/clipG/t5.
//
// Отличия от SDXL:
//  * латент 16-канальный — EmptySD3LatentImage вместо EmptyLatentImage;
//  * перед сэмплером нужен ModelSamplingSD3 (сдвиг графика шума);
//  * CFG заметно ниже SDXL (4.5 против 6.5), планировщик — sgm_uniform;
//  * негатив поддерживается, в отличие от FLUX.2;
//  * LoRA подключаются обычным LoraLoader, но только обученные под SD 3.5 — SDXL-овые
//    этому семейству не подходят (другая архитектура).
//
// Узлы: CheckpointLoaderSimple '4', LoRA 10–13, ModelSamplingSD3 '50', CLIPTextEncode '6'/'7',
// EmptySD3LatentImage '5', KSampler '3', LatentUpscaleBy '20' + KSampler '21' («Детализация»),
// VAEDecode '8', SaveImage '9'.

const SHIFT_NODE = '50', CLIP_NODE = '51';
const UPSCALE_NODE = '20', REFINE_NODE = '21';
const MAX_LORAS = 4;
const LORA_NODE_BASE = 10;

module.exports = function buildSd35(opts, { appendUpscale }) {
  const {
    positive, negative, width, height, seed, models = {}, loras = [], params = {},
    detail = null, upscale = null, prefix = 'sanguine_card',
  } = opts;

  if (!models.ckpt) throw new Error('SD 3.5: не выбран чекпоинт.');

  const wf = { '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: models.ckpt } } };

  // «Голая» модель: CLIP в чекпоинте нет, три энкодера грузятся отдельно. Частичный набор —
  // ошибка, а не повод молча взять CLIP из чекпоинта: там его нет, и падать будет уже сэмплер.
  const triple = [models.clipL, models.clipG, models.t5].filter(Boolean);
  if (triple.length && triple.length < 3)
    throw new Error('SD 3.5: для раздельных энкодеров нужны все три файла — clip_l, clip_g и t5xxl.');
  if (triple.length === 3)
    wf[CLIP_NODE] = { class_type: 'TripleCLIPLoader',
      inputs: { clip_name1: models.clipL, clip_name2: models.clipG, clip_name3: models.t5 } };

  let model = ['4', 0], clip = triple.length === 3 ? [CLIP_NODE, 0] : ['4', 1];
  loras.slice(0, MAX_LORAS).forEach((l, i) => {
    const id = String(LORA_NODE_BASE + i);
    wf[id] = { class_type: 'LoraLoader',
      inputs: { model, clip, lora_name: l.name, strength_model: l.strength, strength_clip: l.strength } };
    model = [id, 0]; clip = [id, 1];
  });

  wf[SHIFT_NODE] = { class_type: 'ModelSamplingSD3', inputs: { model, shift: params.shift } };

  const sampler = {
    seed, cfg: params.cfg, sampler_name: params.sampler, scheduler: params.scheduler,
    model: [SHIFT_NODE, 0], positive: ['6', 0], negative: ['7', 0],
  };
  Object.assign(wf, {
    '6': { class_type: 'CLIPTextEncode', inputs: { text: positive, clip } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: negative || '', clip } },
    '5': { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
    '3': { class_type: 'KSampler', inputs: { ...sampler, steps: params.steps, denoise: 1.0, latent_image: ['5', 0] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: [detail ? REFINE_NODE : '3', 0], vae: ['4', 2] } },
  });

  if (detail) {
    wf[UPSCALE_NODE] = { class_type: 'LatentUpscaleBy', inputs: { samples: ['3', 0], upscale_method: 'bislerp', scale_by: detail.scale } };
    wf[REFINE_NODE] = { class_type: 'KSampler',
      inputs: { ...sampler, steps: detail.steps, denoise: detail.denoise, latent_image: [UPSCALE_NODE, 0] } };
  }

  const image = appendUpscale(wf, ['8', 0], upscale);
  wf['9'] = { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: image } };
  return wf;
};
