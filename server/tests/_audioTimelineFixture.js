// Audio sintético: reproduce el desfase de 24 muestras entre páginas Ogg
// observado en la nota rechazada, sin guardar grabaciones de pacientes.
const { spawnSync } = require('node:child_process');
const { resolveFfmpegPath } = require('../utils/audioTranscode');

function oggPages(buffer) {
  const pages = [];
  for (let offset = 0; offset < buffer.length;) {
    const segments = buffer.subarray(offset + 27, offset + 27 + buffer[offset + 26]);
    const size = 27 + segments.length + [...segments].reduce((sum, n) => sum + n, 0);
    pages.push({ offset, size, granule: buffer.readBigUInt64LE(offset + 6), packets: [...segments].filter((n) => n < 255).length });
    offset += size;
  }
  return pages;
}

function makeOffsetOgg() {
  const generated = spawnSync(resolveFfmpegPath(), [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-frame_duration', '20',
    '-page_duration', '160000', '-f', 'ogg', 'pipe:1',
  ]);
  if (generated.status !== 0) throw new Error(String(generated.stderr));
  const buffer = Buffer.from(generated.stdout);
  const pages = oggPages(buffer);
  for (let i = 2; i < pages.length; i++) {
    const page = pages[i];
    buffer.writeBigUInt64LE(page.granule + 6071520n - (i > 2 ? 24n : 0n), page.offset + 6);
    // Las sumas de comprobación se recalculan para conservar un Ogg válido.
    buffer.writeUInt32LE(0, page.offset + 22);
    let crc = 0;
    for (const byte of buffer.subarray(page.offset, page.offset + page.size)) {
      crc = (crc ^ (byte << 24)) >>> 0;
      for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0)) >>> 0;
    }
    buffer.writeUInt32LE(crc, page.offset + 22);
  }
  return buffer;
}

module.exports = { makeOffsetOgg, oggPages };
