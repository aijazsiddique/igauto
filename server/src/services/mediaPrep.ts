/**
 * Getting media ready for Instagram: turning share links (Google Drive, Dropbox) into the file itself,
 * downloading safely, checking the file with ffprobe and fixing what can be fixed with ffmpeg
 * (MOV -> MP4, moov atom at the front, H.264/AAC when the codecs are wrong, PNG/WebP -> JPEG).
 */
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { HttpError } from '../util/errors.js';
import { assertPublicUrl } from '../util/net.js';

export const MB = 1024 * 1024;

// ---------------------------------------------------------------- file type sniffing

/** Detect the real type from the first bytes. Returns a mime type, 'text/html' for web pages, or null. */
export function sniffMime(head: Buffer): string | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head.length >= 6 && /^GIF8[79]a/.test(head.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (head.length >= 5 && head.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (head.length >= 12) {
    const box = head.subarray(4, 8).toString('latin1');
    if (box === 'ftyp') {
      const brand = head.subarray(8, 12).toString('latin1');
      if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif)$/.test(brand)) return brand === 'avif' ? 'image/avif' : 'image/heic';
      if (brand === 'qt  ') return 'video/quicktime';
      if (/^M4A /.test(brand)) return 'audio/mp4';
      return 'video/mp4';
    }
    if (['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(box)) return 'video/quicktime';
  }
  if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === '\x1aE\xdf\xa3') return 'video/webm';
  if (head.length >= 3 && (head.subarray(0, 3).toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0))) return 'audio/mpeg';
  const text = head.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (text.startsWith('<!doctype html') || text.startsWith('<html') || text.startsWith('<head') || (text.startsWith('<') && text.includes('<html'))) return 'text/html';
  return null;
}

// ---------------------------------------------------------------- share links

export interface ResolvedLink {
  kind: 'gdrive' | 'dropbox' | 'direct';
  url: string;
  driveId?: string;
}

const DRIVE_ID = /^[A-Za-z0-9_-]{10,}$/;

/** Google Drive file id from any of its share link shapes, or null when the URL isn't a Drive file link. */
export function googleDriveFileId(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com'].includes(host)) return null;
  const m = u.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)/);
  if (m && DRIVE_ID.test(m[1]!)) return m[1]!;
  const id = u.searchParams.get('id');
  if (id && DRIVE_ID.test(id) && /^\/(open|uc|download|u\/\d+\/uc|thumbnail)?\/?$/.test(u.pathname)) return id;
  return null;
}

