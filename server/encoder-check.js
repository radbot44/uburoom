'use strict';
const { AV1, probeEncoder } = require('./av1');

const names = { qsv: 'Intel Quick Sync', nvenc: 'NVIDIA NVENC' };

async function checkConversion(config) {
  const codec = config.transcoding.formats[0];
  if (!codec || config.transcoding.policy === 'disabled') return 'uburoom video conversion is off.';
  if (!config.ffmpegPath) return 'FFmpeg is unavailable. Compatible original files can still play.';
  const manager = new AV1(config);
  try {
    const encoder = await manager.selectEncoder(codec);
    const format = codec.toUpperCase();
    return names[encoder]
      ? `${format} hardware encoding verified (${names[encoder]}).`
      : `${format} software encoding verified. This container may still need GPU access for hardware encoding.`;
  } catch {
    return `${codec.toUpperCase()} encoding could not be verified. Compatible original files can still play.`;
  } finally {
    await manager.close();
  }
}

if (require.main === module) {
  const encoder = process.argv[2];
  if (!Object.hasOwn(names, encoder)) {
    console.error('Usage: node server/encoder-check.js <qsv|nvenc>');
    process.exitCode = 2;
  } else {
    probeEncoder('ffmpeg', undefined, undefined, encoder, 'av1').then(
      () => console.log(`AV1 hardware encoding verified (${names[encoder]}).`),
      error => {
        console.error(`AV1 hardware encoding could not be verified (${names[encoder]}). See the Docker guide.`);
        console.error(error.message);
        process.exitCode = 1;
      },
    );
  }
}

module.exports = { checkConversion };
