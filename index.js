'use strict';

/**
 * MUSICIAN 2.0 — MULTI-SOURCE DISCORD MUSIC BOT — All-in-One Drop-In for Wispbyte / Linux / Windows
 * Features:
 *  - Resilient yt-dlp runner (spawn + semaphore + 45s timeout + EJS/client retry + SoundCloud auto-fallback)
 *  - Bulk playlist import (/bulkplay / -bp + .txt / Exportify .csv attachments up to 1,000 tracks)
 *  - YouTube, SoundCloud, Spotify (API + embed fallback), Deezer (no-key public API), Apple Music, Direct URLs
 *  - Persistent custom playlists (pl-create/delete/list/info/add/savequeue/savecurrent/removetrack/removeduplicate/play/playshuffle/sp-play/sp-savequeue)
 *  - Dual Slash (37 commands) + Customizable Prefix (-) commands with auto-fallback if MessageContent intent is off
 *  - Music Panel channel, DJ role controls, persistent 24/7 mode, 16 audio filters, LRCLIB lyrics, /diag self-test
 */

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { PassThrough, Transform } = require('node:stream');

const {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  MessageFlags,
  Options,
  PermissionFlagsBits,
  ActivityType,
  ChannelType,
} = require('discord.js');

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  NoSubscriberBehavior,
  StreamType,
  entersState,
  generateDependencyReport,
} = require('@discordjs/voice');

// ---------------------------------------------------------------------------
// 1. Zero-Dependency .env Loader & Config
// ---------------------------------------------------------------------------
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const cleaned = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
      const eq = cleaned.indexOf('=');
      if (eq === -1) continue;
      const key = cleaned.slice(0, eq).trim();
      if (!key || process.env[key] !== undefined) continue;
      let val = cleaned.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        const hashIdx = val.indexOf(' #');
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      }
      process.env[key] = val;
    }
  } catch (err) {
    console.warn('[ENV] Failed to read .env:', err.message);
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const CONFIG = {
  token: (process.env.DISCORD_TOKEN || '').trim(),
  clientId: (process.env.CLIENT_ID || '').trim(),
  guildId: (process.env.GUILD_ID || '').trim(),
  spotifyClientId: (process.env.SPOTIFY_CLIENT_ID || '').trim(),
  spotifyClientSecret: (process.env.SPOTIFY_CLIENT_SECRET || '').trim(),
  defaultSearchPlatform:
    process.env.DEFAULT_SEARCH_PLATFORM === 'scsearch' ? 'scsearch' : 'ytsearch',
  defaultPrefix: ((process.env.DEFAULT_PREFIX || '-').trim().slice(0, 5)) || '-',
  enablePrefixCommands: (process.env.ENABLE_PREFIX_COMMANDS || 'true').toLowerCase() !== 'false',
  registerCommands: (process.env.REGISTER_COMMANDS_ON_START || 'true').toLowerCase() !== 'false',
  ytdlpPathOverride: (process.env.YTDLP_PATH || '').trim(),
  cookiesFile: (process.env.YTDLP_COOKIES_FILE || '').trim(),
  ytdlpTimeoutMs: Math.max(15, Math.min(180, Number(process.env.YTDLP_TIMEOUT_SEC) || 45)) * 1000,
  autoScFallback: (process.env.AUTO_SC_FALLBACK || 'true').toLowerCase() !== 'false',
  ytdlpPlayerClient: (process.env.YTDLP_PLAYER_CLIENT || '').trim(),
  ffmpegPathOverride: (process.env.FFMPEG_PATH || '').trim(),
  emptyVcTimeoutMs: Math.max(15, Number(process.env.EMPTY_VC_TIMEOUT_SEC) || 180) * 1000,
  idleTimeoutMs: Math.max(15, Number(process.env.IDLE_TIMEOUT_SEC) || 300) * 1000,
  maxQueueSize: Math.max(25, Math.min(3000, Number(process.env.MAX_QUEUE_SIZE) || 1000)),
  maxPlaylistImport: Math.max(25, Math.min(3000, Number(process.env.MAX_PLAYLIST_IMPORT) || 1000)),
  maxBulkItems: Math.max(10, Math.min(1500, Number(process.env.MAX_BULK_ITEMS) || 500)),
  maxSavedPlaylistsPerUser: 25,
  maxTracksPerSavedPlaylist: 1000,
  dataDir: path.join(__dirname, 'data'),
  cacheDir: path.join(__dirname, '.cache'),
  color: 0x9b59b6,
  colorSuccess: 0x2ecc71,
  colorWarn: 0xf1c40f,
  colorError: 0xe74c3c,
  colorSpotify: 0x1db954,
};

if (!CONFIG.token) {
  console.error('[FATAL] DISCORD_TOKEN is missing. Set it in Wispbyte environment variables or .env.');
  process.exit(1);
}

const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
if (NODE_MAJOR < 22) {
  console.warn(`[WARN] Node.js ${process.versions.node} detected. @discordjs/voice v0.19+ requires Node.js >=22.12.0.`);
}

try {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  fs.mkdirSync(CONFIG.cacheDir, { recursive: true });
} catch (err) {
  console.warn('[FS] Could not create data/cache directories:', err.message);
}

// ---------------------------------------------------------------------------
// 2. Persistent Atomic JSON Store (Guild Settings + Custom Playlists)
// ---------------------------------------------------------------------------
const SETTINGS_FILE = path.join(CONFIG.dataDir, 'settings.json');
const PLAYLISTS_FILE = path.join(CONFIG.dataDir, 'playlists.json');

function loadJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (err) {
    console.warn(`[DB] Failed to load ${path.basename(filePath)}:`, err.message);
    return fallback;
  }
}

const saveTimers = new Map();
function saveJsonAtomic(filePath, data) {
  clearTimeout(saveTimers.get(filePath));
  const t = setTimeout(() => {
    try {
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (err) {
      console.warn(`[DB] Failed to save ${path.basename(filePath)}:`, err.message);
    }
  }, 200);
  t.unref?.();
  saveTimers.set(filePath, t);
}

const guildSettingsDb = loadJsonFile(SETTINGS_FILE, {});
const playlistsDb = loadJsonFile(PLAYLISTS_FILE, {});

function getGuildSettings(guildId) {
  if (!Object.hasOwn(guildSettingsDb, guildId) || typeof guildSettingsDb[guildId] !== 'object') {
    guildSettingsDb[guildId] = {
      prefix: CONFIG.defaultPrefix,
      djRoles: [],
      djEnabled: false,
      stay247: false,
      panelChannelId: null,
      panelMessageId: null,
    };
  }
  const s = guildSettingsDb[guildId];
  if (!Array.isArray(s.djRoles)) s.djRoles = [];
  if (!s.prefix) s.prefix = CONFIG.defaultPrefix;
  return s;
}

function saveGuildSettings() {
  saveJsonAtomic(SETTINGS_FILE, guildSettingsDb);
}

function slugifyName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function getUserPlaylists(userId) {
  if (!Object.hasOwn(playlistsDb, userId) || typeof playlistsDb[userId] !== 'object') {
    playlistsDb[userId] = {};
  }
  return playlistsDb[userId];
}

function savePlaylistsDb() {
  saveJsonAtomic(PLAYLISTS_FILE, playlistsDb);
}

function serializeTrackForStorage(t) {
  return {
    title: truncate(t.title || 'Untitled Track', 180),
    author: truncate(t.author || 'Unknown Artist', 120),
    durationMs: Math.max(0, Number(t.durationMs) || 0),
    isLive: Boolean(t.isLive),
    thumbnail: t.thumbnail && isHttpUrl(t.thumbnail) ? t.thumbnail : null,
    webpageUrl: t.webpageUrl && isHttpUrl(t.webpageUrl) ? t.webpageUrl : '',
    query: truncate(t.query || t.webpageUrl || `${t.author || ''} - ${t.title || ''}`.trim(), 300),
    source: t.source || 'youtube',
  };
}

function hydrateStoredTrack(item, requester) {
  return {
    title: item.title || 'Untitled Track',
    author: item.author || 'Unknown Artist',
    durationMs: Math.max(0, Number(item.durationMs) || 0),
    isLive: Boolean(item.isLive),
    thumbnail: item.thumbnail || null,
    webpageUrl: item.webpageUrl || '',
    query: item.query || item.webpageUrl || `${item.author || ''} - ${item.title || ''}`.trim(),
    streamUrl: null,
    streamHeaders: null,
    acodec: '',
    ext: '',
    asr: 0,
    channels: 0,
    source: item.source || 'youtube',
    requester,
    lazy: true,
    isDirectUrl: Boolean(item.source === 'direct' && isDirectAudioUrl(item.webpageUrl || '')),
    resolvedAt: 0,
    _retriedResolve: false,
    _scTried: false,
  };
}

// ---------------------------------------------------------------------------
// 3. Lara Complete Audio DSP Filter Suite (16 Filters + Off)
// ---------------------------------------------------------------------------
const FILTERS = {
  off: { label: 'Off (Pure)', af: null, speed: 1 },
  '8d': { label: '8D Audio', af: 'apulsator=hz=0.125', speed: 1 },
  bass: { label: 'Bass', af: 'equalizer=f=60:width_type=h:width=50:g=4,alimiter=limit=0.95', speed: 1 },
  bassboost: { label: 'Bass Boost', af: 'equalizer=f=60:width_type=h:width=50:g=7,equalizer=f=120:width_type=h:width=70:g=5,alimiter=limit=0.95', speed: 1 },
  chipmunk: { label: 'Chipmunk', af: 'aresample=48000,asetrate=48000*1.35,aresample=48000,atempo=0.9', speed: 1.215 },
  earrape: { label: 'Earrape', af: 'volume=3.2,bass=g=10,alimiter=limit=0.98', speed: 1 },
  equalizer: { label: 'Equalizer (V-Curve)', af: 'equalizer=f=60:t=q:w=1:g=5,equalizer=f=230:t=q:w=1:g=3,equalizer=f=910:t=q:w=1:g=-2,equalizer=f=4000:t=q:w=1:g=3,equalizer=f=14000:t=q:w=1:g=5,alimiter=limit=0.95', speed: 1 },
  karaoke: { label: 'Karaoke', af: 'pan=stereo|c0=0.5*c0-0.5*c1|c1=0.5*c1-0.5*c0', speed: 1 },
  nightcore: { label: 'Nightcore (+25%)', af: 'aresample=48000,asetrate=48000*1.25,aresample=48000', speed: 1.25 },
  pop: { label: 'Pop', af: 'equalizer=f=100:width_type=h:width=100:g=4,equalizer=f=1000:width_type=h:width=500:g=-1,equalizer=f=8000:width_type=h:width=2000:g=4,alimiter=limit=0.95', speed: 1 },
  radio: { label: 'Radio', af: 'highpass=f=300,lowpass=f=3200,acompressor=threshold=-20dB:ratio=4', speed: 1 },
  slowmo: { label: 'Slowmo (-20%)', af: 'atempo=0.8', speed: 0.8 },
  soft: { label: 'Soft / Lo-Fi', af: 'lowpass=f=3500', speed: 1 },
  speed: { label: 'Speed (+35%)', af: 'atempo=1.35', speed: 1.35 },
  treblebass: { label: 'Treble Bass', af: 'bass=g=6,treble=g=5,alimiter=limit=0.95', speed: 1 },
  vaporwave: { label: 'Vaporwave (-20%)', af: 'aresample=48000,asetrate=48000*0.8,aresample=48000', speed: 0.8 },
  loudnorm: { label: 'Loudnorm', af: 'loudnorm=I=-14:TP=-1.5:LRA=11', speed: 1 },
};

// ---------------------------------------------------------------------------
// 4. Binary Detection (FFmpeg + yt-dlp with Safe Probe Timeouts)
// ---------------------------------------------------------------------------
function ensureExecutable(filePath) {
  if (process.platform === 'win32') return;
  try {
    const stat = fs.statSync(filePath);
    if ((stat.mode & 0o111) === 0) fs.chmodSync(filePath, 0o755);
  } catch {}
}

function commandExists(bin, args = ['--version'], timeout = 15_000) {
  try {
    execFileSync(bin, args, { stdio: 'ignore', timeout });
    return true;
  } catch {
    return false;
  }
}

function detectFfmpeg() {
  if (CONFIG.ffmpegPathOverride && fs.existsSync(CONFIG.ffmpegPathOverride)) {
    ensureExecutable(CONFIG.ffmpegPathOverride);
    return CONFIG.ffmpegPathOverride;
  }
  if (commandExists('ffmpeg', ['-version'], 8000)) return 'ffmpeg';
  try {
    const staticPath = require('ffmpeg-static');
    if (staticPath && fs.existsSync(staticPath)) {
      ensureExecutable(staticPath);
      return staticPath;
    }
  } catch {}
  return null;
}

function detectYtdlp() {
  const candidates = [];
  if (CONFIG.ytdlpPathOverride) candidates.push(path.resolve(CONFIG.ytdlpPathOverride));
  candidates.push(
    path.join(__dirname, 'yt-dlp'),
    path.join(__dirname, 'yt-dlp_linux'),
    path.join(__dirname, 'yt-dlp_musllinux'),
    path.join(__dirname, 'yt-dlp_linux_aarch64'),
    path.join(__dirname, 'yt-dlp.exe')
  );
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      ensureExecutable(c);
      if (commandExists(c, ['--version'], 20_000)) return c;
    }
  }
  if (commandExists('yt-dlp', ['--version'], 20_000)) return 'yt-dlp';
  return null;
}

function probeYtdlpCapabilities(bin) {
  const info = {
    bin,
    version: 'unknown',
    supportsJsRuntimes: false,
    supportsRemoteComponents: false,
    supportsNoUpdate: false,
    supportsCookies: false,
  };
  if (!bin) return info;
  try {
    info.version = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 20_000,
    }).trim();
  } catch {}
  try {
    const help = execFileSync(bin, ['--help'], {
      encoding: 'utf8',
      timeout: 25_000,
      maxBuffer: 6 * 1024 * 1024,
    });
    info.supportsJsRuntimes = help.includes('--js-runtimes');
    info.supportsRemoteComponents = help.includes('--remote-components');
    info.supportsNoUpdate = help.includes('--no-update');
    info.supportsCookies = help.includes('--cookies');
  } catch {}
  return info;
}

const FFMPEG_BIN = detectFfmpeg();
const YTDLP_BIN = detectYtdlp();
const YTDLP_CAPS = probeYtdlpCapabilities(YTDLP_BIN);

