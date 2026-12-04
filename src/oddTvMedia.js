"use strict";

const emptyMedia = () => ({images: [], video_url: null, video_start_seconds: 30});

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function get(db, productId) {
  const row = db.prepare("SELECT images,video_url,video_start_seconds FROM odd_tv_product_media WHERE product_id=?").get(productId);
  return row ? {...row, images: JSON.parse(row.images)} : emptyMedia();
}

function save(db, productId, input) {
  const {images, video_url: video, video_start_seconds: start} = input;
  if (!Array.isArray(images) || images.length > 6 || images.some(value => !httpsUrl(value)) ||
      (video != null && video !== "" && !httpsUrl(video)) ||
      !Number.isInteger(start) || start < 0 || start > 1799) return null;
  const media = {images: [...new Set(images.map(httpsUrl))], video_url: httpsUrl(video), video_start_seconds: start};
  db.prepare(`INSERT INTO odd_tv_product_media(product_id,images,video_url,video_start_seconds) VALUES(?,?,?,?)
    ON CONFLICT(product_id) DO UPDATE SET images=excluded.images,video_url=excluded.video_url,
    video_start_seconds=excluded.video_start_seconds`)
    .run(productId, JSON.stringify(media.images), media.video_url, media.video_start_seconds);
  return media;
}

module.exports = {get, save, httpsUrl};
