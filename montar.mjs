#!/usr/bin/env node
// Montador do teclAI: refaz a aula gravada quadro a quadro e entrega um MP4 fluido em alta resolução.
// Não precisa instalar nada além de Node.js, Google Chrome e ffmpeg. Roda em Mac, Windows e Linux.
//
//   node montar.mjs "<pasta da gravação>" [--formato 16x9|shorts] [--fps 30] [--processos 4]
//                   [--de 0] [--ate 60] [--saida arquivo.mp4] [--chrome caminho] [--ffmpeg caminho]
//
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const DIR = argv.find(a => !a.startsWith('--') && !argv[argv.indexOf(a) - 1]?.startsWith('--'));
if (!DIR || !fs.existsSync(path.join(DIR, 'performance.json'))) {
  console.log('Uso: node montar.mjs "<pasta da gravação>" [--formato 16x9|shorts] [--fps 30] [--processos 4] [--de s] [--ate s]');
  process.exit(1);
}
const FORMAT = /short|9x16|c/i.test(opt('formato', '16x9')) ? 'C' : 'A';
const FPS = +opt('fps', 30);
const WORKERS = Math.max(1, +opt('processos', Math.min(6, Math.max(1, Math.floor(os.cpus().length / 2)))));
const [W, H] = FORMAT === 'C' ? [1080, 1920] : [1920, 1080];
const OUT = opt('saida', path.join(DIR, FORMAT === 'C' ? 'aula-shorts.mp4' : 'aula-16x9.mp4'));
const STAGE = path.resolve(opt('palco', path.join(HERE, 'stage.html')));
const WORK = path.join(DIR, '.montagem-' + FORMAT);
fs.mkdirSync(WORK, { recursive: true });

function findExe(cands, name) {
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  try { return execFileSync(process.platform === 'win32' ? 'where' : 'which', [name]).toString().split(/\r?\n/)[0].trim(); } catch { return null; }
}
const CHROME = opt('chrome') || findExe([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'),
  '/usr/bin/google-chrome', '/usr/bin/chromium'], 'google-chrome');
const FFMPEG = opt('ffmpeg') || process.env.FFMPEG || findExe([path.join(os.homedir(), '.local/bin/ffmpeg'), '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'], 'ffmpeg');
if (!CHROME) { console.error('Não achei o Google Chrome. Use --chrome "caminho do chrome"'); process.exit(1); }
if (!FFMPEG) { console.error('Não achei o ffmpeg. Use --ffmpeg "caminho do ffmpeg"'); process.exit(1); }

const T00 = Date.now(); const log = m => console.log(`[${((Date.now() - T00) / 1000).toFixed(1)} s] ${m}`);
const run = (args, quiet = true) => new Promise((ok, bad) => {
  const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', quiet ? 'error' : 'info', '-y', ...args], { stdio: ['ignore', 'inherit', 'pipe'] });
  let err = ''; p.stderr.on('data', d => err += d);
  p.on('close', c => c === 0 ? ok(err) : bad(new Error('ffmpeg: ' + err.slice(-800))));
});
async function duration(file) {
  const out = await new Promise(ok => { const p = spawn(FFMPEG, ['-hide_banner', '-i', file]); let e = ''; p.stderr.on('data', d => e += d); p.on('close', () => ok(e)); });
  const m = out.match(/Duration: (\d+):(\d+):([\d.]+)/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
}

// ---------------- dados da gravação ----------------
const perf = JSON.parse(fs.readFileSync(path.join(DIR, 'performance.json'), 'utf8'));
const DUR = perf.duration;
const startWall = perf.startWallMs;
// estado inicial do palco (formato forçado pela saída escolhida)
const firstState = (perf.timeline || []).find(e => e.type === 'state')?.state || {};
const state = { ...firstState, layout: FORMAT, viewMode: FORMAT === 'C' ? 'track' : (firstState.viewMode || 'fixed') };
const timeline = (perf.timeline || []).map(e => e.type === 'state' ? { ...e, state: { ...e.state, layout: FORMAT, viewMode: FORMAT === 'C' ? 'track' : e.state.viewMode } } : e);

// trechos pausados saem do vídeo
const keep = [];
{ let a = 0; for (const e of [...timeline].sort((x, y) => x.t - y.t)) {
    if (e.type === 'pause' && a != null) { if (e.t > a) keep.push([a, e.t]); a = null; }
    if (e.type === 'resume' && a == null) a = e.t; }
  if (a != null && DUR > a) keep.push([a, DUR]); }
const from = +opt('de', 0), to = +opt('ate', 1e9);
const segs = keep.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b - a > 0.05);
const frames = []; for (const [a, b] of segs) for (let t = a; t < b; t += 1 / FPS) frames.push(+t.toFixed(5));
if (!frames.length) { console.error('Nada para montar nesse intervalo.'); process.exit(1); }
// Nuvem: cada máquina monta uma parte (--parte i --partes N) e uma última junta tudo (--juntar lista.txt)
const PART = opt('parte'), PARTS = +opt('partes', 1), JOIN = opt('juntar');
let myFrames = frames;
if (PART != null) { const per = Math.ceil(frames.length / PARTS); myFrames = frames.slice(+PART * per, (+PART + 1) * per); }
if (!myFrames.length && !JOIN) { console.log('esta parte não tem quadros'); fs.writeFileSync(OUT + '.vazio', ''); process.exit(0); }
const winA = myFrames.length ? myFrames[0] - 4 : 0, winB = myFrames.length ? myFrames[myFrames.length - 1] + 1 : 0;

