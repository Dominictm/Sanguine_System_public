'use strict';

const POSITIVE_TMPL = scene => "(" + scene + ":1.35), "
  + "solid pure black background, jet black background filling the entire square canvas, "
  + "dark gothic emblem, circular ornate medallion badge floating on black, "
  + "engraved etching illustration style, "
  + "deep crimson and black color palette, dark iron and muted aged metals, "
  + "the whole composition enclosed in an ornate blackened dark iron filigree square border frame "
  + "with decorated corners, dark aged metal frame, fine filigree linework, no bright gold frame, "
  + "plain frame with no banner, no plaque, no nameplate, no ribbon, no cartouche, no inscription, "
  + "no text anywhere in the image, clean blank frame surface, "
  + "symmetrical heraldic composition, high contrast chiaroscuro lighting, Vampire the Masquerade aesthetic, "
  + "dark fantasy tarot card icon, intricate line detail, painterly digital illustration, centered composition, "
  + "single subject, masterpiece, highly detailed, sharp focus, "
  + "background is solid black all the way to every corner and edge of the frame, no white anywhere in the background";

// Луна не запрещена (просто не обязательна в позитиве); лица и нагота допустимы.
// Текст запрещаем усиленно: обычный "text" не покрывал гравированные надписи и
// золотые плашки-титры, которые модель любит дорисовать внизу медальона.
const NEGATIVE = "photo, photorealistic, low quality, blurry, "
  + "castle, cathedral, palace, building, architecture, "
  + "bright gold, golden ornament, gilded decoration, shiny gold metal, "
  + "watermark, text, signature, cropped, extra limbs, deformed, asymmetrical, modern cartoon, anime chibi, "
  + "text overlay, letters, words, writing, inscription, engraving, carved letters, engraved text, "
  + "caption, subtitle, title, nameplate, banner, ribbon banner, label, plaque, logo, typography, font, "
  + "3d render, plastic, multiple subjects, collage, border cropped, jpeg artifacts, "
  + "beige background, tan background, cream background, white background, light background, parchment, paper texture, "
  + "grey background, gray background, silver background, light grey corners, washed out background, faded background, "
  + "white corners, white edges, white canvas, ivory background, bone white background, pale background, "
  + "vignette fade to white, gradient to white, off-white background";

module.exports = { POSITIVE_TMPL, NEGATIVE };