function isMuslLinux() {
  if (process.platform !== 'linux') return false;
  try {
    const out = execFileSync('ldd', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.toLowerCase().includes('musl');
  } catch (err) {
    return `${err.stdout || ''}${err.stderr || ''}`.toLowerCase().includes('musl');
  }
}

// ---------------------------------------------------------------------------
// 5. Utilities, SSRF Guards & Bulk CSV/TXT Parser
// ---------------------------------------------------------------------------
const BOT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function truncate(str, max) {
  const s = String(str ?? '');
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function formatDuration(ms, isLive = false) {
  if (isLive) return 'LIVE';
  if (!Number.isFinite(ms) || ms <= 0) return '--:--';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parseTimeToSeconds(raw) {
  const str = String(raw || '').trim().toLowerCase();
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) return Math.floor(Number(str));
  if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(str)) {
    const parts = str.split(':').map(Number);
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  const match = str.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (match && (match[1] || match[2] || match[3])) {
    return (Number(match[1]) || 0) * 3600 + (Number(match[2]) || 0) * 60 + (Number(match[3]) || 0);
  }
  return null;
}

function buildProgressBar(elapsedMs, totalMs, length = 16) {
  if (!totalMs || totalMs <= 0) return '▬'.repeat(length);
  const ratio = Math.max(0, Math.min(1, elapsedMs / totalMs));
  const pos = Math.min(length - 1, Math.round(ratio * (length - 1)));
  return `${'▬'.repeat(pos)}🔘${'▬'.repeat(length - 1 - pos)}`;
}

function isHttpUrl(str) {
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isDirectAudioUrl(str) {
  return /\.(mp3|ogg|opus|flac|wav|m4a|aac|webm)(\?|#|$)/i.test(str);
}

function isPrivateIp(ip) {
  const normalized = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (net.isIPv4(normalized)) {
    const [a, b] = normalized.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    return (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80')
    );
  }
  return true;
}

async function assertSafeExternalUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Only http/https URLs are supported.');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private/local addresses are blocked.');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private/local IP addresses are blocked.');
    return u.toString();
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error('URL resolves to a restricted address.');
  }
  return u.toString();
}

function buildHeaderString(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return '';
  const skip = new Set(['accept-encoding', 'host', 'connection', 'content-length']);
  const lines = [];
  for (const [k, v] of Object.entries(headersObj)) {
    if (!k || v == null) continue;
    const lk = k.toLowerCase();
    if (skip.has(lk)) continue;
    const cleanKey = String(k).replace(/[\r\n:]/g, '').trim();
    const cleanVal = String(v).replace(/[\r\n]/g, '').trim();
    if (cleanKey && cleanVal) lines.push(`${cleanKey}: ${cleanVal}`);
  }
  return lines.length ? `${lines.join('\r\n')}\r\n` : '';
}

function buildFilterChain(filterKey, volume) {
  const parts = [];
  const preset = FILTERS[filterKey];
  if (preset && preset.af) parts.push(preset.af);
  const vol = Math.max(0, Math.min(200, Number(volume) || 100));
  if (vol !== 100) {
    parts.push(`volume=${(vol / 100).toFixed(2)}`);
    if (vol > 100) parts.push('alimiter=limit=0.95');
  }
  return parts.length ? parts.join(',') : null;
}

function killChild(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {}
  const timer = setTimeout(() => {
    try {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    } catch {}
  }, 600);
  timer.unref?.();
}

function formatMemoryMb() {
  const mem = process.memoryUsage();
  return `${Math.round(mem.rss / 1048576)} MB RSS / ${Math.round(mem.heapUsed / 1048576)} MB Heap`;
}

function formatUptime(sec) {
  const s = Math.floor(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m || !parts.length) parts.push(`${m}m`);
  return parts.join(' ');
}

function isResolvedStreamFresh(track) {
  if (!track || !track.streamUrl) return false;
  if (track.isDirectUrl) return true;
  if (Date.now() - (track.resolvedAt || 0) > 25 * 60 * 1000) return false;
  try {
    const u = new URL(track.streamUrl);
    const exp = Number(u.searchParams.get('expire'));
    if (exp && Number.isFinite(exp)) return exp * 1000 - Date.now() > 60_000;
  } catch {}
  return true;
}

function getEffectiveBitrateKbps(guild, voiceChannelId) {
  const ch = guild?.channels?.cache?.get(voiceChannelId);
  const raw = ch?.bitrate || 96000;
  return Math.max(64, Math.min(96, Math.round(raw / 1000)));
}

function extractYouTubeId(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split('/')[0] || null;
    if (u.hostname.includes('youtube.com')) {
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([a-zA-Z0-9_-]{11})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

// RFC-4180 CSV parser (handles Exportify quoted titles with commas!)
function parseCsvRow(line) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseBulkInputText(rawText, isCsvHint = false) {
  const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];

  // Exportify / generic CSV detection
  const firstRow = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
  const titleIdx = firstRow.findIndex((h) => h === 'track name' || h === 'title' || h === 'song' || h === 'name');
  const artistIdx = firstRow.findIndex((h) => h === 'artist name(s)' || h === 'artist name' || h === 'artists' || h === 'artist');
  const durationIdx = firstRow.findIndex((h) => h === 'duration (ms)' || h === 'duration_ms');
  const urlIdx = firstRow.findIndex((h) => h === 'url' || h === 'link' || h === 'track url');

  if ((isCsvHint || firstRow.length >= 2) && (titleIdx !== -1 || urlIdx !== -1)) {
    const out = [];
    for (let i = 1; i < lines.length && out.length < CONFIG.maxBulkItems; i++) {
      const cols = parseCsvRow(lines[i]);
      const url = urlIdx !== -1 ? cols[urlIdx] : '';
      const title = titleIdx !== -1 ? cols[titleIdx] : '';
      const artist = artistIdx !== -1 ? (cols[artistIdx] || '').replace(/;/g, ', ') : '';
      const durMs = durationIdx !== -1 ? Number(cols[durationIdx]) || 0 : 0;
      if (url && isHttpUrl(url)) {
        out.push({ kind: 'query', value: url });
      } else if (title) {
        out.push({
          kind: 'lazyTrack',
          title,
          author: artist || 'Unknown Artist',
          durationMs: durMs,
          query: artist ? `${artist} - ${title} audio` : `${title} audio`,
        });
      }
    }
    if (out.length) return out;
  }

  // Plain text / list of URLs or song names
  let items = [];
  if (lines.length === 1 && !lines[0].includes('\n')) {
    if (lines[0].includes(';')) items = lines[0].split(';');
    else if (lines[0].includes(',') && (lines[0].match(/https?:\/\//g)?.length || 0) >= 2) items = lines[0].split(',');
    else if (lines[0].includes(',') && !/^https?:\/\//i.test(lines[0])) items = lines[0].split(',');
    else items = [lines[0]];
  } else {
    for (const line of lines) {
      if (/^#|^\/\//.test(line)) continue;
      if (line.includes(';') && !isHttpUrl(line)) items.push(...line.split(';'));
      else items.push(line);
    }
  }

  return items
    .map((s) => s.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .slice(0, CONFIG.maxBulkItems)
    .map((value) => ({ kind: 'query', value }));
}

async function fetchAttachmentText(attachment) {
  if (!attachment) return null;
  if (attachment.size > 2 * 1024 * 1024) throw new Error('File too large (max 2 MB).');
  const u = new URL(attachment.url);
  if (!['cdn.discordapp.com', 'media.discordapp.net'].includes(u.hostname)) {
    throw new Error('Unsupported attachment host.');
  }
  const name = (attachment.name || '').toLowerCase();
  if (!name.endsWith('.txt') && !name.endsWith('.csv') && !(attachment.contentType || '').startsWith('text/')) {
    throw new Error('Upload a `.txt` or `.csv` playlist file.');
  }
  const res = await fetch(attachment.url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Could not download attachment (HTTP ${res.status}).`);
  return res.text();
}

// ---------------------------------------------------------------------------
// 6. Resilient yt-dlp Runner (Concurrency Semaphore + Error Diagnostics + Fallbacks)
// ---------------------------------------------------------------------------
let lastResolveLatencyMs = 0;
let lastYtdlpError = 'None';
let activeYtdlpCount = 0;
const ytdlpWaiters = [];

async function withYtdlpSlot(fn) {
  while (activeYtdlpCount >= 1) {
    await new Promise((resolve) => ytdlpWaiters.push(resolve));
  }
  activeYtdlpCount++;
  try {
    return await fn();
  } finally {
    activeYtdlpCount--;
    const next = ytdlpWaiters.shift();
    if (next) next();
  }
}

function buildBaseYtdlpArgs({ remoteComponents = false, playerClient = null, keepWarnings = false } = {}) {
  const args = ['--no-progress', '--socket-timeout', '15', '--extractor-retries', '2'];
  if (!keepWarnings) args.push('--no-warnings');
  if (YTDLP_CAPS.supportsNoUpdate) args.push('--no-update');
  if (YTDLP_CAPS.supportsJsRuntimes && NODE_MAJOR >= 22) {
    args.push('--js-runtimes', `node:${process.execPath}`);
  }
  if (remoteComponents && YTDLP_CAPS.supportsRemoteComponents) {
    args.push('--remote-components', 'ejs:github');
  }
  const pc = playerClient || CONFIG.ytdlpPlayerClient;
  if (pc) {
    args.push('--extractor-args', `youtube:player_client=${pc}`);
  }
  if (CONFIG.cookiesFile && YTDLP_CAPS.supportsCookies && fs.existsSync(CONFIG.cookiesFile)) {
    args.push('--cookies', CONFIG.cookiesFile);
  }
  return args;
}

function classifyYtdlpFailure({ code, signal, timedOut, stderr, stdout, spawnError }) {
  if (spawnError) return `Could not launch yt-dlp: ${spawnError.message}`;
  if (timedOut) {
    return `yt-dlp timed out after ${Math.round(CONFIG.ytdlpTimeoutMs / 1000)}s (slow container CPU, JS challenge stall, or IP throttle)`;
  }
  if (signal === 'SIGKILL') {
    return 'yt-dlp was killed by host (SIGKILL — likely out of memory on 512 MB plan)';
  }
  const cleanErr = stripAnsi(stderr).trim();
  const lines = cleanErr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => /^ERROR:/i.test(l));
  if (errorLine) return errorLine;
  if (lines.length) return lines.slice(-2).join(' | ');
  if (signal) return `yt-dlp terminated by signal ${signal}`;
  if (!String(stdout || '').trim()) return `yt-dlp exited with code ${code} and returned no output`;
  return `yt-dlp failed (exit code ${code})`;
}

function isBotOr403Error(msg) {
  return /not a bot|sign in to confirm|http error 403|forbidden|timed out|player response|sabr|ip|blocked/i.test(String(msg || ''));
}

function runYtdlpOnce(args, timeoutMs = CONFIG.ytdlpTimeoutMs) {
  return withYtdlpSlot(
    () =>
      new Promise((resolve, reject) => {
        const env = {
          ...process.env,
          XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || CONFIG.cacheDir,
          PYTHONUNBUFFERED: '1',
        };
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const maxStdout = 24 * 1024 * 1024;
        const maxStderr = 32 * 1024;

        let proc;
        try {
          proc = spawn(YTDLP_BIN, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env,
          });
        } catch (spawnError) {
          return reject(new Error(classifyYtdlpFailure({ spawnError })));
        }

        const timer = setTimeout(() => {
          timedOut = true;
          killChild(proc);
        }, timeoutMs);
        timer.unref?.();

        proc.stdout.on('data', (chunk) => {
          if (stdout.length < maxStdout) stdout += chunk.toString('utf8');
        });
        proc.stderr.on('data', (chunk) => {
          stderr = (stderr + chunk.toString('utf8')).slice(-maxStderr);
        });

        proc.on('error', (spawnError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(classifyYtdlpFailure({ spawnError })));
        });

        proc.on('close', (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code === 0 && !timedOut && stdout.trim()) {
            return resolve({ stdout, stderr });
          }
          const msg = classifyYtdlpFailure({ code, signal, timedOut, stderr, stdout });
          const err = new Error(msg);
          err.stderr = stderr;
          err.timedOut = timedOut;
          err.signal = signal;
          reject(err);
        });
      })
  );
}

const isPreview = (info) => /preview/i.test(String(info?.format_id || ''));

async function ytdlpJson(target, options = {}) {
  // Take 5 SoundCloud results and use the first one that is not a preview.
  const search = !options.flatPlaylist && /^scsearch1:/.test(target);
  const data = await ytdlpJsonRaw(
    search ? target.replace('scsearch1:', 'scsearch5:') : target,
    search ? { ...options, timeoutMs: Math.max(CONFIG.ytdlpTimeoutMs, 90_000) } : options
  );
  if (options.flatPlaylist) return data;
  if (search) {
    const full = (data.entries || []).find((e) => e && !isPreview(e));
    if (!full) throw new Error('SoundCloud only has a 30-second preview of this song.');
    return full;
  }
  if (isPreview(data)) throw new Error('SoundCloud only has a 30-second preview of this song.');
  return data;
}

async function ytdlpJsonRaw(target, { flatPlaylist = false, playlistEnd = null, format = 'bestaudio[acodec=opus]/bestaudio/best', timeoutMs = CONFIG.ytdlpTimeoutMs } = {}) {
  if (!YTDLP_BIN) {
    throw new Error('yt-dlp binary not found on server. Upload yt-dlp_linux or yt-dlp_musllinux next to index.js.');
  }

  const attempts = [
    { remoteComponents: false, playerClient: null, fmt: format, keepWarnings: false },
  ];

  const t0 = Date.now();
  let lastErr = null;

  for (let i = 0; i < attempts.length; i++) {
    const opt = attempts[i];
    const args = buildBaseYtdlpArgs({
      remoteComponents: opt.remoteComponents,
      playerClient: opt.playerClient,
      keepWarnings: opt.keepWarnings,
    });
    if (flatPlaylist) {
      args.push('--flat-playlist', '-J');
      if (playlistEnd) args.push('--playlist-end', String(playlistEnd));
    } else {
      args.push('--no-playlist', '-f', opt.fmt, '-J');
    }
    args.push('--', target);

    try {
      const { stdout } = await runYtdlpOnce(args, timeoutMs);
      lastResolveLatencyMs = Date.now() - t0;
      const trimmed = stdout.trim();
      const jsonStart = trimmed.indexOf('{');
      return JSON.parse(jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed);
    } catch (err) {
      lastErr = err;
      lastYtdlpError = truncate(err.message, 260);
      const raw = `${err.message} ${err.stderr || ''}`;

      // Queue EJS remote component retry once if relevant
      if (
        !opt.remoteComponents &&
        YTDLP_CAPS.supportsRemoteComponents &&
        !attempts.some((a) => a.remoteComponents) &&
        /remote component|ejs|challenge solver|n challenge|signature/i.test(raw)
      ) {
        attempts.push({ remoteComponents: true, playerClient: null, fmt: 'bestaudio/best', keepWarnings: true });
        continue;
      }

      // Queue alternate YouTube client + broader format retry once (never duplicate)
      const isYtTarget = !flatPlaylist && (/youtube\.com|youtu\.be|^ytsearch/i.test(target));
      if (
        isYtTarget &&
        !attempts.some((a) => a.playerClient === 'default,-android_vr') &&
        /format is not available|http error 403|forbidden|timed out|player|nsig|sabr|empty|no output/i.test(raw) &&
        !/not a bot|sign in to confirm/i.test(raw)
      ) {
        attempts.push({
          remoteComponents: opt.remoteComponents,
          playerClient: 'default,-android_vr',
          fmt: 'bestaudio/best',
          keepWarnings: true,
        });
      }
    }
  }

  throw lastErr || new Error('yt-dlp failed');
}

function mapYtdlpInfoToTrack(info, requester, sourceFallback = 'youtube') {
  const isLive = Boolean(info.is_live || info.live_status === 'is_live');
  const webpageUrl = info.webpage_url || info.original_url || info.url || '';
  const extractor = String(info.extractor_key || info.extractor || sourceFallback).toLowerCase();
  const source = extractor.includes('soundcloud')
    ? 'soundcloud'
    : extractor.includes('youtube')
      ? 'youtube'
      : sourceFallback;
  const thumb =
    info.thumbnail ||
    (Array.isArray(info.thumbnails) && info.thumbnails.length
      ? info.thumbnails[info.thumbnails.length - 1].url
      : null);

  return {
    title: info.title || 'Untitled Track',
    author: info.uploader || info.channel || info.artist || 'Unknown Artist',
    durationMs: isLive ? 0 : Math.max(0, Math.round((Number(info.duration) || 0) * 1000)),
    isLive,
    thumbnail: thumb,
    webpageUrl,
    query: webpageUrl || info.title || '',
    streamUrl: info.url && isHttpUrl(info.url) && info.url !== webpageUrl ? info.url : null,
    streamHeaders: info.http_headers || null,
    acodec: String(info.acodec || '').toLowerCase(),
    ext: String(info.ext || '').toLowerCase(),
    asr: Number(info.asr) || 0,
    channels: Number(info.audio_channels) || 0,
    source,
    requester,
    lazy: false,
    isDirectUrl: false,
    resolvedAt: info.url ? Date.now() : 0,
    _retriedResolve: false,
    _scTried: source === 'soundcloud',
  };
}

async function resolveOnSoundCloud(track) {
  const searchQuery = `${track.author && track.author !== 'Unknown Artist' ? track.author : ''} ${track.title || track.query}`
    .replace(/\baudio\b/gi, '')
    .trim();
  const data = await ytdlpJson(`scsearch1:${searchQuery}`, { flatPlaylist: false, format: 'bestaudio/best' });
  const info = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
  if (!info) throw new Error('SoundCloud fallback found no match.');
  return mapYtdlpInfoToTrack(info, track.requester, 'soundcloud');
}

async function resolveTrack(track) {
  if (!track || track.isDirectUrl) return track;
  if (!track.lazy && isResolvedStreamFresh(track)) return track;

  const isUrlTarget = track.webpageUrl && isHttpUrl(track.webpageUrl);
  const target = isUrlTarget
    ? track.webpageUrl
    : `${CONFIG.defaultSearchPlatform}1:${track.query}`;

  let fresh;
  try {
    const data = await ytdlpJson(target, { flatPlaylist: false });
    const info = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
    if (!info) throw new Error(`No playable result found for "${truncate(track.title || track.query, 60)}".`);
    fresh = mapYtdlpInfoToTrack(info, track.requester, track.source);
  } catch (err) {
    // Automatic SoundCloud fallback when YouTube bot-checks/blocks the server IP
    if (CONFIG.autoScFallback && !track._scTried && CONFIG.defaultSearchPlatform === 'ytsearch' && isBotOr403Error(err.message)) {
      track._scTried = true;
      console.warn(`[FALLBACK] YouTube blocked/failed (${err.message}). Retrying on SoundCloud for "${track.title || track.query}"`);
      fresh = await resolveOnSoundCloud(track);
    } else {
      throw err;
    }
  }

  const preserveMeta = track.source === 'spotify' || track.source === 'deezer' || track.source === 'apple';
  track.title = preserveMeta && track.title ? track.title : fresh.title;
  track.author = preserveMeta && track.author && track.author !== 'Unknown Artist' ? track.author : fresh.author;
  track.thumbnail = preserveMeta && track.thumbnail ? track.thumbnail : fresh.thumbnail;
  track.durationMs = fresh.durationMs || track.durationMs;
  track.isLive = fresh.isLive;
  track.webpageUrl = fresh.webpageUrl || track.webpageUrl;
  track.streamUrl = fresh.streamUrl;
  track.streamHeaders = fresh.streamHeaders;
  track.acodec = fresh.acodec;
  track.ext = fresh.ext;
  track.asr = fresh.asr;
  track.channels = fresh.channels;
  track.source = fresh.source === 'soundcloud' && track.source === 'youtube' ? 'soundcloud' : track.source;
  track.lazy = false;
  track.resolvedAt = Date.now();
  return track;
}

// ---------------------------------------------------------------------------
// 7. Spotify (API + Embed), Deezer (No-Key API) & Apple Music Resolvers
// ---------------------------------------------------------------------------
let spotifyToken = null;
let spotifyTokenExpiresAt = 0;

async function getSpotifyToken() {
  if (!CONFIG.spotifyClientId || !CONFIG.spotifyClientSecret) return null;
  if (spotifyToken && Date.now() < spotifyTokenExpiresAt - 60_000) return spotifyToken;
  const auth = Buffer.from(`${CONFIG.spotifyClientId}:${CONFIG.spotifyClientSecret}`).toString('base64');
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) throw new Error(`Spotify auth failed (HTTP ${res.status})`);
  const data = await res.json();
  spotifyToken = data.access_token;
  spotifyTokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  return spotifyToken;
}

async function spotifyApiGet(endpoint) {
  const token = await getSpotifyToken();
  if (!token) throw new Error('Spotify credentials not configured');
  const res = await fetch(`https://api.spotify.com/v1${endpoint}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const err = new Error(`Spotify API HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function parseSpotifyUrl(rawUrl) {
  const uriMatch = rawUrl.match(/^spotify:(track|album|playlist):([a-zA-Z0-9]+)$/);
  if (uriMatch) return { type: uriMatch[1], id: uriMatch[2] };
  try {
    const u = new URL(rawUrl);
    if (!u.hostname.endsWith('spotify.com')) return null;
    const m = u.pathname.match(/\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/([a-zA-Z0-9]+)/i);
    if (!m) return null;
    return { type: m[1].toLowerCase(), id: m[2] };
  } catch {
    return null;
  }
}

async function fetchSpotifyEmbed(type, id, requester) {
  const res = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {
    headers: { 'User-Agent': BOT_UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Spotify embed HTTP ${res.status}`);
  const html = await res.text();
  const match = html.match(/<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) throw new Error('Spotify embed payload missing.');
  const entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error('Spotify embed entity not found.');

  const cover = entity.coverArt?.sources?.[0]?.url || entity.visualIdentity?.image?.[0]?.url || null;
  const cleanStr = (s) => String(s || '').replace(/\u00a0/g, ' ').trim();

  if (type === 'track') {
    const title = cleanStr(entity.name || entity.title);
    const author =
      (Array.isArray(entity.artists) && entity.artists.map((a) => cleanStr(a.name)).filter(Boolean).join(', ')) ||
      cleanStr(entity.subtitle) ||
      'Unknown Artist';
    if (!title) throw new Error('Could not parse Spotify track title.');
    return {
      collectionName: null,
      note: null,
      tracks: [
        {
          title,
          author,
          durationMs: Number(entity.duration) || 0,
          isLive: false,
          thumbnail: cover,
          webpageUrl: '',
          query: `${author} - ${title} audio`,
          streamUrl: null,
          streamHeaders: null,
          source: 'spotify',
          requester,
          lazy: true,
          isDirectUrl: false,
          resolvedAt: 0,
        },
      ],
    };
  }

  const list = Array.isArray(entity.trackList) ? entity.trackList : [];
  if (!list.length) throw new Error('No tracks found in Spotify embed.');
  const tracks = list.slice(0, CONFIG.maxPlaylistImport).map((t) => {
    const title = cleanStr(t.title || t.name);
    const author = cleanStr(t.subtitle) || 'Unknown Artist';
    return {
      title,
      author,
      durationMs: Number(t.duration) || 0,
      isLive: false,
      thumbnail: cover,
      webpageUrl: '',
      query: `${author} - ${title} audio`,
      streamUrl: null,
      streamHeaders: null,
      source: 'spotify',
      requester,
      lazy: true,
      isDirectUrl: false,
      resolvedAt: 0,
    };
  });
  const note =
    type === 'playlist' && list.length >= 100
      ? 'Spotify embed caps playlists at ~100 tracks. Export with Exportify (.csv) and pass it to `/bulkplay file:` for unlimited tracks.'
      : null;
  return { collectionName: cleanStr(entity.name || entity.title) || `Spotify ${type}`, note, tracks };
}

async function resolveSpotifyInput(rawUrl, requester) {
  let targetUrl = rawUrl;
  try {
    const u = new URL(rawUrl);
    if (u.hostname === 'spotify.link' || u.hostname === 'spoti.fi') {
      const res = await fetch(rawUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(7000) });
      if (!new URL(res.url).hostname.endsWith('spotify.com')) throw new Error('Invalid Spotify shortlink target.');
      targetUrl = res.url;
    }
  } catch (err) {
    if (rawUrl.includes('spotify.link') || rawUrl.includes('spoti.fi')) throw err;
  }

  const parsed = parseSpotifyUrl(targetUrl);
  if (!parsed) throw new Error('Unsupported Spotify link. Use track, album, or playlist URLs.');
  const { type, id } = parsed;

  if (CONFIG.spotifyClientId && CONFIG.spotifyClientSecret) {
    try {
      if (type === 'track') {
        const t = await spotifyApiGet(`/tracks/${id}`);
        const author = (t.artists || []).map((a) => a.name).join(', ') || 'Unknown Artist';
        return {
          collectionName: null,
          note: null,
          tracks: [{
            title: t.name, author, durationMs: Number(t.duration_ms) || 0, isLive: false,
            thumbnail: t.album?.images?.[0]?.url || null, webpageUrl: '',
            query: `${author} - ${t.name} audio`, streamUrl: null, streamHeaders: null,
            source: 'spotify', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
          }],
        };
      }
      if (type === 'album') {
        const album = await spotifyApiGet(`/albums/${id}`);
        const cover = album.images?.[0]?.url || null;
        const tracks = [];
        let page = album.tracks;
        while (page && tracks.length < CONFIG.maxPlaylistImport) {
          for (const t of page.items || []) {
            if (tracks.length >= CONFIG.maxPlaylistImport) break;
            const author = (t.artists || []).map((a) => a.name).join(', ') || 'Unknown Artist';
            tracks.push({
              title: t.name, author, durationMs: Number(t.duration_ms) || 0, isLive: false,
              thumbnail: cover, webpageUrl: '', query: `${author} - ${t.name} audio`,
              streamUrl: null, streamHeaders: null, source: 'spotify', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
            });
          }
          page = page.next ? await spotifyApiGet(page.next.replace('https://api.spotify.com/v1', '')) : null;
        }
        if (tracks.length) return { collectionName: album.name || 'Spotify Album', note: null, tracks };
      }
      if (type === 'playlist') {
        const meta = await spotifyApiGet(`/playlists/${id}?fields=name,images`);
        const cover = meta.images?.[0]?.url || null;
        const tracks = [];
        let endpoint = `/playlists/${id}/items?limit=100`;
        while (endpoint && tracks.length < CONFIG.maxPlaylistImport) {
          const page = await spotifyApiGet(endpoint);
          for (const entry of page.items || []) {
            if (tracks.length >= CONFIG.maxPlaylistImport) break;
            const t = entry?.item || entry?.track;
            if (!t || !t.name || t.type === 'episode') continue;
            const author = (t.artists || []).map((a) => a.name).join(', ') || 'Unknown Artist';
            tracks.push({
              title: t.name, author, durationMs: Number(t.duration_ms) || 0, isLive: false,
              thumbnail: t.album?.images?.[0]?.url || cover, webpageUrl: '',
              query: `${author} - ${t.name} audio`, streamUrl: null, streamHeaders: null,
              source: 'spotify', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
            });
          }
          endpoint = page.next ? page.next.replace('https://api.spotify.com/v1', '') : null;
        }
        if (tracks.length) return { collectionName: meta.name || 'Spotify Playlist', note: null, tracks };
      }
    } catch (err) {
      if (err.status !== 403 && err.status !== 404) {
        console.warn(`[SPOTIFY] API fallback to embed (${type}/${id}):`, err.message);
      }
    }
  }
  return fetchSpotifyEmbed(type, id, requester);
}

async function resolveDeezerInput(rawUrl, requester) {
  let targetUrl = rawUrl;
  const u0 = new URL(rawUrl);
  if (u0.hostname.includes('deezer.page.link')) {
    const res = await fetch(rawUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(7000) });
    targetUrl = res.url;
  }
  const m = new URL(targetUrl).pathname.match(/\/(track|album|playlist)\/(\d+)/i);
  if (!m) throw new Error('Unsupported Deezer link. Use track, album, or playlist URLs.');
  const [, typeRaw, id] = m;
  const type = typeRaw.toLowerCase();

  const dzGet = async (endpoint) => {
    const res = await fetch(`https://api.deezer.com${endpoint}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Deezer HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || 'Deezer API error');
    return data;
  };

  if (type === 'track') {
    const t = await dzGet(`/track/${id}`);
    const author = t.artist?.name || 'Unknown Artist';
    return {
      collectionName: null,
      note: null,
      tracks: [{
        title: t.title, author, durationMs: (Number(t.duration) || 0) * 1000, isLive: false,
        thumbnail: t.album?.cover_medium || null, webpageUrl: '',
        query: `${author} - ${t.title} audio`, streamUrl: null, streamHeaders: null,
        source: 'deezer', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
      }],
    };
  }

  const meta = await dzGet(`/${type}/${id}`);
  const cover = meta.picture_medium || meta.cover_medium || null;
  const tracks = [];
  let endpoint = `/${type}/${id}/tracks?limit=100`;
  while (endpoint && tracks.length < CONFIG.maxPlaylistImport) {
    const page = await dzGet(endpoint);
    for (const t of page.data || []) {
      if (tracks.length >= CONFIG.maxPlaylistImport) break;
      const author = t.artist?.name || 'Unknown Artist';
      tracks.push({
        title: t.title, author, durationMs: (Number(t.duration) || 0) * 1000, isLive: false,
        thumbnail: t.album?.cover_medium || cover, webpageUrl: '',
        query: `${author} - ${t.title} audio`, streamUrl: null, streamHeaders: null,
        source: 'deezer', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
      });
    }
    endpoint = page.next ? page.next.replace('https://api.deezer.com', '') : null;
  }
  if (!tracks.length) throw new Error(`No tracks found in that Deezer ${type}.`);
  return { collectionName: meta.title || `Deezer ${type}`, note: null, tracks };
}

async function resolveAppleMusicInput(rawUrl, requester) {
  const res = await fetch(rawUrl, {
    headers: { 'User-Agent': BOT_UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Apple Music HTTP ${res.status}`);
  const html = await res.text();
  const isTrack = new URL(rawUrl).searchParams.has('i') || /\/song\//i.test(rawUrl);

  const ldBlocks = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const b of ldBlocks) {
    try {
      const json = JSON.parse(b[1]);
      if (json['@type'] === 'MusicRecording' || (isTrack && json.name && json.byArtist)) {
        const artist = Array.isArray(json.byArtist) ? json.byArtist.map((a) => a.name).join(', ') : (json.byArtist?.name || 'Unknown Artist');
        return {
          collectionName: null, note: null,
          tracks: [{
            title: json.name, author: artist, durationMs: 0, isLive: false,
            thumbnail: json.image || null, webpageUrl: '',
            query: `${artist} - ${json.name} audio`, streamUrl: null, streamHeaders: null,
            source: 'apple', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
          }],
        };
      }
      if (Array.isArray(json.track) && json.track.length) {
        const fallbackArtist = Array.isArray(json.byArtist) ? json.byArtist.map((a) => a.name).join(', ') : (json.byArtist?.name || '');
        const tracks = json.track.slice(0, CONFIG.maxPlaylistImport).map((t) => {
          const title = t.name || 'Untitled';
          const author = (Array.isArray(t.byArtist) ? t.byArtist.map((a) => a.name).join(', ') : t.byArtist?.name) || fallbackArtist || 'Unknown Artist';
          return {
            title, author, durationMs: 0, isLive: false, thumbnail: json.image || null,
            webpageUrl: '', query: `${author} - ${title} audio`, streamUrl: null, streamHeaders: null,
            source: 'apple', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
          };
        });
        return { collectionName: json.name || 'Apple Music', note: null, tracks };
      }
    } catch {}
  }

  // Fallback og:title extraction for single tracks
  const ogTitle = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)?.[1];
  if (ogTitle) {
    const clean = ogTitle.replace(/\s*[-–|]\s*Apple Music.*$/i, '').replace(/\s+by\s+/i, ' - ').trim();
    return {
      collectionName: null, note: null,
      tracks: [{
        title: clean, author: 'Apple Music', durationMs: 0, isLive: false,
        thumbnail: null, webpageUrl: '', query: `${clean} audio`, streamUrl: null, streamHeaders: null,
        source: 'apple', requester, lazy: true, isDirectUrl: false, resolvedAt: 0,
      }],
    };
  }
  throw new Error('Could not read tracks from that Apple Music page.');
}

// ---------------------------------------------------------------------------
// 8. Autocomplete & Unified Input / Bulk Resolver
// ---------------------------------------------------------------------------
const suggestCache = new Map();

async function fetchAutocompleteSuggestions(query) {
  const q = query.trim();
  if (!q || isHttpUrl(q) || q.startsWith('spotify:')) return [];
  const key = q.toLowerCase();
  const cached = suggestCache.get(key);
  if (cached && Date.now() - cached.ts < 5 * 60_000) return cached.items;
  try {
    const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(1800) });
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data?.[1]) ? data[1].filter((x) => typeof x === 'string').slice(0, 10) : [];
    if (suggestCache.size > 120) suggestCache.delete(suggestCache.keys().next().value);
    suggestCache.set(key, { ts: Date.now(), items });
    return items;
  } catch {
    return [];
  }
}

async function resolveInput(rawQuery, requester, forcePlaylist = false) {
  const query = rawQuery.trim();
  if (!query) throw new Error('Please provide a song name or link.');

  if (query.startsWith('spotify:') || (isHttpUrl(query) && /(^|\.)(spotify\.com|spotify\.link|spoti\.fi)$/i.test(new URL(query).hostname))) {
    return resolveSpotifyInput(query, requester);
  }
  if (isHttpUrl(query) && /(^|\.)(deezer\.com|deezer\.page\.link)$/i.test(new URL(query).hostname)) {
    return resolveDeezerInput(query, requester);
  }
  if (isHttpUrl(query) && /(^|\.)music\.apple\.com$/i.test(new URL(query).hostname)) {
    return resolveAppleMusicInput(query, requester);
  }

  if (isHttpUrl(query)) {
    const u = new URL(query);
    const host = u.hostname.toLowerCase();
    const isYtPlaylist =
      host.includes('youtube.com') &&
      ((u.pathname === '/playlist' && u.searchParams.has('list')) ||
        (forcePlaylist && u.searchParams.has('list') && !u.searchParams.get('list').startsWith('RD')));
    const isScPlaylist = host.includes('soundcloud.com') && u.pathname.includes('/sets/');

    if (isYtPlaylist || isScPlaylist) {
      const data = await ytdlpJson(query, {
        flatPlaylist: true,
        playlistEnd: CONFIG.maxPlaylistImport,
        timeoutMs: Math.max(CONFIG.ytdlpTimeoutMs, 60_000),
      });
      const entries = (data.entries || []).filter(Boolean).slice(0, CONFIG.maxPlaylistImport);
      if (!entries.length) throw new Error('No playable tracks found in that playlist.');
      const tracks = entries.map((e) => {
        let entryUrl = e.url || e.webpage_url || '';
        if (entryUrl && !isHttpUrl(entryUrl) && host.includes('youtube.com')) {
          entryUrl = `https://www.youtube.com/watch?v=${entryUrl}`;
        }
        return {
          title: e.title || 'Untitled Track',
          author: e.uploader || e.channel || 'Unknown Artist',
          durationMs: Math.max(0, Math.round((Number(e.duration) || 0) * 1000)),
          isLive: Boolean(e.is_live),
          thumbnail: e.thumbnails?.[0]?.url || e.thumbnail || null,
          webpageUrl: entryUrl,
          query: entryUrl || e.title || '',
          streamUrl: null,
          streamHeaders: null,
          source: isScPlaylist ? 'soundcloud' : 'youtube',
          requester,
          lazy: true,
          isDirectUrl: false,
          resolvedAt: 0,
        };
      });
      return { collectionName: data.title || 'Playlist', note: null, tracks };
    }

    if (isDirectAudioUrl(query) && !host.includes('youtube.com') && !host.includes('youtu.be') && !host.includes('soundcloud.com')) {
      const safeUrl = await assertSafeExternalUrl(query);
      const nameFromPath = decodeURIComponent(u.pathname.split('/').pop() || 'Direct Audio Stream').slice(0, 100);
      return {
        collectionName: null,
        note: null,
        tracks: [{
          title: nameFromPath, author: u.hostname, durationMs: 0, isLive: true,
          thumbnail: null, webpageUrl: safeUrl, query: safeUrl, streamUrl: safeUrl, streamHeaders: null,
          acodec: '', ext: '', asr: 0, channels: 0, source: 'direct', requester,
          lazy: false, isDirectUrl: true, resolvedAt: Date.now(),
        }],
      };
    }

    const data = await ytdlpJson(query, { flatPlaylist: false });
    const info = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
    if (!info) throw new Error('Could not extract audio from that URL.');
    return { collectionName: null, note: null, tracks: [mapYtdlpInfoToTrack(info, requester, 'direct')] };
  }

  // Search query with automatic SoundCloud fallback if YouTube bot-checks
  try {
    const data = await ytdlpJson(`${CONFIG.defaultSearchPlatform}1:${query}`, { flatPlaylist: false });
    const info = Array.isArray(data.entries) ? data.entries.find(Boolean) : data;
    if (!info) throw new Error(`No results found for "${truncate(query, 80)}".`);
    return {
      collectionName: null,
      note: null,
      tracks: [mapYtdlpInfoToTrack(info, requester, CONFIG.defaultSearchPlatform === 'scsearch' ? 'soundcloud' : 'youtube')],
    };
  } catch (err) {
    if (CONFIG.autoScFallback && CONFIG.defaultSearchPlatform === 'ytsearch' && isBotOr403Error(err.message)) {
      console.warn(`[FALLBACK] Search blocked on YouTube (${err.message}). Retrying on SoundCloud for "${query}".`);
      const scData = await ytdlpJson(`scsearch1:${query}`, { flatPlaylist: false, format: 'bestaudio/best' });
      const info = Array.isArray(scData.entries) ? scData.entries.find(Boolean) : scData;
      if (!info) throw err;
      return {
        collectionName: null,
        note: 'YouTube blocked this host IP — playing from SoundCloud automatically.',
        tracks: [mapYtdlpInfoToTrack(info, requester, 'soundcloud')],
      };
    }
    throw err;
  }
}

function isCollectionUrl(val) {
  if (val.startsWith('spotify:')) return true;
  if (!isHttpUrl(val)) return false;
  try {
    const u = new URL(val);
    const h = u.hostname.toLowerCase();
    return (
      h.includes('spotify.com') || h.includes('spotify.link') || h.includes('spoti.fi') ||
      h.includes('deezer.com') || h.includes('deezer.page.link') ||
      h.includes('music.apple.com') ||
      (h.includes('youtube.com') && u.searchParams.has('list')) ||
      (h.includes('soundcloud.com') && u.pathname.includes('/sets/'))
    );
  } catch {
    return false;
  }
}

async function resolveBulkItems(parsedItems, requester, onProgress) {
  const tracks = [];
  const errors = [];
  const notes = [];

  for (let i = 0; i < parsedItems.length; i++) {
    if (tracks.length >= CONFIG.maxQueueSize) break;
    const item = parsedItems[i];
    if (item.kind === 'lazyTrack') {
      tracks.push({
        title: item.title,
        author: item.author,
        durationMs: item.durationMs || 0,
        isLive: false,
        thumbnail: null,
        webpageUrl: '',
        query: item.query,
        streamUrl: null,
        streamHeaders: null,
        source: 'spotify',
        requester,
        lazy: true,
        isDirectUrl: false,
        resolvedAt: 0,
      });
      continue;
    }

    const val = item.value;
    if (isCollectionUrl(val)) {
      if (onProgress) await onProgress(i + 1, parsedItems.length, tracks.length, val).catch(() => {});
      try {
        const res = await resolveInput(val, requester, true);
        if (res.note && !notes.includes(res.note)) notes.push(res.note);
        tracks.push(...res.tracks);
      } catch (err) {
        errors.push(`\`${truncate(val, 45)}\`: ${truncate(err.message, 60)}`);
      }
    } else if (isHttpUrl(val) && isDirectAudioUrl(val)) {
      try {
        const safeUrl = await assertSafeExternalUrl(val);
        tracks.push({
          title: decodeURIComponent(new URL(safeUrl).pathname.split('/').pop() || 'Direct Stream').slice(0, 100),
          author: new URL(safeUrl).hostname,
          durationMs: 0, isLive: true, thumbnail: null, webpageUrl: safeUrl, query: safeUrl,
          streamUrl: safeUrl, streamHeaders: null, source: 'direct', requester,
          lazy: false, isDirectUrl: true, resolvedAt: Date.now(),
        });
      } catch (err) {
        errors.push(`\`${truncate(val, 45)}\`: ${truncate(err.message, 60)}`);
      }
    } else {
      // Lazy track entry — plays instantaneously in bulk without hammering yt-dlp upfront!
      tracks.push({
        title: truncate(val, 120),
        author: isHttpUrl(val) ? 'Queued Link' : 'Pending Search',
        durationMs: 0,
        isLive: false,
        thumbnail: null,
        webpageUrl: isHttpUrl(val) ? val : '',
        query: val,
        streamUrl: null,
        streamHeaders: null,
        source: val.includes('soundcloud.com') ? 'soundcloud' : 'youtube',
        requester,
        lazy: true,
        isDirectUrl: false,
        resolvedAt: 0,
      });
    }
  }
  return { tracks, errors, notes };
}

// ---------------------------------------------------------------------------
// 9. Guild Queue State, Low-Latency Pipeline & Music Panel Sync
// ---------------------------------------------------------------------------
const queues = new Map();
let activeClient = null;

function createQueue(guild, textChannel, voiceChannel) {
  const settings = getGuildSettings(guild.id);
  const player = createAudioPlayer({
    behaviors: {
      noSubscriber: NoSubscriberBehavior.Pause,
      maxMissedFrames: 15,
    },
  });

  const queue = {
    guildId: guild.id,
    guild,
    textChannelId: textChannel.id,
    voiceChannelId: voiceChannel.id,
    connection: null,
    player,
    tracks: [],
    history: [],
    recentIds: new Set(),
    current: null,
    resource: null,
    volume: 100,
    filter: 'off',
    loop: 'off',
    autoplay: false,
    stay247: Boolean(settings.stay247),
    seekOffsetMs: 0,
    streamGen: 0,
    suppressIdle: false,
    currentMode: 'Idle',
    currentBytes: 0,
    activeFfmpeg: null,
    activeYtdlp: null,
    nowPlayingMessage: null,
    emptyVcTimer: null,
    idleTimer: null,
    prefetchTimer: null,
    destroying: false,
  };

  player.on(AudioPlayerStatus.Playing, () => {
    clearTimeout(queue.idleTimer);
    queue.idleTimer = null;
    updateAllDisplays(queue, false).catch(() => {});
    clearTimeout(queue.prefetchTimer);
    queue.prefetchTimer = setTimeout(() => {
      if (activeYtdlpCount === 0) prefetchNext(queue).catch(() => {});
    }, 3500);
    queue.prefetchTimer.unref?.();
  });

  player.on(AudioPlayerStatus.Idle, () => {
    if (queue.suppressIdle || queue.destroying) return;
    handleTrackEnd(queue, false).catch((err) => {
      console.error(`[PLAYER:${queue.guildId}] Transition error:`, err.message);
    });
  });

  player.on('error', (err) => {
    console.error(`[PLAYER:${queue.guildId}] AudioPlayer error:`, err.message);
    if (!queue.suppressIdle && !queue.destroying) {
      handleTrackEnd(queue, false).catch(() => {});
    }
  });

  queues.set(guild.id, queue);
  return queue;
}

function cleanupProcesses(queue) {
  killChild(queue.activeFfmpeg);
  killChild(queue.activeYtdlp);
  queue.activeFfmpeg = null;
  queue.activeYtdlp = null;
}

function clearTimers(queue) {
  clearTimeout(queue.emptyVcTimer);
  clearTimeout(queue.idleTimer);
  clearTimeout(queue.prefetchTimer);
  queue.emptyVcTimer = null;
  queue.idleTimer = null;
  queue.prefetchTimer = null;
}

function destroyQueue(guildId, notifyText = null) {
  const queue = queues.get(guildId);
  if (!queue || queue.destroying) return;
  queue.destroying = true;
  queue.suppressIdle = true;
  queue.streamGen++;
  clearTimers(queue);
  cleanupProcesses(queue);
  disableOldController(queue).catch(() => {});
  try { queue.player.stop(true); } catch {}
  try {
    if (queue.connection && queue.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      queue.connection.destroy();
    }
  } catch {}
  queues.delete(guildId);
  syncMusicPanel(guildId, null).catch(() => {});
  if (notifyText) {
    const ch = queue.guild.channels.cache.get(queue.textChannelId);
    ch?.send({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(notifyText)] }).catch(() => {});
  }
}

async function connectToVoice(queue, voiceChannel) {
  const me = voiceChannel.guild.members.me;
  const perms = voiceChannel.permissionsFor(me);
  if (!perms?.has(PermissionFlagsBits.Connect) || !perms?.has(PermissionFlagsBits.Speak)) {
    throw new Error(`I need **Connect** and **Speak** permissions in **${voiceChannel.name}**.`);
  }
  if (queue.connection && queue.connection.state.status !== VoiceConnectionStatus.Destroyed) {
    if (queue.voiceChannelId === voiceChannel.id) {
      if (queue.connection.state.status === VoiceConnectionStatus.Ready) return queue.connection;
      await entersState(queue.connection, VoiceConnectionStatus.Ready, 15_000);
      return queue.connection;
    }
    try { queue.connection.destroy(); } catch {}
  }

  queue.voiceChannelId = voiceChannel.id;
  const conn = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: voiceChannel.guild.id,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: true,
    selfMute: false,
  });
  queue.connection = conn;
  conn.subscribe(queue.player);

  conn.on('stateChange', async (_oldState, newState) => {
    if (newState.status === VoiceConnectionStatus.Disconnected) {
      if (newState.closeCode === 4017) {
        destroyQueue(queue.guildId, 'Disconnected: Discord requires DAVE voice encryption (`@snazzah/davey`). Reinstall dependencies.');
        return;
      }
      try {
        await Promise.race([
          entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
          entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (conn.state.status !== VoiceConnectionStatus.Destroyed) destroyQueue(queue.guildId);
      }
    } else if (newState.status === VoiceConnectionStatus.Destroyed) {
      if (!queue.destroying) destroyQueue(queue.guildId);
    }
  });
  conn.on('error', (err) => console.warn(`[VOICE:${queue.guildId}]`, err.message));
  await entersState(conn, VoiceConnectionStatus.Ready, 15_000);
  if (voiceChannel.type === ChannelType.GuildStageVoice) {
    voiceChannel.guild.members.me?.voice?.setSuppressed(false).catch(() => {});
  }
  return conn;
}

function getCurrentElapsedMs(queue) {
  if (!queue.current || queue.current.isLive) return 0;
  const played = queue.resource ? queue.resource.playbackDuration : 0;
  const speed = FILTERS[queue.filter]?.speed || 1;
  const ms = queue.seekOffsetMs + played * speed;
  return queue.current.durationMs > 0 ? Math.min(ms, queue.current.durationMs) : ms;
}

function canUseOpusCopy(track, queue, seekSec, forceTranscode) {
  if (forceTranscode || !track || track.isLive || track.isDirectUrl) return false;
  if (queue.volume !== 100 || queue.filter !== 'off' || seekSec > 0) return false;
  const hasOpus = (track.acodec || '').includes('opus');
  const goodContainer = ['webm', 'ogg', 'opus'].includes(track.ext);
  return hasOpus && goodContainer && (!track.asr || track.asr === 48000) && (!track.channels || track.channels === 2);
}

async function startTrackStream(queue, track, { seekSec = 0, forcePipe = false, forceTranscode = false } = {}) {
  if (!FFMPEG_BIN) throw new Error('FFmpeg is not available on this host.');
  if (queue.destroying) return;

  const gen = ++queue.streamGen;
  queue.suppressIdle = true;
  cleanupProcesses(queue);
  queue.currentBytes = 0;

  const usePipe = forcePipe || (!track.streamUrl && !track.isDirectUrl);
  const useCopy = !usePipe && canUseOpusCopy(track, queue, seekSec, forceTranscode);
  const bitrateKbps = getEffectiveBitrateKbps(queue.guild, queue.voiceChannelId);
  const filterChain = buildFilterChain(queue.filter, queue.volume);

  const ffmpegArgs = [
    '-hide_banner', '-loglevel', 'warning', '-nostdin', '-filter_threads', '1',
    '-fflags', '+nobuffer+discardcorrupt', '-analyzeduration', '0', '-probesize', '32768',
  ];

  if (!usePipe) {
    const hdr = buildHeaderString(track.streamHeaders);
    if (hdr) ffmpegArgs.push('-headers', hdr);
    ffmpegArgs.push(
      '-protocol_whitelist', 'http,https,tcp,tls,crypto',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3',
      '-rw_timeout', '10000000'
    );
    if (seekSec > 0 && !track.isLive) ffmpegArgs.push('-ss', String(seekSec));
    ffmpegArgs.push('-i', track.streamUrl);
  } else {
    ffmpegArgs.push('-protocol_whitelist', 'pipe,http,https,tcp,tls,crypto', '-i', 'pipe:0');
    if (seekSec > 0 && !track.isLive) ffmpegArgs.push('-ss', String(seekSec));
  }

  ffmpegArgs.push('-vn', '-sn', '-dn');
  if (useCopy) {
    ffmpegArgs.push('-c:a', 'copy', '-f', 'ogg', 'pipe:1');
    queue.currentMode = 'Opus Copy';
  } else {
    if (filterChain) ffmpegArgs.push('-af', filterChain);
    ffmpegArgs.push(
      '-threads', '1', '-c:a', 'libopus', '-b:a', `${bitrateKbps}k`, '-vbr', 'on',
      '-compression_level', '2', '-application', 'audio',
      '-frame_duration', '20', '-ar', '48000', '-ac', '2', '-f', 'ogg', 'pipe:1'
    );
    queue.currentMode = `${usePipe ? 'Pipe ' : ''}Opus ${bitrateKbps}k`;
  }

  const ffmpegProc = spawn(FFMPEG_BIN, ffmpegArgs, {
    stdio: [usePipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  queue.activeFfmpeg = ffmpegProc;

  let ffmpegErrBuf = '';
  ffmpegProc.stderr.on('data', (chunk) => { ffmpegErrBuf = (ffmpegErrBuf + chunk.toString('utf8')).slice(-900); });
  ffmpegProc.stdin?.on('error', () => {});
  ffmpegProc.stdout.on('error', () => {});

  if (usePipe) {
    if (!YTDLP_BIN) throw new Error('yt-dlp is required for pipe playback.');
    const ytdlpArgs = buildBaseYtdlpArgs({ keepWarnings: false });
    ytdlpArgs.push('--no-playlist', '-f', 'bestaudio/best', '-o', '-', '--', track.webpageUrl || track.query);
    const ytdlpProc = spawn(YTDLP_BIN, ytdlpArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || CONFIG.cacheDir },
    });
    queue.activeYtdlp = ytdlpProc;
    ytdlpProc.stdout.on('error', () => {});
    ytdlpProc.stderr.on('data', (chunk) => {
      const msg = stripAnsi(chunk.toString('utf8')).trim();
      if (msg) lastYtdlpError = truncate(msg, 260);
    });
    ytdlpProc.stdout.pipe(ffmpegProc.stdin);
  }

  const meter = new Transform({
    highWaterMark: 64 * 1024,
    transform(chunk, _enc, cb) {
      if (gen === queue.streamGen) queue.currentBytes += chunk.length;
      cb(null, chunk);
    },
  });
  const buffered = new PassThrough({ highWaterMark: 64 * 1024 });
  ffmpegProc.stdout.pipe(meter).pipe(buffered);
  meter.on('error', () => {});
  buffered.on('error', () => {});

  queue.seekOffsetMs = seekSec * 1000;
  const resource = createAudioResource(buffered, { inputType: StreamType.OggOpus, inlineVolume: false });
  queue.resource = resource;
  queue.player.play(resource);
  queue.suppressIdle = false;
  queue.transitioning = false;

  ffmpegProc.on('error', (err) => {
    if (gen === queue.streamGen) console.warn(`[FFMPEG:${queue.guildId}]`, err.message);
  });

  ffmpegProc.on('close', async (code) => {
    if (gen !== queue.streamGen || queue.destroying) return;
    if (code && code !== 0 && queue.currentBytes === 0) {
      console.warn(`[FFMPEG:${queue.guildId}] 0-byte failure (${code}): ${ffmpegErrBuf.trim()}`);
      try {
        if (useCopy) return await startTrackStream(queue, track, { seekSec, forcePipe: false, forceTranscode: true });
        if (!usePipe && !track.isDirectUrl) return await startTrackStream(queue, track, { seekSec, forcePipe: true, forceTranscode: true });
        if (!track._retriedResolve && !track.isDirectUrl) {
          track._retriedResolve = true;
          track.streamUrl = null;
          await resolveTrack(track);
          return await startTrackStream(queue, track, { seekSec, forcePipe: false, forceTranscode: true });
        }
        if (CONFIG.autoScFallback && !track._scTried && !track.isDirectUrl) {
          track._scTried = true;
          const sc = await resolveOnSoundCloud(track);
          Object.assign(track, sc);
          return await startTrackStream(queue, track, { seekSec, forcePipe: false, forceTranscode: true });
        }
      } catch (retryErr) {
        console.warn(`[FFMPEG:${queue.guildId}] Fallback exhausted:`, retryErr.message);
      }
      const ch = queue.guild.channels.cache.get(queue.textChannelId);
      ch?.send({
        embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription(`⚠️ Skipped **${truncate(track.title, 70)}** — stream failed.`)],
      }).catch(() => {});
      await handleTrackEnd(queue, true);
    }
  });
}

async function playTrack(queue, track, { seekSec = 0, sendNewController = true, pushHistory = true } = {}) {
  clearTimeout(queue.idleTimer);
  queue.idleTimer = null;
  if (pushHistory && queue.current) {
    queue.history.push(queue.current);
    if (queue.history.length > 30) queue.history.shift();
  }
  queue.current = track;
  const ytId = extractYouTubeId(track.webpageUrl);
  if (ytId) {
    queue.recentIds.add(ytId);
    if (queue.recentIds.size > 60) queue.recentIds.delete(queue.recentIds.values().next().value);
  }
  await resolveTrack(track);
  const newYtId = extractYouTubeId(track.webpageUrl);
  if (newYtId) queue.recentIds.add(newYtId);
  await startTrackStream(queue, track, { seekSec });
  await updateAllDisplays(queue, sendNewController);
}

async function prefetchNext(queue) {
  if (queue.destroying || !queue.tracks.length) return;
  const next = queue.tracks[0];
  if (next.isDirectUrl || (!next.lazy && isResolvedStreamFresh(next))) return;
  try { await resolveTrack(next); } catch {}
}

async function getAutoplayCandidate(queue, lastTrack) {
  if (!lastTrack) return null;
  const ytId = extractYouTubeId(lastTrack.webpageUrl);
  try {
    if (ytId) {
      const data = await ytdlpJson(`https://www.youtube.com/watch?v=${ytId}&list=RD${ytId}`, { flatPlaylist: true, playlistEnd: 15 });
      const candidate = (data.entries || []).find((e) => {
        const id = e?.id || extractYouTubeId(e?.url || '');
        return id && id !== ytId && !queue.recentIds.has(id);
      });
      if (candidate) {
        const url = isHttpUrl(candidate.url || '') ? candidate.url : `https://www.youtube.com/watch?v=${candidate.id}`;
        return {
          title: candidate.title || 'Related Track', author: candidate.uploader || candidate.channel || 'Autoplay',
          durationMs: Math.max(0, Math.round((Number(candidate.duration) || 0) * 1000)),
          isLive: false, thumbnail: candidate.thumbnails?.[0]?.url || null, webpageUrl: url, query: url,
          streamUrl: null, streamHeaders: null, source: 'youtube',
          requester: { id: activeClient.user.id, tag: 'Autoplay' }, lazy: true, isDirectUrl: false, resolvedAt: 0,
        };
      }
    }
    const prefix = CONFIG.autoScFallback ? 'scsearch5:' : 'ytsearch5:';
    const data = await ytdlpJson(`${prefix}${lastTrack.author || ''} ${lastTrack.title}`.trim(), { flatPlaylist: true, playlistEnd: 5 });
    const pick = (data.entries || []).find((e) => {
      const id = e?.id || extractYouTubeId(e?.url || '');
      return id && !queue.recentIds.has(id);
    });
    if (!pick) return null;
    const url = isHttpUrl(pick.url || '') ? pick.url : `https://www.youtube.com/watch?v=${pick.id}`;
    return {
      title: pick.title || 'Related Track', author: pick.uploader || pick.channel || 'Autoplay',
      durationMs: Math.max(0, Math.round((Number(pick.duration) || 0) * 1000)),
      isLive: false, thumbnail: pick.thumbnails?.[0]?.url || null, webpageUrl: url, query: url,
      streamUrl: null, streamHeaders: null, source: prefix.startsWith('sc') ? 'soundcloud' : 'youtube',
      requester: { id: activeClient.user.id, tag: 'Autoplay' }, lazy: true, isDirectUrl: false, resolvedAt: 0,
    };
  } catch {
    return null;
  }
}

// Only one transition at a time: stopping the old stream fires Idle, which must
// not advance the queue again while the next song is still loading.
async function handleTrackEnd(queue, skipLoop = false) {
  if (queue.destroying || queue.transitioning) return;
  queue.transitioning = true;
  try {
    queue.suppressIdle = true;
    queue.streamGen++;
    cleanupProcesses(queue);
    queue.player.stop(true);
    await advanceQueue(queue, skipLoop);
  } finally {
    queue.transitioning = false;
    queue.suppressIdle = false;
  }
}

async function advanceQueue(queue, skipLoop) {
  const finished = queue.current;

  if (!skipLoop && queue.loop === 'track' && finished) {
    try { return await playTrack(queue, finished, { sendNewController: false, pushHistory: false }); } catch {}
  }
  if (queue.loop === 'queue' && finished) {
    queue.tracks.push({ ...finished, _retriedResolve: false, _scTried: false });
  }
  while (queue.tracks.length > 0) {
    const next = queue.tracks.shift();
    try {
      return await playTrack(queue, next, { sendNewController: true, pushHistory: true });
    } catch (err) {
      const ch = queue.guild.channels.cache.get(queue.textChannelId);
      ch?.send({
        embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription(`⚠️ Skipped **${truncate(next.title, 70)}**: \`${truncate(err.message, 160)}\``)],
      }).catch(() => {});
    }
  }
  if (queue.autoplay && finished) {
    const autoTrack = await getAutoplayCandidate(queue, finished);
    if (autoTrack) {
      try { return await playTrack(queue, autoTrack, { sendNewController: true, pushHistory: true }); } catch {}
    }
  }

  queue.current = null;
  queue.resource = null;
  queue.currentMode = 'Idle';
  await disableOldController(queue);
  await syncMusicPanel(queue.guildId, queue);

  if (!queue.stay247) {
    clearTimeout(queue.idleTimer);
    queue.idleTimer = setTimeout(() => {
      if (!queue.current && !queue.tracks.length && !queue.stay247) {
        destroyQueue(queue.guildId, '👋 Left voice channel after idle timeout. Use `/play` to resume.');
      }
    }, CONFIG.idleTimeoutMs);
    queue.idleTimer.unref?.();
  }
}

// ---------------------------------------------------------------------------
// 10. UI Embeds, Buttons, Music Panel & Interactive Help Menu
// ---------------------------------------------------------------------------
function buildControllerRows(queue) {
  const paused = queue ? queue.player.state.status === AudioPlayerStatus.Paused : false;
  const loopState = queue?.loop || 'off';
  const loopLabel = loopState === 'track' ? 'Loop: Track' : loopState === 'queue' ? 'Loop: Queue' : 'Loop: Off';
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ctrl:prev').setEmoji('⏮️').setStyle(ButtonStyle.Secondary).setDisabled(!queue?.history?.length),
    new ButtonBuilder().setCustomId('ctrl:toggle').setEmoji(paused ? '▶️' : '⏸️').setStyle(paused ? ButtonStyle.Success : ButtonStyle.Primary).setDisabled(!queue?.current),
    new ButtonBuilder().setCustomId('ctrl:skip').setEmoji('⏭️').setStyle(ButtonStyle.Secondary).setDisabled(!queue?.current),
    new ButtonBuilder().setCustomId('ctrl:stop').setEmoji('⏹️').setStyle(ButtonStyle.Danger).setDisabled(!queue),
    new ButtonBuilder().setCustomId('ctrl:loop').setLabel(loopLabel).setStyle(loopState === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(!queue)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ctrl:shuffle').setLabel('Shuffle').setEmoji('🔀').setStyle(ButtonStyle.Secondary).setDisabled((queue?.tracks?.length || 0) < 2),
    new ButtonBuilder().setCustomId('ctrl:voldown').setLabel('-10%').setEmoji('🔉').setStyle(ButtonStyle.Secondary).setDisabled(!queue?.current),
    new ButtonBuilder().setCustomId('ctrl:volup').setLabel('+10%').setEmoji('🔊').setStyle(ButtonStyle.Secondary).setDisabled(!queue?.current),
    new ButtonBuilder().setCustomId('ctrl:autoplay').setLabel(queue?.autoplay ? 'Autoplay: ON' : 'Autoplay: OFF').setStyle(queue?.autoplay ? ButtonStyle.Success : ButtonStyle.Secondary).setDisabled(!queue),
    new ButtonBuilder().setCustomId('ctrl:queue').setLabel(`Queue (${queue?.tracks?.length || 0})`).setEmoji('📜').setStyle(ButtonStyle.Secondary).setDisabled(!queue)
  );
  return [row1, row2];
}

function createNowPlayingPayload(queue) {
  const track = queue.current;
  if (!track) {
    return {
      embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription('Nothing is currently playing.')],
      components: [],
    };
  }
  const elapsed = getCurrentElapsedMs(queue);
  const bar = track.isLive ? '🔴 **LIVE STREAM**' : `${buildProgressBar(elapsed, track.durationMs)}\n\`${formatDuration(elapsed)} / ${formatDuration(track.durationMs)}\``;
  const srcColor = track.source === 'spotify' ? CONFIG.colorSpotify : CONFIG.color;
  const pausedTag = queue.player.state.status === AudioPlayerStatus.Paused ? ' (Paused)' : '';

  const embed = new EmbedBuilder()
    .setColor(srcColor)
    .setAuthor({ name: `Now Playing${pausedTag} • ${queue.currentMode} • ${track.source.toUpperCase()}` })
    .setTitle(truncate(track.title, 250))
    .setURL(isHttpUrl(track.webpageUrl) ? track.webpageUrl : null)
    .setDescription(bar)
    .addFields(
      { name: 'Artist / Channel', value: truncate(track.author, 100), inline: true },
      { name: 'Requested By', value: track.requester?.id === activeClient?.user?.id ? 'Autoplay' : `<@${track.requester.id}>`, inline: true },
      { name: 'Volume • Filter', value: `${queue.volume}% • ${FILTERS[queue.filter]?.label || 'Off'}`, inline: true }
    );
  if (track.thumbnail && isHttpUrl(track.thumbnail)) embed.setThumbnail(track.thumbnail);
  const next = queue.tracks[0];
  embed.setFooter({
    text: truncate(`${next ? `Up Next: ${next.title}` : queue.autoplay ? 'Up Next: Autoplay radio' : 'Queue empty after this track'}${queue.stay247 ? ' • 24/7' : ''}`, 200),
  });
  return { embeds: [embed], components: buildControllerRows(queue) };
}

function createMusicPanelPayload(guildId, queue) {
  const s = getGuildSettings(guildId);
  if (!queue || !queue.current) {
    const embed = new EmbedBuilder()
      .setColor(CONFIG.color)
      .setTitle('No song playing right now')
      .setDescription(`Type a **song name**, **Spotify / YouTube / Deezer / Apple Music link**, or paste **multiple songs on separate lines** right here — or use \`/play\` / \`${s.prefix}play\`.`)
      .setFooter({ text: `Prefix: ${s.prefix} • DJ Lock: ${s.djEnabled ? 'ON' : 'OFF'} • 24/7: ${s.stay247 ? 'ON' : 'OFF'}` });
    return { embeds: [embed], components: buildControllerRows(queue) };
  }
  const preview = queue.tracks.slice(0, 5).map((t, i) => `\`${i + 1}.\` ${truncate(t.title, 52)} \`${formatDuration(t.durationMs, t.isLive)}\``).join('\n');
  const embed = createNowPlayingPayload(queue).embeds[0];
  if (preview) embed.addFields({ name: `Queue (${queue.tracks.length} total)`, value: preview, inline: false });
  return { embeds: [embed], components: buildControllerRows(queue) };
}

function createQueuePayload(queue, page = 1) {
  const perPage = 10;
  const totalPages = Math.max(1, Math.ceil(queue.tracks.length / perPage));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * perPage;
  const slice = queue.tracks.slice(start, start + perPage);
  const totalMs =
    (queue.current && !queue.current.isLive ? Math.max(0, queue.current.durationMs - getCurrentElapsedMs(queue)) : 0) +
    queue.tracks.reduce((acc, t) => acc + (t.isLive ? 0 : t.durationMs || 0), 0);

  const lines = [];
  if (queue.current) {
    lines.push(`**Now Playing:** [${truncate(queue.current.title, 65)}](${isHttpUrl(queue.current.webpageUrl) ? queue.current.webpageUrl : 'https://discord.com'}) \`${formatDuration(queue.current.durationMs, queue.current.isLive)}\`\n`);
  }
  if (slice.length) {
    slice.forEach((t, i) => lines.push(`\`${start + i + 1}.\` **${truncate(t.title, 58)}** — ${truncate(t.author, 26)} \`${formatDuration(t.durationMs, t.isLive)}\``));
  } else {
    lines.push('*No upcoming tracks in queue.*');
  }

  const embed = new EmbedBuilder()
    .setColor(CONFIG.color)
    .setTitle(`Music Queue • ${queue.tracks.length} upcoming`)
    .setDescription(truncate(lines.join('\n'), 4000))
    .setFooter({ text: `Page ${safePage}/${totalPages} • Total ~${formatDuration(totalMs)} • Loop: ${queue.loop} • Autoplay: ${queue.autoplay ? 'ON' : 'OFF'}` });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`qpage:${safePage - 1}`).setLabel('Prev').setStyle(ButtonStyle.Secondary).setDisabled(safePage <= 1),
    new ButtonBuilder().setCustomId(`qpage:${safePage + 1}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(safePage >= totalPages)
  );
  return { embeds: [embed], components: totalPages > 1 ? [row] : [] };
}

function createPlaylistInfoPayload(ownerId, slug, pl, page = 1) {
  const perPage = 10;
  const totalPages = Math.max(1, Math.ceil(pl.tracks.length / perPage));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * perPage;
  const slice = pl.tracks.slice(start, start + perPage);
  const lines = slice.length
    ? slice.map((t, i) => `\`${start + i + 1}.\` **${truncate(t.title, 58)}** — ${truncate(t.author, 26)} \`${formatDuration(t.durationMs, t.isLive)}\``)
    : ['*Empty playlist. Add tracks with `/playlist add` or `/playlist savequeue`.*'];

  const embed = new EmbedBuilder()
    .setColor(CONFIG.color)
    .setTitle(`Playlist: ${pl.name} (${pl.tracks.length} tracks)`)
    .setDescription(truncate(lines.join('\n'), 4000))
    .setFooter({ text: `Page ${safePage}/${totalPages} • Use /playlist play name:${pl.name}` });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`plpage:${ownerId}:${slug}:${safePage - 1}`).setLabel('Prev').setStyle(ButtonStyle.Secondary).setDisabled(safePage <= 1),
    new ButtonBuilder().setCustomId(`plpage:${ownerId}:${slug}:${safePage + 1}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(safePage >= totalPages)
  );
  return { embeds: [embed], components: totalPages > 1 ? [row] : [] };
}

function buildHelpPayload(category, prefix) {
  const cats = {
    music: {
      title: 'Music Commands',
      desc: [
        `\`play\` (\`${prefix}p\`) — Song, URL, YouTube/SoundCloud/Spotify/Deezer/Apple playlist`,
        `\`bulkplay\` (\`${prefix}bp\`) — Paste multiple songs/links OR upload \`.txt\` / Exportify \`.csv\``,
        `\`search\` (\`${prefix}s\`) — Pick from top 10 results dropdown`,
        `\`pause\` / \`resume\` / \`stop\` / \`join\` (\`${prefix}j\`) / \`leave\` (\`${prefix}dc\`)`,
        `\`skip\` (\`${prefix}sk\`) / \`skipto\` (\`${prefix}st\`) / \`previous\` (\`${prefix}prev\`)`,
        `\`nowplaying\` (\`${prefix}np\`) / \`queue\` (\`${prefix}q\`) / \`clearqueue\` (\`${prefix}cq\`)`,
        `\`remove\` (\`${prefix}rm\`) / \`move\` (\`${prefix}mv\`) / \`shuffle\` (\`${prefix}sh\`)`,
        `\`loop\` (\`${prefix}l\`) / \`autoplay\` (\`${prefix}ap\`) / \`volume\` (\`${prefix}v\`)`,
        `\`seek\` / \`forward\` (\`${prefix}fwd\`) / \`backward\` (\`${prefix}bwd\`) / \`lyrics\` (\`${prefix}ly\`) / \`grab\``,
      ].join('\n'),
    },
    playlists: {
      title: 'Bulk & Custom Playlists (Lara Style)',
      desc: [
        `\`${prefix}pl-create <name>\` — Create a saved playlist`,
        `\`${prefix}pl-delete <name>\` — Delete a saved playlist`,
        `\`${prefix}pl-list\` — List all your saved playlists`,
        `\`${prefix}pl-info <name>\` — View songs in a saved playlist`,
        `\`${prefix}pl-add <name> <songs/urls/file>\` — Bulk add songs or playlists into a saved list`,
        `\`${prefix}pl-savequeue <name>\` — Save current queue + now playing`,
        `\`${prefix}pl-savecurrent <name>\` — Save currently playing song`,
        `\`${prefix}pl-removetrack <name> <pos>\` — Remove one song by number`,
        `\`${prefix}pl-removeduplicate <name>\` — Clean duplicate tracks`,
        `\`${prefix}pl-play <name>\` / \`${prefix}pl-playshuffle <name>\` — Load & play`,
        `\`${prefix}sp-play <url>\` / \`${prefix}sp-savequeue <name>\` — Spotify shortcuts`,
        `Slash equivalents: \`/playlist <subcommand>\`, \`/spotify <subcommand>\`, \`/bulkplay\``,
      ].join('\n'),
    },
    filters: {
      title: 'Audio Filters (16 Live DSP Presets)',
      desc: [
        'Use `/filter <preset>` or direct prefix commands:',
        Object.keys(FILTERS).map((k) => `\`${prefix}${k === 'off' ? 'clearfilter' : k}\``).join(' • '),
      ].join('\n'),
    },
    settings: {
      title: 'Settings, DJ & Music Panel',
      desc: [
        `\`/247\` (\`${prefix}24/7\`) — Toggle persistent 24/7 voice mode`,
        `\`/musicpanel setup\` (\`${prefix}musicpanel\`) — Create live controller channel`,
        `\`/setprefix <p>\` (\`${prefix}setprefix\`) — Change server prefix (Admin)`,
        `\`/dj add|remove|toggle|list\` (\`${prefix}adddj\`, \`${prefix}removedj\`, \`${prefix}toggledj\`)`,
      ].join('\n'),
    },
    info: {
      title: 'Info & Diagnostics',
      desc: [
        `\`/ping\` — WebSocket latency`,
        `\`/stats\` (\`${prefix}about\`, \`${prefix}uptime\`) — Memory, uptime, voice engine`,
        `\`/diag\` — Live \`yt-dlp\` self-test showing exact output & timing`,
        `\`/invite\` — Bot invite link`,
      ].join('\n'),
    },
  };
  const active = cats[category] || cats.music;
  const embed = new EmbedBuilder()
    .setColor(CONFIG.color)
    .setTitle(`Lara-Clone Music Bot — ${active.title}`)
    .setDescription(active.desc)
    .setFooter({ text: `Server prefix: ${prefix} • Works with / slash commands too` });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('help:music').setLabel('Music').setStyle(category === 'music' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:playlists').setLabel('Playlists').setStyle(category === 'playlists' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:filters').setLabel('Filters').setStyle(category === 'filters' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:settings').setLabel('Settings').setStyle(category === 'settings' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('help:info').setLabel('Info').setStyle(category === 'info' ? ButtonStyle.Primary : ButtonStyle.Secondary)
  );
  return { embeds: [embed], components: [row] };
}

async function disableOldController(queue) {
  const msg = queue.nowPlayingMessage;
  if (!msg) return;
  queue.nowPlayingMessage = null;
  await msg.edit({ components: [] }).catch(() => {});
}

async function syncMusicPanel(guildId, queue) {
  const s = getGuildSettings(guildId);
  if (!s.panelChannelId || !s.panelMessageId || !activeClient) return;
  const ch = activeClient.channels.cache.get(s.panelChannelId);
  if (!ch?.isTextBased?.()) return;
  const msg = await ch.messages.fetch(s.panelMessageId).catch(() => null);
  if (!msg) return;
  await msg.edit(createMusicPanelPayload(guildId, queue)).catch(() => {});
}

async function updateAllDisplays(queue, sendNew = false) {
  if (!queue) return;
  const s = getGuildSettings(queue.guildId);
  const inPanelChannel = s.panelChannelId && queue.textChannelId === s.panelChannelId;

  if (queue.current && !inPanelChannel) {
    const payload = createNowPlayingPayload(queue);
    if (sendNew) {
      await disableOldController(queue);
      const ch = queue.guild.channels.cache.get(queue.textChannelId);
      if (ch) queue.nowPlayingMessage = await ch.send(payload).catch(() => null);
    } else if (queue.nowPlayingMessage) {
      await queue.nowPlayingMessage.edit(payload).catch(() => {});
    }
  }
  await syncMusicPanel(queue.guildId, queue);
}

// ---------------------------------------------------------------------------
// 11. Permission Helpers
// ---------------------------------------------------------------------------
function hasAdmin(member) {
  return Boolean(
    member?.permissions?.has(PermissionFlagsBits.Administrator) ||
      member?.permissions?.has(PermissionFlagsBits.ManageGuild)
  );
}

function hasDj(member, guildId, queue) {
  const s = getGuildSettings(guildId);
  if (!s.djEnabled || !s.djRoles.length) return true;
  if (hasAdmin(member)) return true;
  if (member.roles?.cache?.some((r) => s.djRoles.includes(r.id))) return true;
  if (queue?.voiceChannelId) {
    const vc = member.guild.channels.cache.get(queue.voiceChannelId);
    const humans = vc?.members?.filter((m) => !m.user.bot).size || 0;
    if (humans <= 1) return true;
  }
  return false;
}

async function checkSameVoice(ctx, queue, requireDj = false) {
  const vc = ctx.voiceChannel;
  if (!vc) {
    await ctx.replyWarn('Join a voice channel first.');
    return false;
  }
  if (queue && queue.voiceChannelId && vc.id !== queue.voiceChannelId) {
    await ctx.replyWarn(`You must be in <#${queue.voiceChannelId}> to control playback.`);
    return false;
  }
  if (requireDj && !hasDj(ctx.member, ctx.guild.id, queue)) {
    await ctx.replyWarn('This command requires a **DJ role** (or being alone in VC / Server Admin).');
    return false;
  }
  return true;
}

async function applyHotSwap(queue) {
  if (!queue.current || queue.current.isLive) return false;
  const elapsedSec = Math.max(0, Math.floor(getCurrentElapsedMs(queue) / 1000));
  await resolveTrack(queue.current);
  await startTrackStream(queue, queue.current, { seekSec: elapsedSec });
  await updateAllDisplays(queue, false);
  return true;
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

// ---------------------------------------------------------------------------
// 12. Shared Command Handlers (Slash + Prefix unified!)
// ---------------------------------------------------------------------------
const searchCache = new Map();
function storeSearchEntry(key, tracks) {
  if (searchCache.size > 40) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(key, { ts: Date.now(), tracks });
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of searchCache) if (now - v.ts > 3 * 60_000) searchCache.delete(k);
  for (const [k, v] of suggestCache) if (now - v.ts > 10 * 60_000) suggestCache.delete(k);
}, 60_000).unref?.();