export function isGoogleDriveUrl(raw: string) {
  try {
    return /(^|\.)(drive|docs|drive\.usercontent)\.google\.com$/i.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

export function isDropboxUrl(raw: string) {
  try {
    return /(^|\.)dropbox(usercontent)?\.com$/i.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/** True for share links igauto should download and host itself (Instagram can't fetch these directly). */
export function needsImport(raw: string) {
  return isGoogleDriveUrl(raw) || isDropboxUrl(raw);
}

export function resolveShareLink(raw: string): ResolvedLink {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, 'Invalid URL');
  }
  if (isGoogleDriveUrl(raw)) {
    if (/\/drive\/(u\/\d+\/)?folders\//.test(u.pathname) || u.pathname.startsWith('/embeddedfolderview')) {
      throw new HttpError(400, 'This is a Google Drive folder link. Share the link of the file itself (right-click the file > Share > Copy link).');
    }
    if (/^\/(document|spreadsheets|presentation|forms)\//.test(u.pathname)) {
      throw new HttpError(400, 'This is a Google Docs/Sheets/Slides link, not a photo or video file.');
    }
    const id = googleDriveFileId(raw);
    if (!id) throw new HttpError(400, 'Could not find the file id in this Google Drive link. Use the "Copy link" link of the file (https://drive.google.com/file/d/…/view).');
    return { kind: 'gdrive', driveId: id, url: `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t` };
  }
  if (isDropboxUrl(raw)) {
    if (u.hostname.toLowerCase().endsWith('dropbox.com') && !u.hostname.toLowerCase().includes('usercontent')) {
      u.searchParams.delete('raw');
      u.searchParams.set('dl', '1');
    }
    return { kind: 'dropbox', url: u.toString() };
  }
  return { kind: 'direct', url: u.toString() };
}

const NOT_PUBLIC_DRIVE =
  'Google Drive did not give the file: it is not shared publicly. In Google Drive open Share > General access > "Anyone with the link" (Viewer), then try again.';

/** Google's "can't scan this file for viruses" page has a form that leads to the real download. */
export function driveConfirmUrl(html: string): string | null {
  const form = html.match(/<form[^>]+id="download-form"[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  let action: URL;
  try {
    action = new URL(form[1]!.replace(/&amp;/g, '&'), 'https://drive.usercontent.google.com');
  } catch {
    return null;
  }
  if (!/(^|\.)google\.com$/i.test(action.hostname)) return null;
  for (const m of form[2]!.matchAll(/<input[^>]+type="hidden"[^>]*>/gi)) {
    const name = m[0].match(/name="([^"]+)"/)?.[1];
    const value = m[0].match(/value="([^"]*)"/)?.[1];
    if (name) action.searchParams.set(name, (value ?? '').replace(/&amp;/g, '&'));
  }
  return action.toString();
}

// ---------------------------------------------------------------- download

export interface DownloadResult {
  bytes: number;
  mime: string | null; // sniffed
  headerMime: string | null;
  filename: string | null;
  finalUrl: string;
}

function filenameFromHeaders(cd: string | null, url: string): string | null {
  if (cd) {
    const star = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
    if (star) {
      try {
        return decodeURIComponent(star[1]!.trim().replace(/^"|"$/g, ''));
      } catch {}
    }
    const plain = cd.match(/filename\s*=\s*"?([^";]+)"?/);
    if (plain) return plain[1]!.trim();
  }
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    if (/\.[a-z0-9]{2,5}$/i.test(last)) return last;
  } catch {}
  return null;
}