console.log(`teclAI · ${FORMAT === 'C' ? 'Shorts 1080×1920' : 'YouTube 1920×1080'} a ${FPS} qps · ${JOIN ? 'juntando' : `${myFrames.length} de ${frames.length} quadros`} (${(frames.length / FPS / 60).toFixed(1)} min de aula) · ${WORKERS} processos`);

// ---------------- rosto: deixa o vídeo do iPhone fácil de pular quadro a quadro ----------------
const face = [];
if (!JOIN) for (const s of perf.face || []) {
  const src = path.join(DIR, s.file); if (!fs.existsSync(src) || fs.statSync(src).size < 1000) continue;
  const off = (s.startMs - startWall) / 1000, full = await duration(src);
  const a = Math.max(0, winA - off), b = Math.min(full || 1e9, winB - off);
  if (b <= a) continue;
  // vira imagens soltas (uma por quadro): trocar imagem é instantâneo, procurar dentro de vídeo trava o Chrome
  const dst = path.join(WORK, `${s.file.replace(/\.\w+$/, '')}-${a.toFixed(1)}`);
  if (!fs.existsSync(path.join(dst, 'pronto'))) {
    fs.rmSync(dst, { recursive: true, force: true }); fs.mkdirSync(dst, { recursive: true });
    process.stdout.write(`preparando ${s.file}… `);
    await run(['-ss', String(a), '-i', src, '-t', String(b - a), '-an', '-vf', `fps=${FPS},scale='min(1280,iw)':-2`, '-q:v', '3', path.join(dst, 'q%06d.jpg')]);
    fs.writeFileSync(path.join(dst, 'pronto'), '');
    console.log('ok');
  }
  const n = fs.readdirSync(dst).filter(f => f.endsWith('.jpg')).length;
  if (n) face.push({ base: pathToFileURL(dst).href + '/', offset: off + a, n, fps: FPS });
}