async function enqueueResolvedTracks(ctx, resolved, { insertNext = false, shuffleFirst = false } = {}) {
  const vc = ctx.voiceChannel;
  const existing = queues.get(ctx.guild.id);
  const queue = existing || createQueue(ctx.guild, ctx.channel, vc);
  queue.textChannelId = ctx.channel.id;

  const list = [...resolved.tracks];
  if (shuffleFirst) shuffleInPlace(list);

  const available = Math.max(0, CONFIG.maxQueueSize - queue.tracks.length);
  if (available === 0 && queue.current) {
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`Queue is full (${CONFIG.maxQueueSize} tracks).`)] });
  }
  const toAdd = list.slice(0, queue.current ? available : available + 1);
  if (!toAdd.length) {
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription('No playable tracks found.')] });
  }

  await connectToVoice(queue, vc);
  const noteText = resolved.note ? `\n*Note: ${resolved.note}*` : '';

  if (!queue.current) {
    const first = toAdd.shift();
    if (toAdd.length) queue.tracks.unshift(...toAdd);
    await playTrack(queue, first, { sendNewController: true });
    const desc = resolved.collectionName
      ? `📋 Loaded **${resolved.collectionName}** (${toAdd.length + 1} tracks). Starting **${truncate(first.title, 70)}**.${noteText}`
      : `▶️ Playing **${truncate(first.title, 70)}** \`${formatDuration(first.durationMs, first.isLive)}\`${noteText}`;
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(first.source === 'spotify' ? CONFIG.colorSpotify : CONFIG.colorSuccess).setDescription(desc)] });
  }

  if (insertNext) queue.tracks.unshift(...toAdd);
  else queue.tracks.push(...toAdd);
  await updateAllDisplays(queue, false);
  const first = toAdd[0];
  const desc = resolved.collectionName
    ? `📋 Queued **${toAdd.length}** tracks from **${resolved.collectionName}**${insertNext ? ' (up next)' : ''}.${noteText}`
    : `➕ Added **${truncate(first.title, 70)}** \`${formatDuration(first.durationMs, first.isLive)}\` at **#${insertNext ? 1 : queue.tracks.length}**.${noteText}`;
  return ctx.edit({ embeds: [new EmbedBuilder().setColor(first.source === 'spotify' ? CONFIG.colorSpotify : CONFIG.colorSuccess).setDescription(desc)] });
}