async function safeFetch(url: string, signal: AbortSignal): Promise<{ res: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop < 8; hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, { redirect: 'manual', signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; igauto media import)', accept: '*/*' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = new URL(res.headers.get('location')!, current).toString();
      await res.body?.cancel().catch(() => {});
      if (/accounts\.google\.com|ServiceLogin/i.test(next)) throw new HttpError(403, NOT_PUBLIC_DRIVE);
      current = next;
      continue;
    }
    return { res, finalUrl: current };
  }
  throw new HttpError(400, 'Too many redirects');
}

/**
 * Download a link (Google Drive, Dropbox or any public URL) to `dest`, up to `maxBytes`.
 * Throws an HttpError with a clear message when the link gives a web page or sign-in instead of the file.
 */
export async function downloadToFile(rawUrl: string, dest: string, maxBytes: number, timeoutMs = 15 * 60_000): Promise<DownloadResult> {
  const link = resolveShareLink(rawUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let target = link.url;
    for (let attempt = 0; attempt < 2; attempt++) {
      let fetched: { res: Response; finalUrl: string };
      try {
        fetched = await safeFetch(target, ctrl.signal);
      } catch (err: any) {
        if (err instanceof HttpError) throw err;
        if (ctrl.signal.aborted) throw new HttpError(504, 'The download took too long');
        throw new HttpError(502, `Could not download the link: ${err?.cause?.code ?? err?.message ?? err}`);
      }
      const { res, finalUrl } = fetched;
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (link.kind === 'gdrive' && [401, 403, 404].includes(res.status)) throw new HttpError(403, `${NOT_PUBLIC_DRIVE} (Google answered ${res.status})`);
        if (link.kind === 'gdrive' && res.status === 429) throw new HttpError(429, 'Google Drive says this file was downloaded too many times today (download quota). Try again later, or upload the file directly.');
        throw new HttpError(502, `The link answered HTTP ${res.status}${res.status === 403 || res.status === 401 ? ' (not public?)' : ''}`);
      }
      const len = Number(res.headers.get('content-length') ?? 0);
      if (len > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new HttpError(413, `The file is ${(len / MB).toFixed(0)} MB; the limit is ${(maxBytes / MB).toFixed(0)} MB`);
      }
      const headerMime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() || null;
      const filename = filenameFromHeaders(res.headers.get('content-disposition'), finalUrl);
      // Stream to disk with a byte limit
      let bytes = 0;
      const head: Buffer[] = [];
      let headLen = 0;
      const out = createWriteStream(dest);
      try {
        if (!res.body) throw new HttpError(502, 'Empty response');
        for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw new HttpError(413, `The file is larger than the ${(maxBytes / MB).toFixed(0)} MB limit`);
          if (headLen < 64 * 1024) {
            head.push(Buffer.from(chunk));
            headLen += chunk.length;
          }
          if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
        }
        await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      } catch (err: any) {
        out.destroy();
        await fs.rm(dest, { force: true });
        if (err instanceof HttpError) throw err;
        if (ctrl.signal.aborted) throw new HttpError(504, 'The download took too long');
        throw new HttpError(502, `Download failed: ${err?.message ?? err}`);
      }
      const headBuf = Buffer.concat(head);
      const mime = sniffMime(headBuf);
      if (mime === 'text/html' || (!mime && headerMime === 'text/html')) {
        await fs.rm(dest, { force: true });
        const html = headBuf.toString('utf8');
        if (link.kind === 'gdrive') {
          const next = attempt === 0 ? driveConfirmUrl(html) : null;
          if (next) {
            target = next;
            continue;
          }
          if (/accounts\.google\.com|ServiceLogin|Sign in/i.test(html)) throw new HttpError(403, NOT_PUBLIC_DRIVE);
          throw new HttpError(422, `${NOT_PUBLIC_DRIVE} If it is already public, Google may be blocking automatic downloads of this file right now; upload it directly instead.`);
        }
        throw new HttpError(422, 'This link opens a web page, not the file itself. Use a direct download link, a public Google Drive or Dropbox share link, or upload the file directly.');
      }
      if (bytes === 0) {
        await fs.rm(dest, { force: true });
        throw new HttpError(422, 'The link gave an empty file');
      }
      return { bytes, mime, headerMime, filename, finalUrl };
    }
    throw new HttpError(422, NOT_PUBLIC_DRIVE);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- ffprobe / ffmpeg

export const ffmpegBin = () => process.env.FFMPEG_PATH || 'ffmpeg';
export const ffprobeBin = () => process.env.FFPROBE_PATH || 'ffprobe';

function run(bin: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => {
      if (stdout.length < 4 * MB) stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-8000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      resolve({ code: code ?? (sig ? 137 : 1), stdout, stderr });
    });
  });
}

let ffmpegOk: boolean | null = null;
export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegOk !== null) return ffmpegOk;
  try {
    const [a, b] = await Promise.all([run(ffmpegBin(), ['-version'], 10_000), run(ffprobeBin(), ['-version'], 10_000)]);
    ffmpegOk = a.code === 0 && b.code === 0;
  } catch {
    ffmpegOk = false;
  }
  return ffmpegOk;
}

export interface Probe {
  kind: 'image' | 'video' | 'audio' | 'other';
  format?: string;
  width?: number;
  height?: number;
  duration_s?: number;
  fps?: number;
  video_codec?: string;
  pix_fmt?: string;
  bitrate_kbps?: number;
  audio_codec?: string | null;
  audio_sample_rate?: number;
  audio_channels?: number;
  rotation?: number;
  moov_at_start?: boolean;
  size?: number;
}

function parseRate(r?: string): number | undefined {
  if (!r || r === '0/0') return undefined;
  const [a, b] = r.split('/').map(Number);
  if (!a || !b) return undefined;
  return Math.round((a / b) * 100) / 100;
}

/** Is the moov atom before mdat? (Instagram wants it at the front.) */
export async function moovAtStart(file: string): Promise<boolean | undefined> {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    let pos = 0;
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 64 && pos + 8 <= size; i++) {
      await fh.read(buf, 0, 16, pos);
      let len = buf.readUInt32BE(0);
      const type = buf.subarray(4, 8).toString('latin1');
      if (len === 1) len = Number(buf.readBigUInt64BE(8));
      else if (len === 0) len = size - pos;
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (len < 8) return undefined;
      pos += len;
    }
    return undefined;
  } finally {
    await fh.close();
  }
}

