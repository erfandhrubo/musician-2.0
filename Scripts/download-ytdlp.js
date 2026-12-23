#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const isMusl = process.platform === 'linux'
  && !process.report?.getReport?.().header?.glibcVersionRuntime;

function getAsset() {
  if (process.platform === 'win32') return 'yt-dlp.exe';
  if (process.platform === 'linux' && process.arch === 'arm64') return 'yt-dlp_linux_aarch64';
  if (process.platform === 'linux' && isMusl) return 'yt-dlp_musllinux';
  if (process.platform === 'linux' && process.arch === 'x64') return 'yt-dlp_linux';
  throw new Error(`Automatic yt-dlp download is not configured for ${process.platform}/${process.arch}. Install yt-dlp manually and set YTDLP_PATH.`);
}

async function main() {
  const asset = getAsset();
  const destination = path.join(root, asset);

  if (fs.existsSync(destination)) {
    try {
      execFileSync(destination, ['--version'], { stdio: 'ignore', timeout: 15000 });
      console.log(`[setup] yt-dlp is already installed (${asset}).`);
      return;
    } catch {
      console.warn('[setup] Existing yt-dlp binary is not working; downloading a fresh copy.');
    }
  }

  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  const temporary = `${destination}.download`;
  console.log(`[setup] Downloading yt-dlp for ${process.platform}/${process.arch}...`);
  console.log(`[setup] Source: ${url}`);

  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180000) });
  if (!response.ok || !response.body) {
    throw new Error(`yt-dlp download failed: HTTP ${response.status} ${response.statusText}`);
  }

  try {
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary, { mode: 0o755 }));
    if (process.platform !== 'win32') fs.chmodSync(temporary, 0o755);
    fs.renameSync(temporary, destination);
    execFileSync(destination, ['--version'], { stdio: 'inherit', timeout: 20000 });
    console.log(`[setup] yt-dlp installed successfully as ${asset}.`);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    try { fs.unlinkSync(destination); } catch {}
    throw error;
  }
}

main().catch((error) => {
  console.error('[setup] Could not install yt-dlp automatically.');
  console.error(error.message || error);
  console.error('Install yt-dlp manually and set YTDLP_PATH if your host blocks GitHub downloads.');
  process.exitCode = 1;
});