const CMD = {
  async play(ctx, { query, next = false, playlist = false }) {
    if (!ctx.voiceChannel) return ctx.replyWarn('Join a voice channel first.');
    const existing = queues.get(ctx.guild.id);
    if (existing?.current && ctx.voiceChannel.id !== existing.voiceChannelId) {
      return ctx.replyWarn(`Join <#${existing.voiceChannelId}> to queue music with me.`);
    }
    if (!query) return ctx.replyWarn('Provide a song title or link.');
    await ctx.defer();
    const resolved = await resolveInput(query, { id: ctx.user.id, tag: ctx.user.tag }, playlist);
    return enqueueResolvedTracks(ctx, resolved, { insertNext: next });
  },

  async bulkplay(ctx, { rawText = '', attachment = null, shuffle = false, next = false }) {
    if (!ctx.voiceChannel) return ctx.replyWarn('Join a voice channel first.');
    const existing = queues.get(ctx.guild.id);
    if (existing?.current && ctx.voiceChannel.id !== existing.voiceChannelId) {
      return ctx.replyWarn(`Join <#${existing.voiceChannelId}> to queue music with me.`);
    }
    let combined = String(rawText || '').trim();
    let isCsv = false;
    if (attachment) {
      await ctx.defer();
      combined = `${combined}\n${await fetchAttachmentText(attachment)}`.trim();
      isCsv = (attachment.name || '').toLowerCase().endsWith('.csv');
    }
    const items = parseBulkInputText(combined, isCsv);
    if (!items.length) {
      return ctx.replyWarn('Paste song names/URLs (separate lines, commas, or `;`) or attach a `.txt` / Exportify `.csv` file.');
    }
    await ctx.defer();
    const lastEdit = { ts: 0 };
    const { tracks, errors, notes } = await resolveBulkItems(items, { id: ctx.user.id, tag: ctx.user.tag }, async (idx, total, found) => {
      if (Date.now() - lastEdit.ts > 2000) {
        lastEdit.ts = Date.now();
        await ctx.edit({
          embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription(`⏳ Bulk loading item **${idx}/${total}** (${found} tracks queued so far)…`)],
        });
      }
    });
    if (!tracks.length) {
      return ctx.edit({
        embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription(`No tracks could be loaded.\n${errors.slice(0, 5).join('\n')}`)],
      });
    }
    const noteParts = [...notes];
    if (errors.length) noteParts.push(`${errors.length} item(s) skipped: ${errors.slice(0, 3).join(' • ')}`);
    return enqueueResolvedTracks(
      ctx,
      { collectionName: `Bulk Queue (${tracks.length} tracks)`, note: noteParts.join(' | ') || null, tracks },
      { insertNext: next, shuffleFirst: shuffle }
    );
  },

  async search(ctx, query) {
    if (!ctx.voiceChannel) return ctx.replyWarn('Join a voice channel first.');
    if (!query) return ctx.replyWarn('Provide search keywords.');
    await ctx.defer(true);
    const platform = CONFIG.defaultSearchPlatform;
    let data;
    try {
      data = await ytdlpJson(`${platform}10:${query}`, { flatPlaylist: true, playlistEnd: 10 });
    } catch (err) {
      if (CONFIG.autoScFallback && platform === 'ytsearch' && isBotOr403Error(err.message)) {
        data = await ytdlpJson(`scsearch10:${query}`, { flatPlaylist: true, playlistEnd: 10 });
      } else {
        throw err;
      }
    }
    const entries = (data.entries || []).filter(Boolean).slice(0, 10);
    if (!entries.length) return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription('No search results found.')] });

    const tracks = entries.map((e) => {
      const url = isHttpUrl(e.url || '')
        ? e.url
        : String(e.ie_key || '').toLowerCase().includes('youtube') || platform === 'ytsearch'
          ? `https://www.youtube.com/watch?v=${e.id}`
          : e.webpage_url || '';
      return {
        title: e.title || 'Untitled', author: e.uploader || e.channel || 'Unknown',
        durationMs: Math.max(0, Math.round((Number(e.duration) || 0) * 1000)),
        isLive: Boolean(e.is_live), thumbnail: e.thumbnails?.[0]?.url || null,
        webpageUrl: url, query: url || e.title || '', streamUrl: null, streamHeaders: null,
        source: url.includes('soundcloud.com') ? 'soundcloud' : 'youtube',
        requester: { id: ctx.user.id, tag: ctx.user.tag }, lazy: true, isDirectUrl: false, resolvedAt: 0,
      };
    });
    const cacheKey = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    storeSearchEntry(cacheKey, tracks);
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`searchpick:${cacheKey}`)
      .setPlaceholder('Pick a track to play or queue')
      .addOptions(tracks.map((t, i) => ({
        label: truncate(`${i + 1}. ${t.title}`, 100),
        description: truncate(`${t.author} • ${formatDuration(t.durationMs, t.isLive)}`, 100),
        value: String(i),
      })));
    return ctx.edit({
      embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription(`Search results for **${truncate(query, 80)}**:`)],
      components: [new ActionRowBuilder().addComponents(menu)],
    });
  },

  async join(ctx) {
    if (!ctx.voiceChannel) return ctx.replyWarn('Join a voice channel first.');
    const queue = queues.get(ctx.guild.id) || createQueue(ctx.guild, ctx.channel, ctx.voiceChannel);
    await connectToVoice(queue, ctx.voiceChannel);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`Connected to <#${ctx.voiceChannel.id}>.`)] });
  },

  async leave(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Not connected to a voice channel.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    destroyQueue(queue.guildId);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription('👋 Disconnected and cleared queue.')] });
  },

  async pause(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    queue.player.pause();
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription('⏸️ Paused.')] });
  },

  async resume(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    queue.player.unpause();
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription('▶️ Resumed.')] });
  },

  async skip(ctx, to = null) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    await ctx.defer();
    if (to) {
      if (to < 1 || to > queue.tracks.length) return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`Queue only has **${queue.tracks.length}** upcoming tracks.`)] });
      queue.tracks.splice(0, to - 1);
    }
    const skipped = queue.current?.title || 'track';
    await handleTrackEnd(queue, true);
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`⏭️ Skipped **${truncate(skipped, 70)}**.`)] });
  },

  async previous(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    if (!queue.history.length) return ctx.replyWarn('No previous track in history.');
    await ctx.defer();
    const prev = queue.history.pop();
    if (queue.current) queue.tracks.unshift(queue.current);
    await playTrack(queue, prev, { sendNewController: true, pushHistory: false });
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`⏮️ Replaying **${truncate(prev.title, 70)}**.`)] });
  },

  async stop(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    destroyQueue(queue.guildId);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription('⏹️ Stopped playback and cleared the queue.')] });
  },

  async nowplaying(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue?.current) return ctx.replyWarn('Nothing is currently playing.');
    return ctx.reply(createNowPlayingPayload(queue));
  },

  async queue(ctx, page = 1) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is queued right now.');
    return ctx.reply(createQueuePayload(queue, page));
  },

  async seek(ctx, rawTime) {
    const queue = queues.get(ctx.guild.id);
    if (!queue?.current || queue.current.isLive) return ctx.replyWarn('Cannot seek on a live stream or empty player.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const sec = parseTimeToSeconds(rawTime);
    if (sec === null || sec < 0) return ctx.replyWarn('Invalid time format. Try `90`, `1:30`, or `1:02:15`.');
    const maxSec = Math.floor(queue.current.durationMs / 1000);
    const target = maxSec > 0 ? Math.min(sec, Math.max(0, maxSec - 1)) : sec;
    await ctx.defer();
    await resolveTrack(queue.current);
    await startTrackStream(queue, queue.current, { seekSec: target });
    await updateAllDisplays(queue, false);
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`⏩ Seeked to **${formatDuration(target * 1000)}**.`)] });
  },

  async shiftTime(ctx, deltaSec) {
    const queue = queues.get(ctx.guild.id);
    if (!queue?.current || queue.current.isLive) return ctx.replyWarn('Cannot seek on a live stream or empty player.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const currentSec = Math.floor(getCurrentElapsedMs(queue) / 1000);
    const maxSec = Math.floor(queue.current.durationMs / 1000);
    const target = Math.max(0, maxSec > 0 ? Math.min(currentSec + deltaSec, Math.max(0, maxSec - 1)) : currentSec + deltaSec);
    await ctx.defer();
    await resolveTrack(queue.current);
    await startTrackStream(queue, queue.current, { seekSec: target });
    await updateAllDisplays(queue, false);
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`${deltaSec >= 0 ? '⏩ Forward' : '⏪ Backward'} to **${formatDuration(target * 1000)}**.`)] });
  },

  async volume(ctx, level) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const v = Number(level);
    if (!Number.isFinite(v) || v < 1 || v > 200) return ctx.replyWarn('Volume must be between `1` and `200`.');
    queue.volume = Math.round(v);
    await ctx.defer();
    if (queue.current) await applyHotSwap(queue);
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🔊 Volume set to **${queue.volume}%**.`)] });
  },

  async loop(ctx, mode = null) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const m = mode ? mode.toLowerCase() : queue.loop === 'off' ? 'track' : queue.loop === 'track' ? 'queue' : 'off';
    if (!['off', 'track', 'queue'].includes(m)) return ctx.replyWarn('Use `off`, `track`, or `queue`.');
    queue.loop = m;
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🔁 Loop mode set to **${m}**.`)] });
  },

  async shuffle(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    if (queue.tracks.length < 2) return ctx.replyWarn('Need at least 2 queued tracks to shuffle.');
    shuffleInPlace(queue.tracks);
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🔀 Shuffled **${queue.tracks.length}** tracks.`)] });
  },

  async autoplay(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    queue.autoplay = !queue.autoplay;
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`📻 Autoplay is now **${queue.autoplay ? 'ON' : 'OFF'}**.`)] });
  },

  async filter(ctx, preset) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const key = (preset === 'clearfilter' || preset === 'clear' || preset === 'reset') ? 'off' : String(preset || '').toLowerCase();
    if (!Object.hasOwn(FILTERS, key)) {
      return ctx.replyWarn(`Unknown filter. Available: ${Object.keys(FILTERS).map((k) => `\`${k}\``).join(', ')}`);
    }
    queue.filter = key;
    await ctx.defer();
    if (queue.current) await applyHotSwap(queue);
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🎛️ Audio filter set to **${FILTERS[key].label}**.`)] });
  },

  async remove(ctx, pos) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const p = Number(pos);
    if (!Number.isInteger(p) || p < 1 || p > queue.tracks.length) return ctx.replyWarn(`Position must be between 1 and ${queue.tracks.length}.`);
    const [removed] = queue.tracks.splice(p - 1, 1);
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`🗑️ Removed **${truncate(removed.title, 70)}**.`)] });
  },

  async move(ctx, from, to) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const f = Number(from);
    const t = Number(to);
    if (!Number.isInteger(f) || !Number.isInteger(t) || f < 1 || t < 1 || f > queue.tracks.length || t > queue.tracks.length) {
      return ctx.replyWarn(`Positions must be between 1 and ${queue.tracks.length}.`);
    }
    const [item] = queue.tracks.splice(f - 1, 1);
    queue.tracks.splice(t - 1, 0, item);
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`↕️ Moved **${truncate(item.title, 60)}** from **#${f}** to **#${t}**.`)] });
  },

  async clearqueue(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue) return ctx.replyWarn('Nothing is playing.');
    if (!(await checkSameVoice(ctx, queue, true))) return;
    const count = queue.tracks.length;
    queue.tracks = [];
    await updateAllDisplays(queue, false);
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`🧹 Cleared **${count}** queued tracks.`)] });
  },

  async grab(ctx) {
    const queue = queues.get(ctx.guild.id);
    if (!queue?.current) return ctx.replyWarn('Nothing is playing.');
    const t = queue.current;
    const embed = new EmbedBuilder()
      .setColor(CONFIG.color)
      .setTitle(truncate(t.title, 200))
      .setDescription(`**Artist:** ${t.author}\n**Duration:** \`${formatDuration(t.durationMs, t.isLive)}\`\n**Link:** ${isHttpUrl(t.webpageUrl) ? t.webpageUrl : 'N/A'}`);
    if (t.thumbnail && isHttpUrl(t.thumbnail)) embed.setThumbnail(t.thumbnail);
    const dmOk = await ctx.user.send({ embeds: [embed] }).then(() => true).catch(() => false);
    if (dmOk) return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription('📩 Sent current track details to your DMs.')] }, true);
    return ctx.reply({ embeds: [embed] }, true);
  },

  async lyrics(ctx, customQuery = null) {
    const queue = queues.get(ctx.guild.id);
    const searchQ = customQuery || (queue?.current ? queue.current.title : null);
    if (!searchQ) return ctx.replyWarn('Provide a song title or play something first.');
    await ctx.defer();
    const cleanedTitle = searchQ.replace(/\(.*?(official|video|audio|lyrics|hd|4k|mv).*?\)/gi, '').replace(/\[.*?(official|video|audio|lyrics|hd|4k|mv).*?\]/gi, '').trim();
    let hit = null;
    if (!customQuery && queue?.current?.author && queue.current.durationMs > 0) {
      const params = new URLSearchParams({ track_name: cleanedTitle, artist_name: queue.current.author.split(',')[0].trim(), duration: String(Math.round(queue.current.durationMs / 1000)) });
      const r = await fetch(`https://lrclib.net/api/get?${params}`, { signal: AbortSignal.timeout(7000) }).catch(() => null);
      if (r?.ok) hit = await r.json();
    }
    if (!hit) {
      const r = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(cleanedTitle)}`, { signal: AbortSignal.timeout(7000) }).catch(() => null);
      if (r?.ok) {
        const list = await r.json();
        hit = Array.isArray(list) ? list.find((x) => x.plainLyrics || x.syncedLyrics) : null;
      }
    }
    if (!hit || (!hit.plainLyrics && !hit.syncedLyrics)) {
      return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`No lyrics found for **${truncate(cleanedTitle, 80)}**.`)] });
    }
    const rawText = hit.plainLyrics || hit.syncedLyrics.replace(/^\[\d+:\d+(?:\.\d+)?\]\s*/gm, '');
    return ctx.edit({
      embeds: [new EmbedBuilder().setColor(CONFIG.color).setTitle(truncate(`${hit.artistName || ''} — ${hit.trackName || cleanedTitle}`.trim(), 250)).setDescription(truncate(rawText, 3950)).setFooter({ text: 'Powered by LRCLIB' })],
    });
  },

  // --- Custom Playlist Suite (Lara Clone) ---
  async plCreate(ctx, name) {
    const slug = slugifyName(name);
    if (!slug) return ctx.replyWarn('Give a valid playlist name (letters, numbers, spaces, hyphens).');
    const store = getUserPlaylists(ctx.user.id);
    if (Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist **${store[slug].name}** already exists.`);
    if (Object.keys(store).length >= CONFIG.maxSavedPlaylistsPerUser) return ctx.replyWarn(`Limit of ${CONFIG.maxSavedPlaylistsPerUser} saved playlists reached.`);
    store[slug] = { name: truncate(name.trim(), 40), createdAt: Date.now(), tracks: [] };
    savePlaylistsDb();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`✅ Created playlist **${store[slug].name}**.`)] });
  },

  async plDelete(ctx, name) {
    const slug = slugifyName(name);
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist \`${name}\` not found.`);
    const oldName = store[slug].name;
    delete store[slug];
    savePlaylistsDb();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`🗑️ Deleted playlist **${oldName}**.`)] });
  },

  async plList(ctx) {
    const store = getUserPlaylists(ctx.user.id);
    const entries = Object.values(store);
    if (!entries.length) return ctx.replyWarn('You have no saved playlists yet. Create one with `/playlist create` or save the queue with `/playlist savequeue`.');
    const lines = entries.map((p, i) => `\`${i + 1}.\` **${p.name}** — ${p.tracks.length} tracks`);
    return ctx.reply({
      embeds: [new EmbedBuilder().setColor(CONFIG.color).setTitle(`${ctx.user.username}'s Saved Playlists`).setDescription(lines.join('\n')).setFooter({ text: `${entries.length}/${CONFIG.maxSavedPlaylistsPerUser} slots used` })],
    });
  },

  async plInfo(ctx, name, page = 1) {
    const slug = slugifyName(name);
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist \`${name}\` not found.`);
    return ctx.reply(createPlaylistInfoPayload(ctx.user.id, slug, store[slug], page));
  },

  async plAdd(ctx, name, rawInput, attachment = null) {
    const slug = slugifyName(name);
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist \`${name}\` not found. Create it first with \`pl-create\`.`);
    let combined = String(rawInput || '').trim();
    let isCsv = false;
    if (attachment) {
      await ctx.defer();
      combined = `${combined}\n${await fetchAttachmentText(attachment)}`.trim();
      isCsv = (attachment.name || '').toLowerCase().endsWith('.csv');
    }
    const items = parseBulkInputText(combined, isCsv);
    if (!items.length) return ctx.replyWarn('Provide song names, links, playlist URLs, or attach a `.txt` / `.csv` file.');
    await ctx.defer();
    const { tracks, errors } = await resolveBulkItems(items, { id: ctx.user.id, tag: ctx.user.tag });
    const pl = store[slug];
    const room = Math.max(0, CONFIG.maxTracksPerSavedPlaylist - pl.tracks.length);
    const toSave = tracks.slice(0, room).map(serializeTrackForStorage);
    pl.tracks.push(...toSave);
    savePlaylistsDb();
    return ctx.edit({
      embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`➕ Added **${toSave.length}** track(s) to **${pl.name}** (${pl.tracks.length} total).${errors.length ? `\n⚠️ ${errors.length} item(s) skipped.` : ''}`)],
    });
  },

  async plSaveQueue(ctx, name) {
    const queue = queues.get(ctx.guild.id);
    if (!queue || (!queue.current && !queue.tracks.length)) return ctx.replyWarn('Nothing in the current queue to save.');
    const slug = slugifyName(name);
    if (!slug) return ctx.replyWarn('Provide a valid playlist name.');
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) {
      if (Object.keys(store).length >= CONFIG.maxSavedPlaylistsPerUser) return ctx.replyWarn(`Limit of ${CONFIG.maxSavedPlaylistsPerUser} playlists reached.`);
      store[slug] = { name: truncate(name.trim(), 40), createdAt: Date.now(), tracks: [] };
    }
    const all = [queue.current, ...queue.tracks].filter(Boolean);
    const pl = store[slug];
    const room = Math.max(0, CONFIG.maxTracksPerSavedPlaylist - pl.tracks.length);
    const added = all.slice(0, room).map(serializeTrackForStorage);
    pl.tracks.push(...added);
    savePlaylistsDb();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`💾 Saved **${added.length}** track(s) into **${pl.name}** (${pl.tracks.length} total).`)] });
  },

  async plSaveCurrent(ctx, name) {
    const queue = queues.get(ctx.guild.id);
    if (!queue?.current) return ctx.replyWarn('Nothing is currently playing.');
    const slug = slugifyName(name);
    if (!slug) return ctx.replyWarn('Provide a valid playlist name.');
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) {
      if (Object.keys(store).length >= CONFIG.maxSavedPlaylistsPerUser) return ctx.replyWarn(`Limit of ${CONFIG.maxSavedPlaylistsPerUser} playlists reached.`);
      store[slug] = { name: truncate(name.trim(), 40), createdAt: Date.now(), tracks: [] };
    }
    const pl = store[slug];
    if (pl.tracks.length >= CONFIG.maxTracksPerSavedPlaylist) return ctx.replyWarn('Playlist is full.');
    pl.tracks.push(serializeTrackForStorage(queue.current));
    savePlaylistsDb();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`💾 Saved **${truncate(queue.current.title, 70)}** to **${pl.name}**.`)] });
  },

  async plRemoveTrack(ctx, name, position) {
    const slug = slugifyName(name);
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist \`${name}\` not found.`);
    const pl = store[slug];
    const p = Number(position);
    if (!Number.isInteger(p) || p < 1 || p > pl.tracks.length) return ctx.replyWarn(`Position must be between 1 and ${pl.tracks.length}.`);
    const [removed] = pl.tracks.splice(p - 1, 1);
    savePlaylistsDb();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`🗑️ Removed **${truncate(removed.title, 70)}** from **${pl.name}**.`)] });
  },

  async plRemoveDuplicate(ctx, name) {
    const slug = slugifyName(name);
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist \`${name}\` not found.`);
    const pl = store[slug];
    const seen = new Set();
    const before = pl.tracks.length;
    pl.tracks = pl.tracks.filter((t) => {
      const k = (t.webpageUrl || `${t.author}-${t.title}`).toLowerCase().trim();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    savePlaylistsDb();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🧹 Removed **${before - pl.tracks.length}** duplicate(s) from **${pl.name}**.`)] });
  },

  async plPlay(ctx, name, shuffle = false) {
    if (!ctx.voiceChannel) return ctx.replyWarn('Join a voice channel first.');
    const slug = slugifyName(name);
    const store = getUserPlaylists(ctx.user.id);
    if (!Object.hasOwn(store, slug)) return ctx.replyWarn(`Playlist \`${name}\` not found.`);
    const pl = store[slug];
    if (!pl.tracks.length) return ctx.replyWarn(`Playlist **${pl.name}** is empty.`);
    await ctx.defer();
    const tracks = pl.tracks.map((t) => hydrateStoredTrack(t, { id: ctx.user.id, tag: ctx.user.tag }));
    return enqueueResolvedTracks(ctx, { collectionName: `Saved Playlist: ${pl.name}`, note: null, tracks }, { shuffleFirst: shuffle });
  },

  // --- Settings / DJ / Music Panel ---
  async toggle247(ctx) {
    const s = getGuildSettings(ctx.guild.id);
    s.stay247 = !s.stay247;
    saveGuildSettings();
    const queue = queues.get(ctx.guild.id);
    if (queue) {
      queue.stay247 = s.stay247;
      if (s.stay247) clearTimers(queue);
      await updateAllDisplays(queue, false);
    }
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🌙 24/7 mode is now **${s.stay247 ? 'ON' : 'OFF'}**.`)] });
  },

  async setPrefix(ctx, newPrefix) {
    if (!hasAdmin(ctx.member)) return ctx.replyWarn('Requires **Manage Server** or **Administrator**.');
    const clean = String(newPrefix || '').trim();
    if (!clean || clean.length > 5 || /\s/.test(clean)) return ctx.replyWarn('Prefix must be 1–5 characters with no spaces.');
    const s = getGuildSettings(ctx.guild.id);
    s.prefix = clean;
    saveGuildSettings();
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`✅ Server prefix changed to \`${clean}\`.`)] });
  },

  async djAction(ctx, action, roleId = null) {
    if (action !== 'list' && !hasAdmin(ctx.member)) return ctx.replyWarn('Requires **Manage Server** or **Administrator**.');
    const s = getGuildSettings(ctx.guild.id);
    if (action === 'add') {
      if (!roleId) return ctx.replyWarn('Mention or select a role.');
      if (!s.djRoles.includes(roleId)) s.djRoles.push(roleId);
      s.djEnabled = true;
      saveGuildSettings();
      return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🎧 Added <@&${roleId}> as a DJ role (DJ mode enabled).`)] });
    }
    if (action === 'remove') {
      s.djRoles = s.djRoles.filter((id) => id !== roleId);
      saveGuildSettings();
      return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(`Removed <@&${roleId}> from DJ roles.`)] });
    }
    if (action === 'toggle') {
      s.djEnabled = !s.djEnabled;
      saveGuildSettings();
      return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`🎧 DJ mode is now **${s.djEnabled ? 'ON' : 'OFF'}**.`)] });
    }
    return ctx.reply({
      embeds: [new EmbedBuilder().setColor(CONFIG.color).setTitle('DJ Settings').setDescription(`**Enabled:** ${s.djEnabled ? 'YES' : 'NO'}\n**Roles:** ${s.djRoles.length ? s.djRoles.map((r) => `<@&${r}>`).join(', ') : '*None configured*'}`)],
    });
  },

  async musicPanel(ctx, mode = 'setup') {
    if (!hasAdmin(ctx.member)) return ctx.replyWarn('Requires **Manage Server** or **Administrator**.');
    const s = getGuildSettings(ctx.guild.id);
    if (mode === 'disable') {
      s.panelChannelId = null;
      s.panelMessageId = null;
      saveGuildSettings();
      return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription('Music panel disabled.')] });
    }
    await ctx.defer(true);
    const panelMsg = await ctx.channel.send(createMusicPanelPayload(ctx.guild.id, queues.get(ctx.guild.id)));
    s.panelChannelId = ctx.channel.id;
    s.panelMessageId = panelMsg.id;
    saveGuildSettings();
    return ctx.edit({ embeds: [new EmbedBuilder().setColor(CONFIG.colorSuccess).setDescription(`✅ Music panel active in <#${ctx.channel.id}>. Typing songs or bulk lists here queues them automatically.`)] });
  },

  async stats(ctx) {
    const activePlayers = [...queues.values()].filter((q) => q.current).length;
    const wsPing = Math.round(activeClient.ws.ping);
    return ctx.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(CONFIG.color)
          .setTitle('Bot Performance & Engine Stats')
          .addFields(
            { name: 'Ping', value: `\`${wsPing >= 0 ? wsPing : '?'} ms\``, inline: true },
            { name: 'Last Resolve', value: `\`${lastResolveLatencyMs} ms\``, inline: true },
            { name: 'Active Players', value: `\`${activePlayers} / ${queues.size}\``, inline: true },
            { name: 'Memory', value: `\`${formatMemoryMb()}\``, inline: true },
            { name: 'Uptime', value: `\`${formatUptime(process.uptime())}\``, inline: true },
            { name: 'Node.js', value: `\`v${process.versions.node}\``, inline: true },
            { name: 'yt-dlp', value: `\`${YTDLP_BIN ? YTDLP_CAPS.version : 'MISSING'}\``, inline: true },
            { name: 'FFmpeg', value: `\`${FFMPEG_BIN ? 'Ready' : 'MISSING'}\``, inline: true },
            { name: 'SC Auto-Fallback', value: `\`${CONFIG.autoScFallback ? 'ON' : 'OFF'}\``, inline: true }
          ),
      ],
    });
  },

  async diag(ctx) {
    await ctx.defer(true);
    const t0 = Date.now();
    let ytStatus = 'Not tested';
    let scStatus = 'Not tested';
    try {
      const r = await ytdlpJson('ytsearch1:lofi', { flatPlaylist: true, timeoutMs: 25_000 });
      ytStatus = r?.entries?.[0]?.title ? `OK (${Date.now() - t0} ms)` : 'Empty result';
    } catch (e) {
      ytStatus = `FAIL: ${truncate(e.message, 150)}`;
    }
    const t1 = Date.now();
    try {
      const r = await ytdlpJson('scsearch1:lofi', { flatPlaylist: true, timeoutMs: 25_000 });
      scStatus = r?.entries?.[0]?.title ? `OK (${Date.now() - t1} ms)` : 'Empty result';
    } catch (e) {
      scStatus = `FAIL: ${truncate(e.message, 150)}`;
    }
    return ctx.edit({
      embeds: [
        new EmbedBuilder()
          .setColor(CONFIG.color)
          .setTitle('Live Host & yt-dlp Diagnostic')
          .addFields(
            { name: 'yt-dlp Binary', value: `\`${YTDLP_BIN || 'MISSING'}\` (v\`${YTDLP_CAPS.version}\`)`, inline: false },
            { name: 'Capabilities', value: `jsRuntimes=\`${YTDLP_CAPS.supportsJsRuntimes}\` • remoteComp=\`${YTDLP_CAPS.supportsRemoteComponents}\` • cookies=\`${Boolean(CONFIG.cookiesFile && fs.existsSync(CONFIG.cookiesFile))}\``, inline: false },
            { name: 'YouTube Probe', value: `\`${ytStatus}\``, inline: false },
            { name: 'SoundCloud Probe', value: `\`${scStatus}\``, inline: false },
            { name: 'Last yt-dlp Error', value: `\`${truncate(lastYtdlpError, 240)}\``, inline: false }
          ),
      ],
    });
  },

  async invite(ctx) {
    const id = activeClient.user.id;
    const url = `https://discord.com/oauth2/authorize?client_id=${id}&permissions=36703232&scope=bot%20applications.commands`;
    return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription(`[Click here to invite **${activeClient.user.username}**](${url})`)] });
  },
};