export async function probeFile(file: string, mime: string): Promise<Probe> {
  const stat = await fs.stat(file);
  const r = await run(ffprobeBin(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], 60_000);
  if (r.code !== 0) throw new HttpError(422, `The file could not be read as a photo or video (${r.stderr.trim().split('\n').pop() || 'ffprobe failed'})`);
  const j = JSON.parse(r.stdout || '{}');
  const streams: any[] = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  const isImage = mime.startsWith('image/');
  const p: Probe = { kind: isImage ? 'image' : v ? 'video' : a ? 'audio' : 'other', format: j.format?.format_name, size: stat.size };
  if (v) {
    let w = Number(v.width) || undefined;
    let h = Number(v.height) || undefined;
    const rot = Number(v.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? v.tags?.rotate ?? 0) || 0;
    if (Math.abs(rot) % 180 === 90 && w && h) [w, h] = [h, w];
    p.width = w;
    p.height = h;
    if (rot) p.rotation = rot;
    if (!isImage) {
      p.video_codec = v.codec_name;
      p.pix_fmt = v.pix_fmt;
      p.fps = parseRate(v.avg_frame_rate) ?? parseRate(v.r_frame_rate);
    }
  }
  if (!isImage) {
    const dur = Number(j.format?.duration ?? v?.duration ?? a?.duration);
    if (Number.isFinite(dur)) p.duration_s = Math.round(dur * 100) / 100;
    const br = Number(j.format?.bit_rate);
    if (Number.isFinite(br) && br > 0) p.bitrate_kbps = Math.round(br / 1000);
    p.audio_codec = a ? a.codec_name : null;
    if (a) {
      p.audio_sample_rate = Number(a.sample_rate) || undefined;
      p.audio_channels = Number(a.channels) || undefined;
    }
    if (p.kind === 'video' && /mp4|mov/.test(p.format ?? '')) p.moov_at_start = await moovAtStart(file);
  }
  return p;
}

export interface PrepareResult {
  file: string; // path of the ready file (may be the same as the input)
  mime: string;
  ext: string;
  probe: Probe;
  warnings: string[];
  changed: string[]; // what was done to the file, in words
}

/** Reasons a video has to be re-encoded (not only repackaged) to meet Instagram's video specs. */
export function transcodeReasons(p: Probe): string[] {
  const r: string[] = [];
  if (!['h264', 'hevc'].includes(p.video_codec ?? '')) r.push(`video codec ${p.video_codec ?? 'unknown'} (Instagram takes H.264 or HEVC)`);
  if (p.pix_fmt && !['yuv420p', 'yuvj420p'].includes(p.pix_fmt)) r.push(`pixel format ${p.pix_fmt} (needs 4:2:0)`);
  if (p.fps && (p.fps > 60.5 || p.fps < 22.9)) r.push(`${p.fps} frames per second (Instagram takes 23 to 60)`);
  if ((p.width ?? 0) > 1920) r.push(`size ${p.width}x${p.height} (max width 1920)`);
  if ((p.bitrate_kbps ?? 0) > 25_000) r.push(`bitrate ${(p.bitrate_kbps! / 1000).toFixed(0)} Mbps (max 25)`);
  if (p.audio_codec && p.audio_codec !== 'aac') r.push(`audio codec ${p.audio_codec} (needs AAC)`);
  if ((p.audio_sample_rate ?? 0) > 48_000) r.push(`audio ${p.audio_sample_rate} Hz (max 48 kHz)`);
  if ((p.audio_channels ?? 0) > 2) r.push(`${p.audio_channels} audio channels (mono or stereo only)`);
  return r;
}

/**
 * Make a stored file fit Instagram. Images: anything that isn't a JPEG under 8 MB becomes one.
 * Videos: always repackaged as MP4 with the moov atom at the front; re-encoded to H.264/AAC when
 * the codecs, frame rate, size or bitrate are outside Instagram's specs. Other files are left alone.
 */