// ---------------- áudio: piano + voz, alinhados, sem os trechos pausados ----------------
const audioOut = path.join(WORK, 'audio.wav');
if (PART == null) {
  const ins = [], fl = []; let n = 0;
  // piano limpo (recriado das notas pelo app, alinhado em t = 0) ou, se não houver, o som gravado ao vivo
  const limpo = path.join(DIR, 'piano-limpo.wav');
  const useClean = fs.existsSync(limpo) && fs.statSync(limpo).size > 1000;
  const piano = useClean ? limpo : perf.piano && path.join(DIR, perf.piano.file);
  if (piano && fs.existsSync(piano) && fs.statSync(piano).size > 1000) {
    const off = useClean ? 0 : (perf.piano.startMs - startWall) / 1000;
    ins.push('-i', piano);
    fl.push(`[${n}:a]aresample=48000,aformat=channel_layouts=stereo,${off >= 0 ? `adelay=${Math.round(off * 1000)}:all=1` : `atrim=start=${-off},asetpts=PTS-STARTPTS`},volume=0.9[p]`); n++;
  }
  const voz = path.join(DIR, perf.voice || 'voz.wav');
  if (fs.existsSync(voz) && fs.statSync(voz).size > 1000) { ins.push('-i', voz);
    // limpeza: tira o chiado constante (ar-condicionado, ventilador) e os graves de ronco, sem mexer na voz
    const clean = argv.includes('--sem-limpeza') ? '' : 'highpass=f=85,afftdn=nr=20:nf=-38:tn=1,afftdn=nr=8:nf=-45,lowpass=f=13000,';
    fl.push(`[${n}:a]aresample=48000,${clean}pan=stereo|c0=c0|c1=c0[v]`); n++; }
  ins.push('-f', 'lavfi', '-t', String(DUR + 1), '-i', 'anullsrc=r=48000:cl=stereo'); fl.push(`[${n}:a]anull[z]`); n++;
  const labels = fl.map(f => f.match(/\[(\w)\]$/)[0]).join('');
  fl.push(`${labels}amix=inputs=${fl.length}:normalize=0:duration=longest[m]`);
  const ln = 'anull';
  if (segs.length === 1) fl.push(`[m]atrim=${segs[0][0]}:${segs[0][1]},asetpts=PTS-STARTPTS,${ln}[a]`);
  else {
    fl.push(`[m]asplit=${segs.length}${segs.map((_, i) => `[m${i}]`).join('')}`);
    segs.forEach(([x, y], i) => fl.push(`[m${i}]atrim=${x}:${y},asetpts=PTS-STARTPTS[s${i}]`));
    fl.push(`${segs.map((_, i) => `[s${i}]`).join('')}concat=n=${segs.length}:v=0:a=1,${ln}[a]`);
  }
  process.stdout.write('áudio (piano + voz)… ');
  await run([...ins, '-filter_complex', fl.join(';'), '-map', '[a]', '-ar', '48000', audioOut + '.mix.wav']);
  // volume: um ganho único para a aula toda (o ajuste automático trecho a trecho esmagava o piano e levantava o ruído)
  const info = await run(['-i', audioOut + '.mix.wav', '-af', 'loudnorm=print_format=json', '-f', 'null', '-'], false);
  const I = +(info.match(/"input_i"\s*:\s*"([-\d.]+)"/)?.[1] ?? NaN), TP = +(info.match(/"input_tp"\s*:\s*"([-\d.]+)"/)?.[1] ?? NaN);
  const gain = Number.isFinite(I) && Number.isFinite(TP) ? Math.max(-20, Math.min(-15 - I, 0.5 - TP, 30)) : 0;
  await run(['-i', audioOut + '.mix.wav', '-af', `volume=${gain.toFixed(2)}dB,alimiter=limit=0.84:attack=3:release=250:level=false`, '-ar', '48000', audioOut]);
  fs.rmSync(audioOut + '.mix.wav', { force: true });
  console.log('ok');
}