// ---------------------------------------------------------------------------
// 13. Slash Command Definitions (37 Top-Level Commands, <100 Discord Limit)
// ---------------------------------------------------------------------------
function buildCommands() {
  const filterChoices = Object.entries(FILTERS).map(([value, meta]) => ({ name: meta.label, value }));
  return [
    new SlashCommandBuilder().setName('play').setDescription('Play a song, URL, or playlist')
      .addStringOption((o) => o.setName('query').setDescription('Song name or YouTube/Spotify/Deezer/Apple/SoundCloud URL').setRequired(true).setAutocomplete(true))
      .addBooleanOption((o) => o.setName('next').setDescription('Play immediately after current track'))
      .addBooleanOption((o) => o.setName('playlist').setDescription('Load full YouTube playlist if URL has &list=')),
    new SlashCommandBuilder().setName('bulkplay').setDescription('Add multiple songs/URLs/playlists at once or upload .txt / Exportify .csv')
      .addStringOption((o) => o.setName('tracks').setDescription('Songs or links separated by commas, semicolons, or newlines'))
      .addAttachmentOption((o) => o.setName('file').setDescription('Upload a .txt list or Exportify .csv playlist export'))
      .addBooleanOption((o) => o.setName('shuffle').setDescription('Shuffle imported tracks immediately'))
      .addBooleanOption((o) => o.setName('next').setDescription('Insert right after current track')),
    new SlashCommandBuilder().setName('search').setDescription('Search and pick a track from an interactive menu')
      .addStringOption((o) => o.setName('query').setDescription('Search keywords').setRequired(true)),
    new SlashCommandBuilder().setName('pause').setDescription('Pause playback'),
    new SlashCommandBuilder().setName('resume').setDescription('Resume playback'),
    new SlashCommandBuilder().setName('skip').setDescription('Skip current song or jump ahead')
      .addIntegerOption((o) => o.setName('to').setDescription('Queue position to jump to').setMinValue(1)),
    new SlashCommandBuilder().setName('skipto').setDescription('Jump straight to a queue position')
      .addIntegerOption((o) => o.setName('position').setDescription('Queue position').setRequired(true).setMinValue(1)),
    new SlashCommandBuilder().setName('previous').setDescription('Play the previous song from history'),
    new SlashCommandBuilder().setName('stop').setDescription('Stop playback and clear the queue'),
    new SlashCommandBuilder().setName('join').setDescription('Join your voice channel'),
    new SlashCommandBuilder().setName('leave').setDescription('Disconnect from voice channel'),
    new SlashCommandBuilder().setName('nowplaying').setDescription('Show current track and controls'),
    new SlashCommandBuilder().setName('queue').setDescription('View the upcoming queue')
      .addIntegerOption((o) => o.setName('page').setDescription('Page number').setMinValue(1)),
    new SlashCommandBuilder().setName('clearqueue').setDescription('Clear upcoming tracks without stopping playback'),
    new SlashCommandBuilder().setName('remove').setDescription('Remove a track from the queue')
      .addIntegerOption((o) => o.setName('position').setDescription('Queue position').setRequired(true).setMinValue(1)),
    new SlashCommandBuilder().setName('move').setDescription('Move a track in the queue')
      .addIntegerOption((o) => o.setName('from').setDescription('Current position').setRequired(true).setMinValue(1))
      .addIntegerOption((o) => o.setName('to').setDescription('Target position').setRequired(true).setMinValue(1)),
    new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle upcoming tracks'),
    new SlashCommandBuilder().setName('loop').setDescription('Set loop mode')
      .addStringOption((o) => o.setName('mode').setDescription('Mode').setRequired(true).addChoices({ name: 'Off', value: 'off' }, { name: 'Track', value: 'track' }, { name: 'Queue', value: 'queue' })),
    new SlashCommandBuilder().setName('autoplay').setDescription('Toggle related-track autoplay'),
    new SlashCommandBuilder().setName('volume').setDescription('Set playback volume (1–200%)')
      .addIntegerOption((o) => o.setName('level').setDescription('Volume %').setRequired(true).setMinValue(1).setMaxValue(200)),
    new SlashCommandBuilder().setName('seek').setDescription('Seek to a timestamp (e.g. 90, 1:30)')
      .addStringOption((o) => o.setName('time').setDescription('Target time').setRequired(true)),
    new SlashCommandBuilder().setName('forward').setDescription('Skip forward in the current track')
      .addIntegerOption((o) => o.setName('seconds').setDescription('Seconds forward (default 15)').setMinValue(1).setMaxValue(600)),
    new SlashCommandBuilder().setName('backward').setDescription('Rewind the current track')
      .addIntegerOption((o) => o.setName('seconds').setDescription('Seconds backward (default 15)').setMinValue(1).setMaxValue(600)),
    new SlashCommandBuilder().setName('lyrics').setDescription('Fetch song lyrics via LRCLIB')
      .addStringOption((o) => o.setName('query').setDescription('Optional song title')),
    new SlashCommandBuilder().setName('grab').setDescription('Send the current song details to your DMs'),
    new SlashCommandBuilder().setName('filter').setDescription('Apply a live FFmpeg audio filter')
      .addStringOption((o) => o.setName('preset').setDescription('Filter preset').setRequired(true).addChoices(...filterChoices)),
    new SlashCommandBuilder().setName('playlist').setDescription('Manage persistent custom playlists')
      .addSubcommand((s) => s.setName('create').setDescription('Create a new playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)))
      .addSubcommand((s) => s.setName('delete').setDescription('Delete a playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)))
      .addSubcommand((s) => s.setName('list').setDescription('List your saved playlists'))
      .addSubcommand((s) => s.setName('info').setDescription('View tracks inside a playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)).addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)))
      .addSubcommand((s) => s.setName('add').setDescription('Add songs, playlists, or .txt/.csv to a saved playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)).addStringOption((o) => o.setName('tracks').setDescription('Songs/URLs separated by commas/newlines/;')).addAttachmentOption((o) => o.setName('file').setDescription('.txt or Exportify .csv')))
      .addSubcommand((s) => s.setName('savequeue').setDescription('Save the entire active queue to a playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)))
      .addSubcommand((s) => s.setName('savecurrent').setDescription('Save the currently playing track').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)))
      .addSubcommand((s) => s.setName('removetrack').setDescription('Remove a track by position').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)).addIntegerOption((o) => o.setName('position').setDescription('Track number').setRequired(true).setMinValue(1)))
      .addSubcommand((s) => s.setName('removeduplicate').setDescription('Remove duplicate songs from a playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)))
      .addSubcommand((s) => s.setName('play').setDescription('Play a saved playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true)))
      .addSubcommand((s) => s.setName('playshuffle').setDescription('Play a saved playlist shuffled').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true))),
    new SlashCommandBuilder().setName('spotify').setDescription('Spotify shortcuts')
      .addSubcommand((s) => s.setName('play').setDescription('Play a Spotify track, album, or playlist URL').addStringOption((o) => o.setName('url').setDescription('Spotify URL').setRequired(true)))
      .addSubcommand((s) => s.setName('savequeue').setDescription('Save active queue into a custom playlist').addStringOption((o) => o.setName('name').setDescription('Playlist name').setRequired(true))),
    new SlashCommandBuilder().setName('247').setDescription('Toggle persistent 24/7 mode'),
    new SlashCommandBuilder().setName('musicpanel').setDescription('Setup or disable the live music request panel')
      .addSubcommand((s) => s.setName('setup').setDescription('Create a live panel in this channel'))
      .addSubcommand((s) => s.setName('disable').setDescription('Disable the music panel')),
    new SlashCommandBuilder().setName('dj').setDescription('Manage DJ role permissions')
      .addSubcommand((s) => s.setName('add').setDescription('Add a DJ role').addRoleOption((o) => o.setName('role').setDescription('Role').setRequired(true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Remove a DJ role').addRoleOption((o) => o.setName('role').setDescription('Role').setRequired(true)))
      .addSubcommand((s) => s.setName('toggle').setDescription('Toggle DJ restriction on/off'))
      .addSubcommand((s) => s.setName('list').setDescription('List DJ settings')),
    new SlashCommandBuilder().setName('setprefix').setDescription('Change the server command prefix')
      .addStringOption((o) => o.setName('prefix').setDescription('New prefix (1–5 chars)').setRequired(true)),
    new SlashCommandBuilder().setName('help').setDescription('Interactive Musician 2.0 command guide'),
    new SlashCommandBuilder().setName('ping').setDescription('Show bot latency'),
    new SlashCommandBuilder().setName('stats').setDescription('Show bot uptime, RAM, and voice engine stats'),
    new SlashCommandBuilder().setName('diag').setDescription('Run live yt-dlp diagnostic self-test'),
    new SlashCommandBuilder().setName('invite').setDescription('Get bot invite link'),
  ].map((c) => c.toJSON());
}

// ---------------------------------------------------------------------------
// 14. Reply Adapters (Slash & Prefix)
// ---------------------------------------------------------------------------
function makeSlashCtx(interaction) {
  return {
    guild: interaction.guild,
    channel: interaction.channel,
    member: interaction.member,
    user: interaction.user,
    voiceChannel: interaction.member?.voice?.channel || null,
    async defer(ephemeral = false) {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : undefined);
      }
    },
    async reply(payload, ephemeral = false) {
      const p = ephemeral ? { ...payload, flags: MessageFlags.Ephemeral } : payload;
      if (interaction.replied || interaction.deferred) return interaction.followUp(p).catch(() => {});
      return interaction.reply(p).catch(() => {});
    },
    async edit(payload) {
      if (interaction.deferred || interaction.replied) return interaction.editReply(payload).catch(() => {});
      return interaction.reply(payload).catch(() => {});
    },
    async replyWarn(text) {
      const p = { embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(text)], flags: MessageFlags.Ephemeral };
      if (interaction.replied || interaction.deferred) return interaction.followUp(p).catch(() => {});
      return interaction.reply(p).catch(() => {});
    },
  };
}

function makeMessageCtx(message) {
  let pendingMsg = null;
  const safeSend = (payload) => message.reply(payload).catch(() => message.channel.send(payload).catch(() => null));
  return {
    guild: message.guild,
    channel: message.channel,
    member: message.member,
    user: message.author,
    voiceChannel: message.member?.voice?.channel || null,
    async defer() {
      if (!pendingMsg) {
        pendingMsg = await safeSend({ embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription('⏳ Working…')] });
      }
    },
    async reply(payload) {
      return safeSend(payload);
    },
    async edit(payload) {
      if (pendingMsg) return pendingMsg.edit(payload).catch(() => safeSend(payload));
      return safeSend(payload);
    },
    async replyWarn(text) {
      return safeSend({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(text)] });
    },
  };
}

// ---------------------------------------------------------------------------
// 15. Prefix Command Dispatcher (Full Lara Alias Parity)
// ---------------------------------------------------------------------------
async function dispatchPrefixCommand(message, cmdName, argStr) {
  const ctx = makeMessageCtx(message);
  const args = argStr ? argStr.split(/\s+/).filter(Boolean) : [];
  const att = message.attachments.first() || null;

  switch (cmdName) {
    case 'play': case 'p':
      return CMD.play(ctx, { query: argStr });
    case 'bulkplay': case 'bp': case 'bulk':
      return CMD.bulkplay(ctx, { rawText: argStr, attachment: att });
    case 'search': case 's':
      return CMD.search(ctx, argStr);
    case 'pause': return CMD.pause(ctx);
    case 'resume': return CMD.resume(ctx);
    case 'skip': case 'sk': return CMD.skip(ctx, args[0] ? Number(args[0]) : null);
    case 'skipto': case 'st': return CMD.skip(ctx, Number(args[0]));
    case 'previous': case 'prev': return CMD.previous(ctx);
    case 'stop': return CMD.stop(ctx);
    case 'join': case 'j': return CMD.join(ctx);
    case 'leave': case 'dc': return CMD.leave(ctx);
    case 'nowplaying': case 'np': return CMD.nowplaying(ctx);
    case 'queue': case 'q': return CMD.queue(ctx, Number(args[0]) || 1);
    case 'clearqueue': case 'cq': return CMD.clearqueue(ctx);
    case 'remove': case 'rm': return CMD.remove(ctx, args[0]);
    case 'move': case 'mv': return CMD.move(ctx, args[0], args[1]);
    case 'shuffle': case 'sh': return CMD.shuffle(ctx);
    case 'loop': case 'l': return CMD.loop(ctx, args[0] || null);
    case 'autoplay': case 'ap': return CMD.autoplay(ctx);
    case 'volume': case 'v': return CMD.volume(ctx, args[0]);
    case 'seek': return CMD.seek(ctx, args[0]);
    case 'forward': case 'fwd': return CMD.shiftTime(ctx, Number(args[0]) || 15);
    case 'backward': case 'bwd': return CMD.shiftTime(ctx, -(Number(args[0]) || 15));
    case 'lyrics': case 'ly': return CMD.lyrics(ctx, argStr || null);
    case 'grab': return CMD.grab(ctx);
    case 'filter': return CMD.filter(ctx, args[0] || 'off');
    case 'clearfilter': case 'resetfilter': return CMD.filter(ctx, 'off');
    case 'pl-create': return CMD.plCreate(ctx, argStr);
    case 'pl-delete': return CMD.plDelete(ctx, argStr);
    case 'pl-list': return CMD.plList(ctx);
    case 'pl-info': return CMD.plInfo(ctx, args.join(' '), 1);
    case 'pl-add': {
      const name = args.shift();
      return CMD.plAdd(ctx, name, args.join(' '), att);
    }
    case 'pl-savequeue': case 'sp-savequeue': return CMD.plSaveQueue(ctx, argStr);
    case 'pl-savecurrent': return CMD.plSaveCurrent(ctx, argStr);
    case 'pl-removetrack': return CMD.plRemoveTrack(ctx, args.slice(0, -1).join(' '), args[args.length - 1]);
    case 'pl-removeduplicate': return CMD.plRemoveDuplicate(ctx, argStr);
    case 'pl-play': return CMD.plPlay(ctx, argStr, false);
    case 'pl-playshuffle': return CMD.plPlay(ctx, argStr, true);
    case 'sp-play': case 'spotify': return CMD.play(ctx, { query: argStr });
    case '247': case '24/7': return CMD.toggle247(ctx);
    case 'setprefix': return CMD.setPrefix(ctx, args[0]);
    case 'musicpanel': return CMD.musicPanel(ctx, args[0] === 'disable' ? 'disable' : 'setup');
    case 'adddj': return CMD.djAction(ctx, 'add', message.mentions.roles.first()?.id || args[0]?.replace(/\D/g, ''));
    case 'removedj': return CMD.djAction(ctx, 'remove', message.mentions.roles.first()?.id || args[0]?.replace(/\D/g, ''));
    case 'toggledj': return CMD.djAction(ctx, 'toggle');
    case 'help': return ctx.reply(buildHelpPayload('music', getGuildSettings(ctx.guild.id).prefix));
    case 'ping': return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription(`🏓 Pong! \`${Math.round(activeClient.ws.ping)} ms\``)] });
    case 'stats': case 'about': case 'uptime': return CMD.stats(ctx);
    case 'diag': return CMD.diag(ctx);
    case 'invite': return CMD.invite(ctx);
    default:
      if (Object.hasOwn(FILTERS, cmdName)) return CMD.filter(ctx, cmdName);
      return null;
  }
}

// ---------------------------------------------------------------------------
// 16. Client Bootstrapping (Auto-Fallback if MessageContent Intent Is Disabled)
// ---------------------------------------------------------------------------
async function registerSlashCommands(client) {
  if (!CONFIG.registerCommands) return;
  const rest = new REST({ version: '10' }).setToken(CONFIG.token);
  const body = buildCommands();
  if (CONFIG.guildId) {
    await rest.put(Routes.applicationGuildCommands(client.user.id, CONFIG.guildId), { body });
    console.log(`[CMD] Registered ${body.length} slash commands instantly to guild ${CONFIG.guildId}.`);
  } else {
    await rest.put(Routes.applicationCommands(client.user.id), { body });
    console.log(`[CMD] Registered ${body.length} global slash commands.`);
  }
}

function attachClientEvents(client, hasMessageContent) {
  client.once(Events.ClientReady, async (c) => {
    console.log('====================================================');
    console.log(`Logged in as ${c.user.tag} | Servers: ${c.guilds.cache.size}`);
    console.log(`Node: ${process.versions.node} | Memory: ${formatMemoryMb()}`);
    console.log(`FFmpeg: ${FFMPEG_BIN || 'MISSING'}`);
    console.log(`yt-dlp: ${YTDLP_BIN || 'MISSING'} (v${YTDLP_CAPS.version}, js=${YTDLP_CAPS.supportsJsRuntimes}, ejs=${YTDLP_CAPS.supportsRemoteComponents})`);
    console.log(`Prefix commands: ${hasMessageContent ? 'ENABLED' : 'SLASH + @MENTION ONLY (enable Message Content Intent for -prefix)'}`);
    console.log(`SoundCloud Auto-Fallback: ${CONFIG.autoScFallback ? 'ON' : 'OFF'} | Timeout: ${CONFIG.ytdlpTimeoutMs / 1000}s`);
    console.log('--- Voice Dependency Summary ---');
    console.log(generateDependencyReport());
    console.log('====================================================');
    if (!YTDLP_BIN) {
      const asset = process.platform === 'win32' ? 'yt-dlp.exe' : isMuslLinux() ? 'yt-dlp_musllinux' : process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
      console.warn(`[WARN] Download yt-dlp next to index.js:\n  curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset} -o ./${asset} && chmod +x ./${asset}`);
    }
    c.user.setActivity(`/play • ${CONFIG.defaultPrefix}help`, { type: ActivityType.Listening });
    try { await registerSlashCommands(c); } catch (err) { console.error('[CMD] Registration error:', err.message); }
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    const guildId = newState.guild.id;
    const queue = queues.get(guildId);
    if (!queue) return;
    if (newState.id === client.user.id) {
      if (!newState.channelId) return destroyQueue(guildId);
      if (oldState.channelId !== newState.channelId) {
        queue.voiceChannelId = newState.channelId;
        if (newState.channel?.type === ChannelType.GuildStageVoice) newState.guild.members.me?.voice?.setSuppressed(false).catch(() => {});
      }
    }
    const vc = newState.guild.channels.cache.get(queue.voiceChannelId);
    if (!vc || queue.stay247) return;
    const humans = vc.members.filter((m) => !m.user.bot).size;
    if (humans === 0) {
      if (!queue.emptyVcTimer) {
        queue.emptyVcTimer = setTimeout(() => {
          if (!queue.stay247) destroyQueue(guildId, '👋 Everyone left — disconnecting.');
        }, CONFIG.emptyVcTimeoutMs);
        queue.emptyVcTimer.unref?.();
      }
    } else if (queue.emptyVcTimer) {
      clearTimeout(queue.emptyVcTimer);
      queue.emptyVcTimer = null;
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      if (message.author.bot || !message.guild) return;
      const s = getGuildSettings(message.guild.id);
      const raw = (message.content || '').trim();
      const mentionPrefix = new RegExp(`^<@!?${client.user.id}>\\s*`);

      // Music panel auto-queue channel
      if (s.panelChannelId && message.channel.id === s.panelChannelId && (raw || message.attachments.size)) {
        if (!raw.startsWith(s.prefix) && !mentionPrefix.test(raw)) {
          message.delete().catch(() => {});
          const ctx = makeMessageCtx(message);
          ctx.reply = (p) => message.channel.send(p).then((m) => setTimeout(() => m.delete().catch(() => {}), 8000));
          ctx.replyWarn = (t) => message.channel.send({ embeds: [new EmbedBuilder().setColor(CONFIG.colorWarn).setDescription(t)] }).then((m) => setTimeout(() => m.delete().catch(() => {}), 8000));
          const att = message.attachments.first() || null;
          if (att || raw.includes('\n') || raw.includes(';')) return CMD.bulkplay(ctx, { rawText: raw, attachment: att });
          return CMD.play(ctx, { query: raw });
        }
      }

      let body = null;
      if (mentionPrefix.test(raw)) {
        body = raw.replace(mentionPrefix, '').trim();
        if (!body) {
          return message.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription(`My prefix here is \`${s.prefix}\` — use \`${s.prefix}help\` or \`/help\`.`)] }).catch(() => {});
        }
      } else if (raw.startsWith(s.prefix)) {
        body = raw.slice(s.prefix.length).trim();
      } else {
        return;
      }

      const firstBreak = body.search(/[\s\n]/);
      const cmdName = (firstBreak === -1 ? body : body.slice(0, firstBreak)).toLowerCase();
      const argStr = firstBreak === -1 ? '' : body.slice(firstBreak).trim();
      await dispatchPrefixCommand(message, cmdName, argStr);
    } catch (err) {
      console.error('[PREFIX ERROR]', err);
      message.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription(`❌ ${truncate(err.message, 250)}`)] }).catch(() => {});
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        if (interaction.commandName !== 'play') return;
        const focused = interaction.options.getFocused();
        if (!focused || focused.length < 2) return interaction.respond([]).catch(() => {});
        const suggestions = await fetchAutocompleteSuggestions(focused);
        return interaction.respond(suggestions.slice(0, 25).map((s) => ({ name: truncate(s, 100), value: truncate(s, 100) }))).catch(() => {});
      }

      if (interaction.isButton()) {
        const id = interaction.customId;
        if (id.startsWith('help:')) {
          const prefix = getGuildSettings(interaction.guildId).prefix;
          return interaction.update(buildHelpPayload(id.slice(5), prefix)).catch(() => {});
        }
        if (id.startsWith('qpage:')) {
          const queue = queues.get(interaction.guildId);
          if (!queue) return interaction.reply({ content: 'No active queue.', flags: MessageFlags.Ephemeral }).catch(() => {});
          return interaction.update(createQueuePayload(queue, Number(id.split(':')[1]) || 1)).catch(() => {});
        }
        if (id.startsWith('plpage:')) {
          const [, ownerId, slug, pg] = id.split(':');
          const pl = getUserPlaylists(ownerId)?.[slug];
          if (!pl) return interaction.reply({ content: 'Playlist no longer exists.', flags: MessageFlags.Ephemeral }).catch(() => {});
          return interaction.update(createPlaylistInfoPayload(ownerId, slug, pl, Number(pg) || 1)).catch(() => {});
        }
        if (!id.startsWith('ctrl:')) return;
        const queue = queues.get(interaction.guildId);
        if (!queue) return interaction.reply({ content: 'Nothing active right now.', flags: MessageFlags.Ephemeral }).catch(() => {});
        const ctx = makeSlashCtx(interaction);
        const action = id.slice(5);
        if (action === 'queue') return interaction.reply({ ...createQueuePayload(queue, 1), flags: MessageFlags.Ephemeral }).catch(() => {});
        if (!(await checkSameVoice(ctx, queue, action !== 'toggle' && action !== 'autoplay' ? true : false))) return;

        if (action === 'toggle') {
          if (queue.player.state.status === AudioPlayerStatus.Paused) queue.player.unpause();
          else queue.player.pause();
          return interaction.update(createNowPlayingPayload(queue)).catch(() => {});
        }
        if (action === 'skip') { await interaction.deferUpdate().catch(() => {}); return handleTrackEnd(queue, true); }
        if (action === 'prev') {
          if (!queue.history.length) return interaction.reply({ content: 'No previous track.', flags: MessageFlags.Ephemeral }).catch(() => {});
          await interaction.deferUpdate().catch(() => {});
          const prev = queue.history.pop();
          if (queue.current) queue.tracks.unshift(queue.current);
          return playTrack(queue, prev, { sendNewController: true, pushHistory: false });
        }
        if (action === 'stop') {
          await interaction.update({ components: [] }).catch(() => {});
          return destroyQueue(queue.guildId, `⏹️ Playback stopped by <@${interaction.user.id}>.`);
        }
        if (action === 'loop') {
          queue.loop = queue.loop === 'off' ? 'track' : queue.loop === 'track' ? 'queue' : 'off';
          return interaction.update(createNowPlayingPayload(queue)).catch(() => {});
        }
        if (action === 'shuffle') {
          shuffleInPlace(queue.tracks);
          return interaction.update(createNowPlayingPayload(queue)).catch(() => {});
        }
        if (action === 'autoplay') {
          queue.autoplay = !queue.autoplay;
          return interaction.update(createNowPlayingPayload(queue)).catch(() => {});
        }
        if (action === 'voldown' || action === 'volup') {
          queue.volume = Math.max(10, Math.min(200, queue.volume + (action === 'volup' ? 10 : -10)));
          await interaction.deferUpdate().catch(() => {});
          return applyHotSwap(queue);
        }
        return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId.startsWith('searchpick:')) {
        const key = interaction.customId.slice('searchpick:'.length);
        const entry = searchCache.get(key);
        if (!entry) return interaction.reply({ content: 'Search menu expired.', flags: MessageFlags.Ephemeral }).catch(() => {});
        const picked = entry.tracks[Number(interaction.values[0])];
        if (!picked) return;
        const vc = interaction.member?.voice?.channel;
        if (!vc) return interaction.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral }).catch(() => {});
        await interaction.deferUpdate();
        searchCache.delete(key);
        picked.requester = { id: interaction.user.id, tag: interaction.user.tag };
        const ctx = makeSlashCtx(interaction);
        return enqueueResolvedTracks(ctx, { collectionName: null, note: null, tracks: [picked] });
      }

      if (!interaction.isChatInputCommand()) return;
      if (!interaction.guild) return interaction.reply({ content: 'Use music commands inside a server.', flags: MessageFlags.Ephemeral }).catch(() => {});

      const ctx = makeSlashCtx(interaction);
      const name = interaction.commandName;

      if (name === 'play') return CMD.play(ctx, { query: interaction.options.getString('query', true), next: interaction.options.getBoolean('next') || false, playlist: interaction.options.getBoolean('playlist') || false });
      if (name === 'bulkplay') return CMD.bulkplay(ctx, { rawText: interaction.options.getString('tracks') || '', attachment: interaction.options.getAttachment('file'), shuffle: interaction.options.getBoolean('shuffle') || false, next: interaction.options.getBoolean('next') || false });
      if (name === 'search') return CMD.search(ctx, interaction.options.getString('query', true));
      if (name === 'pause') return CMD.pause(ctx);
      if (name === 'resume') return CMD.resume(ctx);
      if (name === 'skip') return CMD.skip(ctx, interaction.options.getInteger('to'));
      if (name === 'skipto') return CMD.skip(ctx, interaction.options.getInteger('position', true));
      if (name === 'previous') return CMD.previous(ctx);
      if (name === 'stop') return CMD.stop(ctx);
      if (name === 'join') return CMD.join(ctx);
      if (name === 'leave') return CMD.leave(ctx);
      if (name === 'nowplaying') return CMD.nowplaying(ctx);
      if (name === 'queue') return CMD.queue(ctx, interaction.options.getInteger('page') || 1);
      if (name === 'clearqueue') return CMD.clearqueue(ctx);
      if (name === 'remove') return CMD.remove(ctx, interaction.options.getInteger('position', true));
      if (name === 'move') return CMD.move(ctx, interaction.options.getInteger('from', true), interaction.options.getInteger('to', true));
      if (name === 'shuffle') return CMD.shuffle(ctx);
      if (name === 'loop') return CMD.loop(ctx, interaction.options.getString('mode', true));
      if (name === 'autoplay') return CMD.autoplay(ctx);
      if (name === 'volume') return CMD.volume(ctx, interaction.options.getInteger('level', true));
      if (name === 'seek') return CMD.seek(ctx, interaction.options.getString('time', true));
      if (name === 'forward') return CMD.shiftTime(ctx, interaction.options.getInteger('seconds') || 15);
      if (name === 'backward') return CMD.shiftTime(ctx, -(interaction.options.getInteger('seconds') || 15));
      if (name === 'lyrics') return CMD.lyrics(ctx, interaction.options.getString('query'));
      if (name === 'grab') return CMD.grab(ctx);
      if (name === 'filter') return CMD.filter(ctx, interaction.options.getString('preset', true));
      if (name === '247') return CMD.toggle247(ctx);
      if (name === 'setprefix') return CMD.setPrefix(ctx, interaction.options.getString('prefix', true));
      if (name === 'help') return ctx.reply(buildHelpPayload('music', getGuildSettings(ctx.guild.id).prefix));
      if (name === 'ping') return ctx.reply({ embeds: [new EmbedBuilder().setColor(CONFIG.color).setDescription(`🏓 Pong! \`${Math.round(client.ws.ping)} ms\``)] });
      if (name === 'stats') return CMD.stats(ctx);
      if (name === 'diag') return CMD.diag(ctx);
      if (name === 'invite') return CMD.invite(ctx);
      if (name === 'musicpanel') return CMD.musicPanel(ctx, interaction.options.getSubcommand());
      if (name === 'dj') return CMD.djAction(ctx, interaction.options.getSubcommand(), interaction.options.getRole('role')?.id);
      if (name === 'spotify') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'play') return CMD.play(ctx, { query: interaction.options.getString('url', true) });
        return CMD.plSaveQueue(ctx, interaction.options.getString('name', true));
      }
      if (name === 'playlist') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'create') return CMD.plCreate(ctx, interaction.options.getString('name', true));
        if (sub === 'delete') return CMD.plDelete(ctx, interaction.options.getString('name', true));
        if (sub === 'list') return CMD.plList(ctx);
        if (sub === 'info') return CMD.plInfo(ctx, interaction.options.getString('name', true), interaction.options.getInteger('page') || 1);
        if (sub === 'add') return CMD.plAdd(ctx, interaction.options.getString('name', true), interaction.options.getString('tracks') || '', interaction.options.getAttachment('file'));
        if (sub === 'savequeue') return CMD.plSaveQueue(ctx, interaction.options.getString('name', true));
        if (sub === 'savecurrent') return CMD.plSaveCurrent(ctx, interaction.options.getString('name', true));
        if (sub === 'removetrack') return CMD.plRemoveTrack(ctx, interaction.options.getString('name', true), interaction.options.getInteger('position', true));
        if (sub === 'removeduplicate') return CMD.plRemoveDuplicate(ctx, interaction.options.getString('name', true));
        if (sub === 'play') return CMD.plPlay(ctx, interaction.options.getString('name', true), false);
        if (sub === 'playshuffle') return CMD.plPlay(ctx, interaction.options.getString('name', true), true);
      }
    } catch (err) {
      console.error('[INTERACTION ERROR]', err);
      const errMsg = { embeds: [new EmbedBuilder().setColor(CONFIG.colorError).setDescription(`❌ ${truncate(err.message || 'Unexpected error.', 260)}`)], flags: MessageFlags.Ephemeral };
      if (interaction.replied || interaction.deferred) await interaction.editReply({ embeds: errMsg.embeds }).catch(() => interaction.followUp(errMsg).catch(() => {}));
      else await interaction.reply(errMsg).catch(() => {});
    }
  });
}

