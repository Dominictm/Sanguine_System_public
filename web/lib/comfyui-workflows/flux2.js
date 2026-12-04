'use strict';
// FLUX.2 [Klein] 4B — txt2img (спека doc/design/model-families-2026-11-21, FR3).
//
// Отличия от SDXL, из-за которых нужен отдельный граф:
//  * модель грузится UNETLoader'ом из models/diffusion_models, а не CheckpointLoaderSimple;
//  * текстовый энкодер отдельный — Qwen3-4B, CLIPLoader с типом 'flux2';
//  * VAE отдельным файлом (VAELoader);
//  * НЕГАТИВНОГО ПРОМТА НЕТ. Модель guidance-дистиллированная: BasicGuider принимает только
//    позитивное обусловливание, CFG заменён FluxGuidance. Всё, что в проекте едет в негатив,
//    для этого семейства молча не применяется — выражать запреты нужно словами в позитиве;
//  * сэмплирование — SamplerCustomAdvanced с сигмами от Flux2Scheduler, а не KSampler;
//  * LoRA — только LoraLoaderModelOnly: CLIP-часть SDXL-овых LoRA к Qwen не подключается,
//    и сами SDXL-LoRA этому семейству не подходят (другая архитектура).
//
// Узлы: UNETLoader '4', LoRA 10–13, CLIPLoader '40', VAELoader '41', FluxGuidance '42',
// Flux2Scheduler '43', KSamplerSelect '44', RandomNoise '45', BasicGuider '46',
// SamplerCustomAdvanced '3', EmptyFlux2LatentImage '5', CLIPTextEncode '6', VAEDecode '8',
// SaveImage '9'.

const CLIP_NODE = '40', VAE_NODE = '41', GUIDANCE_NODE = '42', SCHED_NODE = '43',
      SAMPLER_SEL_NODE = '44', NOISE_NODE = '45', GUIDER_NODE = '46';
const MAX_LORAS = 4;
const LORA_NODE_BASE = 10;

module.exports = function buildFlux2(opts, { appendUpscale }) {
  const {
    positive, width, height, seed, models = {}, loras = [], params = {},
    upscale = null, prefix = 'sanguine_card',
  } = opts;

  if (!models.unet) throw new Error('FLUX.2: не выбран файл модели (models/diffusion_models).');
  if (!models.clip) throw new Error('FLUX.2: не выбран текстовый энкодер Qwen3 (models/text_encoders).');
  if (!models.vae) throw new Error('FLUX.2: не выбран VAE (models/vae).');

  const wf = {
    '4': { class_type: 'UNETLoader', inputs: { unet_name: models.unet, weight_dtype: models.weightDtype || 'default' } },
    [CLIP_NODE]: { class_type: 'CLIPLoader', inputs: { clip_name: models.clip, type: 'flux2' } },
    [VAE_NODE]: { class_type: 'VAELoader', inputs: { vae_name: models.vae } },
  };

  // LoRA — только на модель: текстовая часть у FLUX.2 чужая (Qwen3), подмешивать в неё нечего.
  let model = ['4', 0];
  loras.slice(0, MAX_LORAS).forEach((l, i) => {
    const id = String(LORA_NODE_BASE + i);
    wf[id] = { class_type: 'LoraLoaderModelOnly', inputs: { model, lora_name: l.name, strength_model: l.strength } };
    model = [id, 0];
  });

  const steps = params.steps;
  Object.assign(wf, {
    '6': { class_type: 'CLIPTextEncode', inputs: { text: positive, clip: [CLIP_NODE, 0] } },
    [GUIDANCE_NODE]: { class_type: 'FluxGuidance', inputs: { conditioning: ['6', 0], guidance: params.guidance } },
    '5': { class_type: 'EmptyFlux2LatentImage', inputs: { width, height, batch_size: 1 } },
    [SCHED_NODE]: { class_type: 'Flux2Scheduler', inputs: { steps, width, height } },
    [SAMPLER_SEL_NODE]: { class_type: 'KSamplerSelect', inputs: { sampler_name: params.sampler } },
    [NOISE_NODE]: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    [GUIDER_NODE]: { class_type: 'BasicGuider', inputs: { model, conditioning: [GUIDANCE_NODE, 0] } },
    '3': { class_type: 'SamplerCustomAdvanced', inputs: {
      noise: [NOISE_NODE, 0], guider: [GUIDER_NODE, 0], sampler: [SAMPLER_SEL_NODE, 0],
      sigmas: [SCHED_NODE, 0], latent_image: ['5', 0] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: [VAE_NODE, 0] } },
  });

  // «Детализация» (второй проход с частичным денойзом) этому семейству не применяется:
  // у дистиллята 4 шага и собственный график сигм, половинчатый денойз его ломает.
  const image = appendUpscale(wf, ['8', 0], upscale);
  wf['9'] = { class_type: 'SaveImage', inputs: { filename_prefix: prefix, images: image } };
  return wf;
};