export async function prepareFile(input: string, mime: string, outBase: string): Promise<PrepareResult> {
  const warnings: string[] = [];
  const changed: string[] = [];
  if (!(await hasFfmpeg())) {
    return { file: input, mime, ext: '', probe: { kind: mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'other' }, warnings: ['ffmpeg is not installed on the server, so the file was not checked or converted'], changed };
  }
  if (mime === 'image/heic' || mime === 'image/avif') {
    throw new HttpError(415, `${mime === 'image/heic' ? 'HEIC (iPhone)' : 'AVIF'} photos can't be posted. Export the photo as JPEG and upload that.`);
  }
  if (mime.startsWith('image/')) {
    const probe = await probeFile(input, mime);
    if (!probe.width || !probe.height) throw new HttpError(422, 'Could not read the size of this image');
    const big = (probe.size ?? 0) > 8 * MB;
    if (mime === 'image/jpeg' && !big && probe.width <= 4096) return { file: input, mime, ext: '.jpg', probe, warnings, changed };
    // Convert to JPEG on a white background (transparent PNGs would turn black otherwise), max 1440 wide like Instagram
    let w = probe.width;
    let h = probe.height;
    if (w > 1440) {
      h = Math.round((h * 1440) / w / 2) * 2;
      w = 1440;
    }
    const out = `${outBase}.jpg`;
    for (const q of [2, 4, 7]) {
      const r = await run(ffmpegBin(), ['-y', '-v', 'error', '-i', input, '-filter_complex',
        `[0:v]scale=${w}:${h},format=rgba[i];color=c=white:s=${w}x${h}[bg];[bg][i]overlay=shortest=1:format=auto,format=yuvj420p`,
        '-frames:v', '1', '-q:v', String(q), out], 120_000);
      if (r.code !== 0) throw new HttpError(422, `Could not convert the image to JPEG: ${r.stderr.trim().split('\n').pop()}`);
      if ((await fs.stat(out)).size <= 8 * MB) break;
    }
    changed.push(mime === 'image/jpeg' ? `resized to ${w}x${h} JPEG (was over 8 MB or very large)` : `converted ${mime.replace('image/', '').toUpperCase()} to JPEG${w !== probe.width ? `, ${w}x${h}` : ''}`);
    if (mime === 'image/gif') warnings.push('GIF animation is not supported by Instagram photos; only the first frame is used');
    return { file: out, mime: 'image/jpeg', ext: '.jpg', probe: await probeFile(out, 'image/jpeg'), warnings, changed };
  }
  if (mime.startsWith('video/')) {
    const probe = await probeFile(input, mime);
    if (probe.kind !== 'video') throw new HttpError(422, 'This file has no video track');
    const reasons = transcodeReasons(probe);
    const out = `${outBase}.mp4`;
    const args = ['-y', '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '0'];
    if (reasons.length) {
      const vf: string[] = [];
      if ((probe.width ?? 0) > 1920) vf.push('scale=1920:-2');
      if (probe.fps && probe.fps > 60.5) vf.push('fps=60');
      if (probe.fps && probe.fps < 22.9) vf.push('fps=30');
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', '20M', '-bufsize', '40M', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-x264-params', 'open-gop=0');
      if (vf.length) args.push('-vf', vf.join(','));
      args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2');
    } else {
      args.push('-c', 'copy');
    }
    args.push('-movflags', '+faststart', '-f', 'mp4', out);
    const r = await run(ffmpegBin(), args, reasons.length ? 45 * 60_000 : 10 * 60_000);
    if (r.code !== 0) throw new HttpError(422, `Could not ${reasons.length ? 'convert' : 'repackage'} the video: ${r.stderr.trim().split('\n').pop()}`);
    if (reasons.length) changed.push(`re-encoded to H.264/AAC MP4 because of ${reasons.join(', ')}`);
    else if (mime === 'video/quicktime' || probe.moov_at_start === false) changed.push(mime === 'video/quicktime' ? 'repackaged MOV as MP4 (no re-encoding)' : 'moved the video index (moov) to the front of the file, as Instagram requires (no re-encoding)');
    const outProbe = await probeFile(out, 'video/mp4');
    return { file: out, mime: 'video/mp4', ext: '.mp4', probe: outProbe, warnings, changed };
  }
  return { file: input, mime, ext: '', probe: { kind: mime.startsWith('audio/') ? 'audio' : 'other', size: (await fs.stat(input)).size }, warnings, changed };
}