async function startBot(withMessageContent) {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];
  if (withMessageContent) intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);

  const client = new Client({
    intents,
    makeCache: Options.cacheWithLimits({
      MessageManager: 5, PresenceManager: 0, ReactionManager: 0,
      GuildEmojiManager: 0, GuildStickerManager: 0, GuildInviteManager: 0,
      AutoModerationRuleManager: 0, ThreadManager: 0, StageInstanceManager: 0,
    }),
  });
  activeClient = client;
  attachClientEvents(client, withMessageContent);
  try {
    await client.login(CONFIG.token);
  } catch (err) {
    if (withMessageContent && /disallowed intent/i.test(String(err.message || ''))) {
      console.warn('[WARN] Message Content Intent is NOT enabled in Discord Developer Portal! Retrying without it (slash + @mention commands still work).');
      client.destroy();
      return startBot(false);
    }
    throw err;
  }
}

function shutdown(signal) {
  console.log(`[SHUTDOWN] Received ${signal}. Cleaning up...`);
  for (const gid of [...queues.keys()]) destroyQueue(gid);
  activeClient?.destroy();
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => console.error('[UNHANDLED REJECTION]', err));
process.on('uncaughtException', (err) => console.error('[UNCAUGHT EXCEPTION]', err));

startBot(CONFIG.enablePrefixCommands).catch((err) => {
  console.error('[FATAL] Discord login failed:', err.message);
  process.exit(1);
});