if (JOIN) {
  await run(['-f', 'concat', '-safe', '0', '-i', JOIN, '-i', audioOut, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-shortest', '-movflags', '+faststart', OUT]);
  console.log('vídeo pronto: ' + OUT); process.exit(0);
}
// ---------------- Chrome sem janela, falando o protocolo de depuração direto ----------------
// Um Chrome separado por processo: no Chrome sem janela só a aba da frente desenha, abas extras ficam paradas
const chromes = [];
async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teclai-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--allow-file-access-from-files',
    '--autoplay-policy=no-user-gesture-required', '--hide-scrollbars', '--mute-audio', '--force-device-scale-factor=1', '--no-first-run',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--font-render-hinting=none', ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []), `--window-size=${W},${H}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const entry = { chrome, profile, ws: null }; chromes.push(entry);
  const wsURL = await new Promise((ok, bad) => { let e = ''; chrome.stderr.on('data', d => { e += d; const m = e.match(/DevTools listening on (ws:\/\/\S+)/); if (m) ok(m[1]); });
    chrome.on('close', () => bad(new Error('o Chrome fechou: ' + e.slice(-400)))); });
  const ws = entry.ws = new WebSocket(wsURL);
  await new Promise(ok => ws.addEventListener('open', ok, { once: true }));
  let msgId = 0; const pending = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.bad(new Error(JSON.stringify(m.error))) : p.ok(m.result); } });
  return (method, params = {}, sessionId) => new Promise((ok, bad) => { const id = ++msgId; pending.set(id, { ok, bad }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
}
log('abrindo o Chrome');

async function openTab() {
  const cdp = await launch();
  let targetId;
  for (let i = 0; i < 50 && !targetId; i++) { const { targetInfos } = await cdp('Target.getTargets'); targetId = targetInfos.find(t => t.type === 'page')?.targetId; if (!targetId) await new Promise(r => setTimeout(r, 100)); }
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => cdp(m, p, sessionId);
  await S('Page.enable'); await S('Runtime.enable');
  await S('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await S('Page.navigate', { url: pathToFileURL(STAGE).href + '?replay=1' });
  const ev = async (expression, ms = 30000) => { const r = await Promise.race([S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
      new Promise((_, bad) => setTimeout(() => bad(new Error('a página não respondeu em ' + ms / 1000 + ' s: ' + expression.slice(0, 60))), ms))]);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  for (let i = 0; i < 200; i++) { try { if (await ev('typeof replay==="object"&&document.readyState==="complete"')) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  await ev('Promise.race([document.fonts.ready.then(()=>true), new Promise(r=>(window.__vt?__vt.realTimeout:setTimeout)(r,3000))])');
  log('página aberta');
  return { S, ev };
}

const data = { events: perf.events, scenes: perf.scenes, timeline, info: perf.info || {}, state, face, faceCam: perf.faceCam || {} };
const per = Math.ceil(myFrames.length / WORKERS);
const chunks = []; for (let i = 0; i < myFrames.length; i += per) chunks.push(myFrames.slice(i, i + per));
let done = 0; const t0 = Date.now();
const tick = setInterval(() => { const el = (Date.now() - t0) / 1000, r = done / el; const msg = `quadros ${done}/${myFrames.length} · ${r.toFixed(1)} qps · falta ~${r ? Math.ceil((myFrames.length - done) / r / 60) : '?'} min`; process.stdout.write(process.stdout.isTTY ? `\r${msg}   ` : (el % 30 < 1 ? msg + '\n' : '')); }, 1000);

async function worker(list, idx) {
  const { S, ev } = await openTab();
  await ev(`replay.load(${JSON.stringify(data)})`); log(`processo ${idx}: aula carregada`);
  // começa um pouco antes para as notas que estão subindo já estarem na tela
  const start = list[0], pre = Math.max(0, start - 3);
  await ev(`replay.skip(${pre})`);
  for (let t = pre; t < start - 1e-6; t += 1 / FPS) await ev(`replay.step(${t})`);
  log(`processo ${idx}: começando a fotografar`);
  const file = path.join(WORK, `pedaco-${String(idx).padStart(2, '0')}.mp4`);
  const enc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-preset', opt('preset', 'veryfast'), '-crf', '16', '-pix_fmt', 'yuv420p', '-r', String(FPS), file], { stdio: ['pipe', 'ignore', 'inherit'] });
  const closed = new Promise(ok => enc.on('close', ok));
  let tStep = 0, tShot = 0, nn = 0;
  for (const t of list) {
    const a0 = Date.now();
    await ev(`replay.step(${t})`);
    const a1 = Date.now();
    const { data: b64 } = await S('Page.captureScreenshot', { format: 'jpeg', quality: 94, optimizeForSpeed: true });
    tStep += a1 - a0; tShot += Date.now() - a1; nn++;
    if (argv.includes('--diag') && nn % 30 === 0) console.log(`[processo ${idx}] passo ${(tStep / nn).toFixed(0)} ms · foto ${(tShot / nn).toFixed(0)} ms · esperas do rosto ${await ev('window.__vto||0')} · cena ${await ev('document.body.dataset.scene+" "+document.body.className')}`);
    if (!enc.stdin.write(Buffer.from(b64, 'base64'))) await new Promise(ok => enc.stdin.once('drain', ok));
    done++;
  }
  enc.stdin.end(); await closed;
  return file;
}

try {
  const files = await Promise.all(chunks.map((c, i) => worker(c, i)));
  clearInterval(tick); console.log(`\rquadros ${myFrames.length}/${myFrames.length} · ok em ${((Date.now() - t0) / 60000).toFixed(1)} min · ${(myFrames.length / ((Date.now() - t0) / 1000)).toFixed(1)} qps                 `);
  const list = path.join(WORK, 'lista.txt');
  fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  if (PART != null) await run(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', OUT]);
  else await run(['-f', 'concat', '-safe', '0', '-i', list, '-i', audioOut, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-shortest', '-movflags', '+faststart', OUT]);
  console.log('vídeo pronto: ' + OUT);
  files.forEach(f => fs.rmSync(f, { force: true }));
} finally {
  clearInterval(tick);
  for (const c of chromes) { try { c.ws && c.ws.close(); } catch {} c.chrome.kill(); }
  setTimeout(() => { for (const c of chromes) { try { fs.rmSync(c.profile, { recursive: true, force: true }); } catch {} } process.exit(process.exitCode || 0); }, 500);
}
