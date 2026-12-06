'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { findOnPath } = require('../server/media-tools');
const { AV1 } = require('../server/av1');
const { LocalMedia } = require('../server/sources/folders/provider');
const { frameScore } = require('../server/sources/folders/art');

const ffmpeg = findOnPath('ffmpeg'),
  ffprobe = findOnPath('ffprobe');
const demo = path.join(__dirname, '..', 'assets', 'demo', 'sync-test.mp4');

function setup(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uburoom-art-'));
  const media = path.join(root, 'media'),
    art = path.join(root, 'data', 'local-art');
  for (const [file, from] of Object.entries(files)) {
    fs.mkdirSync(path.join(media, path.dirname(file)), { recursive: true });
    fs.copyFileSync(from, path.join(media, file));
  }
  const av1 = new AV1({ ffmpegPath: ffmpeg });
  av1.ffprobe = ffprobe;
  const local = new LocalMedia([{ id: 'film', name: 'Film', paths: [media] }], {
    pipeline: { av1 },
    artDirectory: art,
  });
  // Pictures may still be in the making in the background: the folder goes once they have ended.
  t.after(async () => {
    await local.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { local, media, art };
}

// The size of a baseline JPEG from its first start-of-frame marker.
function jpegSize(bytes) {
  for (let at = 2; at < bytes.length;) {
    const marker = bytes[at + 1];
    if (marker === 0xc0 || marker === 0xc2)
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
}

test(
  'a local video without pictures gets a frame, made once and kept outside the media folder',
  { skip: !ffmpeg || !ffprobe },
  async t => {
    const { local, media, art } = setup(t, { 'Clip (2020)/Clip.mp4': demo });
    const [item] = (await local.browse({ section: 'film' })).items;
    assert.equal(item.hasPoster, true);
    assert.equal(item.hasLogo, false);
    const poster = await local.artwork(item.id, 'poster');
    assert.equal(poster.type, 'image/jpeg');
    // A wide frame fills the tall poster: it sits whole on a blurred copy of itself.
    assert.deepEqual(jpegSize(poster.bytes), { width: 300, height: 450 });
    assert.deepEqual(jpegSize((await local.artwork(item.id, 'landscape')).bytes), { width: 400, height: 225 });
    // The chosen frame is kept too, so each kind is made from it without reading the video again.
    assert.equal(fs.readdirSync(art).length, 3);
    // Asked again, the saved picture is served as it is.
    assert.deepEqual((await local.artwork(item.id, 'poster')).bytes, poster.bytes);
    assert.equal(fs.readdirSync(art).length, 3);
    assert.deepEqual(fs.readdirSync(path.join(media, 'Clip (2020)')), ['Clip.mp4']);
    await assert.rejects(local.artwork(item.id, 'logo'), /unavailable/);
    await assert.rejects(local.artwork(item.id, 'banner'), /Invalid artwork/);
  },
);

// A 24-bit BMP whose rows are each one grey level.
function bmp(width, height, level) {
  const row = Math.ceil((width * 3) / 4) * 4,
    bytes = Buffer.alloc(54 + row * height);
  bytes.write('BM', 0, 'latin1');
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) bytes.fill(level(y), 54 + y * row, 54 + y * row + width * 3);
  return bytes;
}

test('a lit frame with something in it scores above a black or a flat one', () => {
  const black = frameScore(bmp(64, 64, () => 0)),
    flat = frameScore(bmp(64, 64, () => 90)),
    lit = frameScore(bmp(64, 64, y => (Math.floor(y / 4) % 2 ? 200 : 40)));
  assert.ok(black < flat && flat < lit, [black, flat, lit].join(' < '));
  assert.equal(frameScore(Buffer.from('not a bitmap')), undefined);
});