// ---------------------------------------------------------------- Instagram rules per post type

export type PostKind = 'image' | 'carousel_item' | 'reel' | 'story_image' | 'story_video' | 'youtube_video' | 'youtube_thumbnail';

/** Problems that would make Instagram refuse this media for this kind of post (empty = fine). */
export function checkForPost(probe: Probe | null | undefined, mime: string, kind: PostKind): string[] {
  const errs: string[] = [];
  const isImg = mime.startsWith('image/');
  const isVid = mime.startsWith('video/');
  const size = probe?.size ?? 0;
  const dur = probe?.duration_s;
  const ratio = probe?.width && probe?.height ? probe.width / probe.height : undefined;
  switch (kind) {
    case 'image':
    case 'story_image':
      if (!isImg) errs.push(`${kind === 'image' ? 'A photo post' : 'A photo story'} needs an image, but this file is ${mime}`);
      break;
    case 'reel':
    case 'story_video':
      if (!isVid) errs.push(`${kind === 'reel' ? 'A reel' : 'A video story'} needs a video, but this file is ${mime}`);
      break;
    case 'carousel_item':
      if (!isImg && !isVid) errs.push(`A carousel item must be a photo or a video, but this file is ${mime}`);
      break;
    case 'youtube_video':
      if (!isVid) errs.push(`A YouTube upload needs a video, but this file is ${mime}`);
      break;
    case 'youtube_thumbnail':
      if (!['image/jpeg', 'image/png'].includes(mime)) errs.push(`A YouTube thumbnail must be a JPG or PNG image, but this file is ${mime}`);
      break;
  }
  // YouTube has its own limits (checked here, not Instagram's)
  if (kind === 'youtube_video' || kind === 'youtube_thumbnail') {
    if (!errs.length && kind === 'youtube_thumbnail' && (probe?.size ?? 0) > 50 * MB) errs.push('YouTube thumbnails can be up to 50 MB');
    if (!errs.length && kind === 'youtube_thumbnail' && probe?.width && probe.width < 640) errs.push(`The thumbnail is ${probe.width} px wide; YouTube wants at least 640 px (1280x720 is best)`);
    return errs;
  }
  if (errs.length || !probe) return errs;
  if (isImg) {
    if (size > 8 * MB) errs.push(`The photo is ${(size / MB).toFixed(1)} MB; Instagram takes up to 8 MB`);
    if (mime !== 'image/jpeg') errs.push('Instagram takes JPEG photos only');
    if ((kind === 'image' || kind === 'carousel_item') && ratio && (ratio < 0.79 || ratio > 1.92)) {
      errs.push(`The photo is ${probe.width}x${probe.height} (ratio ${ratio.toFixed(2)}); feed photos must be between 4:5 (0.8, portrait) and 1.91:1 (landscape). Crop it first.`);
    }
  }
  if (isVid) {
    if (dur !== undefined && dur < 3) errs.push(`The video is ${dur}s long; Instagram needs at least 3 seconds`);
    if (kind === 'reel') {
      if (dur !== undefined && dur > 900) errs.push(`The video is ${Math.round(dur / 60)} minutes long; reels can be up to 15 minutes`);
      if (size > 300 * MB) errs.push(`The video is ${(size / MB).toFixed(0)} MB; reels can be up to 300 MB`);
    }
    if (kind === 'story_video') {
      if (dur !== undefined && dur > 60) errs.push(`The video is ${Math.round(dur)}s long; video stories can be up to 60 seconds`);
      if (size > 100 * MB) errs.push(`The video is ${(size / MB).toFixed(0)} MB; video stories can be up to 100 MB`);
    }
    if (kind === 'carousel_item' && size > 300 * MB) errs.push(`The video is ${(size / MB).toFixed(0)} MB; too large for Instagram`);
  }
  return errs;
}
