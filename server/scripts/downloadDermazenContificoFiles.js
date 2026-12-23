#!/usr/bin/env node
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.join(__dirname, '../storage/dermazen-contifico');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function valid(bytes, type) {
  return type === 'pdf' ? bytes.subarray(0, 4).toString() === '%PDF'
    : bytes.toString('utf8', 0, 500).trimStart().startsWith('<') && !/^\s*(?:<!doctype html|<html)/i.test(bytes.toString('utf8', 0, 500));
}

async function main() {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'document-files-manifest.json'), 'utf8'));
  const dir = path.join(root, 'documents'); await fs.mkdir(dir, { recursive: true });
  const tasks = manifest.flatMap((row) => ['xml', 'pdf'].filter((type) => row[type]).map((type) => ({ id: row.id, type, url: row[type] })));
  const results = []; let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      const filename = `${task.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.${task.type}`;
      const file = path.join(dir, filename);
      try {
        const url = new URL(task.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== '0993409902001.contifico.com') throw new Error('Dominio distinto de la cuenta Contífico de Dermazen');
        url.protocol = 'https:';
        let bytes;
        try { const existing = await fs.readFile(file); if (valid(existing, task.type)) bytes = existing; } catch (e) { if (e.code !== 'ENOENT') throw e; }
        for (let attempt = 0; !bytes && attempt < 3; attempt++) {
          try {
            const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
            if (!response.ok) { if (response.status === 429) await wait(60000); throw new Error(`HTTP ${response.status}`); }
            const downloaded = Buffer.from(await response.arrayBuffer());
            if (!valid(downloaded, task.type)) throw new Error(`El origen no devolvió ${task.type.toUpperCase()}`);
            await fs.writeFile(`${file}.tmp`, downloaded, { mode: 0o600 }); await fs.rename(`${file}.tmp`, file);
            bytes = downloaded;
          } catch (error) { if (attempt === 2) throw error; await wait(1000 * (attempt + 1)); }
        }
        results.push({ id: task.id, type: task.type, file: filename, bytes: bytes.length,
          sha256: crypto.createHash('sha256').update(bytes).digest('hex'), status: 'DOWNLOADED' });
      } catch (error) { results.push({ id: task.id, type: task.type, status: 'ERROR', message: error.message }); }
      if (results.length % 50 === 0 || results.length === tasks.length) {
        console.log(`Comprobantes: ${results.length}/${tasks.length}; errores=${results.filter((r) => r.status === 'ERROR').length}`);
        await fs.writeFile(path.join(root, 'document-downloads.json'), JSON.stringify({ expected: tasks.length, completed: results.length,
          downloaded: results.filter((r) => r.status === 'DOWNLOADED').length, results }, null, 2));
      }
      await wait(150);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  const errors = results.filter((r) => r.status === 'ERROR').length;
  console.log(JSON.stringify({ expected: tasks.length, downloaded: results.length - errors, errors }));
  if (errors) process.exitCode = 1;
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
module.exports = { valid };
