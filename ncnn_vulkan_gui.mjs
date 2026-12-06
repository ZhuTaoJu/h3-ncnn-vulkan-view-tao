#!/usr/bin/env node
/**
 * MiniMax-H3 工作台（Node.js 单文件版，零第三方依赖）
 *
 * 四种功能各自对应一个后端程序与一套模型：
 *   文生图 / 图生图  -> h3image-ncnn-vulkan + nihui-szyl/h3-image-ncnn（约 93.5 GB）
 *   文生视频 / 图生视频 -> h3-ncnn-vulkan     + nihui-szyl/h3-ncnn（约 128 GB）
 *
 * 能力：按功能切换参数表单、模型状态检测与一键下载、命令预览、
 *       实时日志与进度、输出资源预览/删除/打开。
 *
 *
 * 参数名来自两个项目 README 的公开资料，首次使用请用 -h 核对后再改 CLI 常量区。
 */
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 8420);
const CONFIG_FILE = path.join(HERE, 'h3_studio_config.json');
const NO_OPEN = process.argv.includes('--no-open');

// ---------------- CLI 参数名（以各自 -h 输出为准） ----------------
const ARG = {
  task: '-t', prompt: '-p', input: '-i', size: '-s',
  frames: '-f', output: '-o', lora: '--lora',
  steps: '-l', batch: '-b', gpu: '-g',
  estimate: '--estimate-memory',
};
// ---------------------------------------------------------------

const MODELS = {
  image: {
    key: 'image', label: 'H3 Image（图像）',
    repo: 'nihui-szyl/h3-image-ncnn', dir: 'models_image',
    sizeText: '约 93.5 GB', note: 'BF16 不量化；文生图与图生图共用',
  },
  video: {
    key: 'video', label: 'H3（视频 + 立体声）',
    repo: 'nihui-szyl/h3-ncnn', dir: 'models',
    sizeText: '约 128 GB（T2VA）',
    note: '文生视频与图生视频共用；图生视频另需 FL2VA 资产约 2.9 GB',
  },
};

const FUNCS = {
  t2i: {
    label: '文生图', short: 'T2I', exe: 'h3image-ncnn-vulkan', kind: 'image', model: 'image',
    hint: '无输入图，纯文本出图。默认 6 步（PDD 蒸馏版，不支持负向提示词）。',
  },
  i2i: {
    label: '图生图', short: 'I2I', exe: 'h3image-ncnn-vulkan', kind: 'image', model: 'image',
    needImage: true,
    hint: '给 1~10 张输入图，提示词里用 <Picture 1> 指代第 1 张。不写尺寸时按输入图尺寸。',
  },
  t2v: {
    label: '文生视频', short: 'T2V', exe: 'h3-ncnn-vulkan', kind: 'video', model: 'video',
    hint: '文本直接生成带立体声音频的视频。',
  },
  i2v: {
    label: '图生视频', short: 'I2V', exe: 'h3-ncnn-vulkan', kind: 'video', model: 'video',
    needImage: true,
    hint: '首帧（可选尾帧）驱动生成，走 -t fl2va。素材顺序即首帧、尾帧。',
  },
};

const VIDEO_EXT = new Set(['.webm', '.mkv', '.mp4', '.mov', '.avi']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

let child = null;
let dlProc = null;
const clients = new Set();

function exeName(base) { return IS_WIN ? base + '.exe' : base; }

function broadcast(obj) {
  const payload = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const res of clients) {
    try { res.write(payload); } catch { /* 已断开 */ }
  }
}

function splitArgs(input) {
  const out = [];
  let cur = '', quote = null, has = false;
  for (const ch of String(input || '')) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
      has = true;
    } else if (ch === '"' || ch === "'") { quote = ch; has = true; }
    else if (/\s/.test(ch)) { if (has) { out.push(cur); cur = ''; has = false; } }
    else { cur += ch; has = true; }
  }
  if (has) out.push(cur);
  return out;
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function buildArgs(funcKey, p) {
  const f = FUNCS[funcKey];
  if (!f) throw new Error('未知功能: ' + funcKey);
  const a = [];
  if (f.kind === 'image') {
    if (p.prompt && String(p.prompt).trim()) a.push(ARG.prompt, String(p.prompt).trim());
    for (const img of p.refs || []) if (String(img).trim()) a.push(ARG.input, String(img).trim());
    if (p.size) a.push(ARG.size, String(p.size).trim());
    if (p.steps) a.push(ARG.steps, String(p.steps).trim());
    if (p.batch && String(p.batch) !== '1') a.push(ARG.batch, String(p.batch).trim());
    if (p.gpu !== undefined && p.gpu !== '') a.push(ARG.gpu, String(p.gpu).trim());
    if (p.output) a.push(ARG.output, String(p.output).trim());
  } else {
    if (funcKey === 'i2v') a.push(ARG.task, 'fl2va');
    if (p.prompt && String(p.prompt).trim()) a.push(ARG.prompt, String(p.prompt).trim());
    for (const img of p.refs || []) if (String(img).trim()) a.push(ARG.input, String(img).trim());
    if (p.size) a.push(ARG.size, String(p.size).trim());
    if (p.frames) a.push(ARG.frames, String(p.frames).trim());
    if (p.lora) a.push(ARG.lora, String(p.lora).trim());
    if (p.output) a.push(ARG.output, String(p.output).trim());
  }
  if (p.extra && String(p.extra).trim()) a.push(...splitArgs(p.extra));
  return a;
}

function dirStats(dir, limit = 5000) {
  let count = 0, bytes = 0;
  const walk = (d) => {
    let items = [];
    try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (count >= limit) return;
      const full = path.join(d, it.name);
      if (it.isDirectory()) walk(full);
      else if (it.isFile()) {
        count++;
        try { bytes += fs.statSync(full).size; } catch { /* 忽略 */ }
      }
    }
  };
  walk(dir);
  return { count, bytes };
}

function modelStatus(workdir, modelKey) {
  const m = MODELS[modelKey];
  const dir = path.join(workdir, m.dir);
  const exists = fs.existsSync(dir);
  const st = exists ? dirStats(dir) : { count: 0, bytes: 0 };
  return {
    key: m.key, label: m.label, repo: m.repo, sizeText: m.sizeText, note: m.note,
    dir, exists, count: st.count, bytes: st.bytes, ready: st.count > 0,
    downloadCmd: 'hf download ' + m.repo + ' --local-dir "' + m.dir + '"',
  };
}

function envInfo(workdir) {
  const dir = workdir || HERE;
  const out = {};
  for (const key of Object.keys(FUNCS)) {
    const f = FUNCS[key];
    const exe = path.join(dir, exeName(f.exe));
    out[key] = { exe, exeExists: fs.existsSync(exe) };
  }
  return {
    cwd: dir,
    node: process.version,
    platform: process.platform,
    funcs: out,
    models: { image: modelStatus(dir, 'image'), video: modelStatus(dir, 'video') },
    outputs: outputDirOf(dir),
  };
}

function outputDirOf(workdir) { return path.join(workdir || HERE, 'outputs'); }

function listOutputs(dir) {
  const target = path.resolve(dir);
  let items = [];
  try {
    items = fs.readdirSync(target, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => {
        const full = path.join(target, d.name);
        const st = fs.statSync(full);
        const ext = path.extname(d.name).toLowerCase();
        return {
          name: d.name, size: st.size, mtime: st.mtimeMs,
          kind: IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : 'other',
          path: full,
        };
      });
  } catch (e) {
    return { error: '无法读取输出目录：' + e.message, dir: target, items: [] };
  }
  items.sort((a, b) => b.mtime - a.mtime);
  return { dir: target, items };
}

function listDir(dir) {
  const target = path.resolve(dir || HERE);
  let st;
  try { st = fs.statSync(target); } catch { return { error: '目录不存在：' + target }; }
  if (!st.isDirectory()) return { error: '不是目录：' + target };
  let items = [];
  try {
    items = fs.readdirSync(target, { withFileTypes: true }).map((d) => {
      let size = 0;
      if (d.isFile()) { try { size = fs.statSync(path.join(target, d.name)).size; } catch { size = 0; } }
      return { name: d.name, dir: d.isDirectory(), size };
    });
  } catch (e) { return { error: '无法读取目录：' + e.message }; }
  items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'zh') : a.dir ? -1 : 1));
  const parent = path.dirname(target);
  return { dir: target, parent: parent === target ? null : parent, items };
}

// 只允许访问输出目录内的文件，防止 ../ 穿越
function safeResolve(baseDir, p) {
  const base = path.resolve(baseDir);
  const full = path.resolve(p);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function startJob(funcKey, p, estimate) {
  if (child) return { ok: false, error: '已有任务在运行，请先停止或等它结束。' };
  const f = FUNCS[funcKey];
  if (!f) return { ok: false, error: '未知功能：' + funcKey };
  if (f.needImage && !(p.refs || []).some((x) => String(x).trim())) {
    return { ok: false, error: f.label + ' 需要至少一张输入图片。' };
  }
  const dir = p.workdir || HERE;
  const exe = path.join(dir, exeName(f.exe));
  if (!fs.existsSync(exe)) return { ok: false, error: '找不到可执行文件：' + exe };

  let args;
  try { args = buildArgs(funcKey, p); } catch (e) { return { ok: false, error: e.message }; }
  if (estimate && f.kind === 'video') args.push(ARG.estimate);
  if (!args.length) return { ok: false, error: '参数为空。' };

  broadcast({ type: 'start', func: funcKey, cmd: [exe, ...args], estimate: !!estimate });
  let proc;
  try {
    proc = spawn(exe, args, { cwd: dir, windowsHide: true, detached: !IS_WIN });
  } catch (e) {
    return { ok: false, error: '启动失败：' + (e.message || e) };
  }
  child = proc;

  const pump = (stream) => {
    if (!stream) return;
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        broadcast({ type: 'log', line: buf.slice(0, i).replace(/\r$/, '') });
        buf = buf.slice(i + 1);
      }
    });
    stream.on('end', () => { if (buf) broadcast({ type: 'log', line: buf }); });
  };
  pump(proc.stdout);
  pump(proc.stderr);

  proc.on('error', (e) => broadcast({ type: 'log', line: '[启动失败] ' + (e.message || e) }));
  proc.on('exit', (code, signal) => {
    if (child === proc) child = null;
    broadcast({ type: 'exit', code, signal, func: funcKey });
  });
  return { ok: true, pid: proc.pid };
}

function killTree(pid, signal) {
  if (IS_WIN) {
    try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }); } catch { /* 忽略 */ }
    return;
  }
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* 忽略 */ } }
}

function stopJob() {
  if (!child) return { ok: false, error: '当前没有运行中的任务。' };
  const pid = child.pid;
  killTree(pid, 'SIGTERM');
  setTimeout(() => killTree(pid, 'SIGKILL'), 3000).unref();
  return { ok: true, pid };
}

// ---------------- 模型下载 ----------------
function hfCommand() {
  for (const cmd of ['hf', 'huggingface-cli']) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) return cmd;
  }
  return null;
}

function startDownload(modelKey, workdir) {
  if (dlProc) return { ok: false, error: '已有下载任务在进行。' };
  const m = MODELS[modelKey];
  if (!m) return { ok: false, error: '未知模型：' + modelKey };
  const hf = hfCommand();
  if (!hf) {
    return {
      ok: false,
      error: '未找到 huggingface 命令行工具。请先安装：pip install -U "huggingface_hub[cli]"，' +
        '或手动执行命令：hf download ' + m.repo + ' --local-dir ' + m.dir,
    };
  }
  const dir = workdir || HERE;
  const target = path.join(dir, m.dir);
  broadcast({ type: 'dl-start', model: modelKey, repo: m.repo, dir: target });
  const proc = spawn(hf, ['download', m.repo, '--local-dir', target], {
    cwd: dir, windowsHide: true, detached: !IS_WIN,
  });
  dlProc = proc;
  const pump = (stream) => {
    if (!stream) return;
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        broadcast({ type: 'dl-log', line: buf.slice(0, i).replace(/\r$/, '') });
        buf = buf.slice(i + 1);
      }
    });
    stream.on('end', () => { if (buf) broadcast({ type: 'dl-log', line: buf }); });
  };
  pump(proc.stdout);
  pump(proc.stderr);
  proc.on('error', (e) => broadcast({ type: 'dl-log', line: '[下载失败] ' + (e.message || e) }));
  proc.on('exit', (code, signal) => {
    if (dlProc === proc) dlProc = null;
    broadcast({ type: 'dl-exit', code, signal, model: modelKey });
  });
  return { ok: true, pid: proc.pid, dir: target };
}

function stopDownload() {
  if (!dlProc) return { ok: false, error: '当前没有下载任务。' };
  const pid = dlProc.pid;
  killTree(pid, 'SIGTERM');
  setTimeout(() => killTree(pid, 'SIGKILL'), 3000).unref();
  return { ok: true, pid };
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 4e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function sendFile(req, res, full) {
  let st;
  try { st = fs.statSync(full); } catch { return sendJson(res, { error: '文件不存在' }, 404); }
  if (!st.isFile()) return sendJson(res, { error: '不是文件' }, 400);
  const ext = path.extname(full).toLowerCase();
  const type = IMAGE_EXT.has(ext) ? ('image/' + (ext === '.jpg' ? 'jpeg' : ext.slice(1)))
    : ext === '.webm' ? 'video/webm' : ext === '.mkv' ? 'video/x-matroska'
      : ext === '.mp4' ? 'video/mp4' : 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Number(m[2]) : st.size - 1;
      if (start >= st.size) {
        res.writeHead(416, { 'content-range': 'bytes */' + st.size });
        return res.end();
      }
      res.writeHead(206, {
        'content-type': type, 'accept-ranges': 'bytes',
        'content-range': 'bytes ' + start + '-' + end + '/' + st.size,
        'content-length': end - start + 1,
      });
      return fs.createReadStream(full, { start, end }).pipe(res);
    }
  }
  res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes' });
  return fs.createReadStream(full).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || HOST));

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(PAGE);
  }

  if (url.pathname === '/api/meta') return sendJson(res, { funcs: FUNCS, models: MODELS });

  if (url.pathname === '/api/env') return sendJson(res, envInfo(url.searchParams.get('workdir')));
  if (url.pathname === '/api/list') return sendJson(res, listDir(url.searchParams.get('dir')));

  if (url.pathname === '/api/outputs') {
    const dir = url.searchParams.get('dir') || outputDirOf(url.searchParams.get('workdir') || HERE);
    return sendJson(res, listOutputs(dir));
  }

  if (url.pathname === '/api/file') {
    const root = url.searchParams.get('root') || outputDirOf(HERE);
    const full = safeResolve(root, url.searchParams.get('path') || '');
    if (!full) return sendJson(res, { error: '路径越界' }, 403);
    return sendFile(req, res, full);
  }

  if (url.pathname === '/api/delete' && req.method === 'POST') {
    const body = await readBody(req);
    const root = body.root || outputDirOf(HERE);
    const removed = [], failed = [];
    for (const p of body.paths || []) {
      const full = safeResolve(root, p);
      if (!full) { failed.push({ path: p, error: '路径越界' }); continue; }
      try { fs.unlinkSync(full); removed.push(p); }
      catch (e) { failed.push({ path: p, error: e.message }); }
    }
    return sendJson(res, { ok: failed.length === 0, removed, failed });
  }

  if (url.pathname === '/api/logs') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache', connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');
    res.write('data: ' + JSON.stringify({ type: 'hello', running: !!child, downloading: !!dlProc }) + '\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/api/run' && req.method === 'POST') {
    const b = await readBody(req);
    const r = startJob(b.func, b, false);
    return sendJson(res, r, r.ok ? 200 : 400);
  }

  if (url.pathname === '/api/estimate' && req.method === 'POST') {
    const b = await readBody(req);
    const r = startJob(b.func, b, true);
    return sendJson(res, r, r.ok ? 200 : 400);
  }

  if (url.pathname === '/api/stop' && req.method === 'POST') {
    const r = stopJob();
    return sendJson(res, r, r.ok ? 200 : 400);
  }

  if (url.pathname === '/api/download' && req.method === 'POST') {
    const b = await readBody(req);
    const r = startDownload(b.target, b.workdir);
    return sendJson(res, r, r.ok ? 200 : 400);
  }

  if (url.pathname === '/api/download-stop' && req.method === 'POST') {
    const r = stopDownload();
    return sendJson(res, r, r.ok ? 200 : 400);
  }

  if (url.pathname === '/api/config') {
    if (req.method === 'GET') {
      try { return sendJson(res, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); }
      catch { return sendJson(res, {}); }
    }
    const body = await readBody(req);
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(body, null, 2), 'utf8');
      return sendJson(res, { ok: true, file: CONFIG_FILE });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 500);
    }
  }

  return sendJson(res, { error: 'not found' }, 404);
});

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MiniMax-H3 工作台</title>
<style>
  :root{
    --bg:#f5f6f8; --card:#fff; --line:#e3e6ea; --text:#1c2024; --dim:#6b7280;
    --accent:#2563eb; --accent-2:#1d4ed8; --ok:#0f9d58; --warn:#b45309; --err:#dc2626;
    --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);
    font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  .app{max-width:1220px;margin:0 auto;padding:18px 20px 48px;display:flex;flex-direction:column;gap:14px}
  header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
  .brand{display:flex;align-items:baseline;gap:10px}
  .brand h1{margin:0;font-size:20px;letter-spacing:.3px}
  .brand .sub{color:var(--dim);font-size:13px}
  .badges{display:flex;gap:8px;flex-wrap:wrap}
  .badge{font-size:12px;padding:3px 9px;border-radius:999px;border:1px solid var(--line);background:#fff;color:var(--dim)}
  .badge.ok{color:var(--ok);border-color:#bfe3ce;background:#f0fbf4}
  .badge.warn{color:var(--warn);border-color:#f2ddba;background:#fffaf0}
  .tabs{display:flex;gap:6px;background:#fff;border:1px solid var(--line);border-radius:12px;padding:6px}
  .tab{flex:1;border:none;background:transparent;padding:10px 12px;border-radius:8px;cursor:pointer;
    font:inherit;color:var(--dim);display:flex;flex-direction:column;align-items:center;gap:2px}
  .tab .k{font-family:var(--mono);font-size:11px;letter-spacing:.6px;opacity:.7}
  .tab .n{font-size:14px;font-weight:500}
  .tab:hover{background:#f5f7fa}
  .tab.on,.tab.on:hover{background:var(--accent);color:#fff}
  .tab.on .k{opacity:.85}
  main{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  .col{display:flex;flex-direction:column;gap:14px;min-width:0}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;
    box-shadow:0 1px 2px rgba(16,24,40,.04)}
  .card h2{margin:0 0 10px;font-size:13px;font-weight:600;color:var(--dim);letter-spacing:.4px}
  .sec-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
  .sec-head h2{margin:0}
  .count{color:var(--dim);font-weight:400;font-size:12px;margin-left:6px}
  .field{display:block;margin-bottom:10px}
  .field>span{display:block;font-size:12.5px;color:var(--dim);margin-bottom:4px}
  .row{display:flex;gap:8px;align-items:center}
  .row input{flex:1 1 auto;min-width:0}
  .row select{flex:0 0 auto;width:auto;min-width:136px}
  .row button{flex:0 0 auto;white-space:nowrap}
  input,select,textarea{width:100%;font:inherit;color:inherit;background:#fff;
    border:1px solid var(--line);border-radius:8px;padding:7px 10px;outline:none}
  input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
  textarea{resize:vertical}
  input[spellcheck=false],textarea[spellcheck=false]{font-family:var(--mono);font-size:12.5px}
  button{font:inherit;border:1px solid var(--line);background:#fff;color:var(--text);
    border-radius:8px;padding:7px 14px;cursor:pointer;transition:.15s}
  button:hover:not(:disabled){border-color:#c9ced6;background:#fafbfc}
  button:disabled{opacity:.45;cursor:not-allowed}
  button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
  button.primary:hover:not(:disabled){background:var(--accent-2)}
  button.ghost{color:var(--dim)}
  button.danger{color:var(--err);border-color:#f3c7c7}
  .hint{margin:2px 0 10px;font-size:12px;color:var(--dim)}
  .hint.err{color:var(--err)}
  .grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  pre{margin:0;font-family:var(--mono);font-size:12.5px;white-space:pre-wrap;
    overflow-wrap:anywhere;word-break:normal}
  #preview{background:#f8f9fb;border:1px solid var(--line);border-radius:8px;padding:10px;
    color:#334155;max-height:170px;overflow:auto}
  .runbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
  .status{margin-left:auto;font-size:12.5px;color:var(--dim)}
  .status.run{color:var(--accent)}
  .status.err{color:var(--err)}
  .progress{height:6px;background:#eceff3;border-radius:999px;overflow:hidden}
  .progress>div{height:100%;width:0;background:var(--accent);border-radius:999px;transition:width .25s}
  .log{background:#0f172a;color:#d7e0ea;border-radius:8px;padding:12px;
    overflow:auto;max-height:300px;min-height:120px;line-height:1.5}
  .log .errline{color:#fca5a5}
  .log .sysline{color:#7dd3fc}
  .log .dlline{color:#a7f3d0}
  .log:empty::before{content:'等待任务…';color:#64748b}
  .mhead{display:flex;align-items:center;gap:8px;margin-bottom:6px}
  .mhead strong{font-size:14px}
  dl.kv{display:grid;grid-template-columns:52px 1fr;gap:3px 10px;margin:8px 0 10px;font-size:12.5px}
  dl.kv dt{color:var(--dim)}
  dl.kv dd{margin:0;font-family:var(--mono);font-size:12px;overflow-wrap:anywhere}
  .grid-out{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px}
  .empty{color:var(--dim);font-size:13px;padding:18px;text-align:center;border:1px dashed var(--line);border-radius:10px}
  .outcard{border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff;position:relative}
  .outcard .thumb{height:120px;background:#0f172a;display:flex;align-items:center;justify-content:center;overflow:hidden}
  .outcard .thumb img,.outcard .thumb video{width:100%;height:100%;object-fit:cover;display:block}
  .outcard .meta{padding:7px 9px;font-size:12px}
  .outcard .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono);font-size:11.5px}
  .outcard .sub{color:var(--dim);font-size:11px;margin-top:2px;display:flex;justify-content:space-between}
  .outcard .acts{display:flex;gap:6px;padding:0 9px 8px}
  .outcard .acts button{flex:1;padding:4px 0;font-size:12px}
  .outcard .tag{position:absolute;top:8px;left:8px;background:rgba(15,23,42,.72);color:#fff;
    font-size:11px;padding:2px 7px;border-radius:999px;font-family:var(--mono)}
  dialog{border:none;border-radius:12px;padding:0;box-shadow:0 20px 50px rgba(15,23,42,.25)}
  dialog::backdrop{background:rgba(15,23,42,.45)}
  #viewer{width:min(1040px,94vw);background:#0b1220}
  #viewer .vhead{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;color:#cbd5e1}
  #viewer .vbody{padding:0 14px 14px;display:flex;justify-content:center;background:#0b1220}
  #viewer img,#viewer video{max-width:100%;max-height:76vh;border-radius:8px}
  #viewer .vname{font-family:var(--mono);font-size:12px;color:#94a3b8}
  #viewer .vhead button{background:transparent;border-color:#334155;color:#cbd5e1}
  #browser{width:min(680px,92vw)}
  .bhead{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line)}
  .bpath{display:flex;gap:8px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--line);
    font-family:var(--mono);font-size:12.5px;color:var(--dim);word-break:break-all}
  .blist{max-height:52vh;overflow:auto;padding:6px 8px}
  .bitem{display:flex;gap:10px;align-items:center;padding:6px 10px;border-radius:6px;cursor:pointer;font-size:13px}
  .bitem:hover{background:#f1f5f9}
  .bitem .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .bitem .sz{color:var(--dim);font-size:12px;font-variant-numeric:tabular-nums}
  .bitem.dir .nm{font-weight:500}
  @media (max-width:900px){ main{grid-template-columns:1fr} }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand">
      <h1>MiniMax-H3</h1>
      <span class="sub">工作台 · 文生图 / 图生图 / 文生视频 / 图生视频</span>
    </div>
    <div class="badges" id="badges"></div>
  </header>

  <nav class="tabs" id="tabs"></nav>

  <main>
    <section class="col">
      <div class="card">
        <h2>参数</h2>
        <p class="hint" id="funcHint"></p>
        <label class="field"><span>提示词</span><textarea id="prompt" rows="4"></textarea></label>

        <label class="field cond" data-when="needimg">
          <span>输入图片（每行一个，最多 10 张；提示词里用 &lt;Picture 1&gt; 指代）</span>
          <textarea id="refs" rows="3" spellcheck="false"></textarea>
        </label>
        <div class="row cond" data-when="needimg" style="margin-bottom:10px">
          <button class="ghost" id="pickRefs">浏览添加</button>
          <button class="ghost" id="clearRefs">清空</button>
        </div>

        <label class="field"><span>尺寸 -s</span>
          <div class="row">
            <input id="size" spellcheck="false" placeholder="宽,高，例如 1024,1024">
            <select id="sizePreset" title="常用分辨率"></select>
          </div>
        </label>
        <div class="grid2 cond" data-when="image">
          <label class="field"><span>步数 -l</span><input id="steps" value="6"></label>
          <label class="field"><span>批次 -b</span><input id="batch" value="1"></label>
        </div>
        <label class="field cond" data-when="video"><span>帧数 -f</span><input id="frames" value="124"></label>

        <label class="field cond" data-when="video"><span>LoRA</span>
          <div class="row"><input id="lora" spellcheck="false" placeholder="可留空"><button class="ghost" id="pickLora">浏览</button></div>
        </label>

        <label class="field"><span>输出文件 -o</span>
          <div class="row"><input id="output" spellcheck="false"><button class="ghost" id="newName">换名</button></div>
        </label>

        <label class="field"><span>额外参数</span>
          <input id="extra" spellcheck="false" placeholder="--ram-budget 8192 --vram-budget 8192 --rough-mode 0">
        </label>
      </div>
    </section>

    <section class="col">
      <div class="card">
        <h2>所需模型</h2>
        <div id="modelBody"></div>
      </div>
      <div class="card">
        <h2>将要执行的命令</h2>
        <pre id="preview"></pre>
      </div>
    </section>
  </main>

  <section class="card">
    <div class="runbar">
      <button class="primary" id="run">生成</button>
      <button id="estimate" class="cond" data-when="video">估算内存</button>
      <button id="stop" disabled>停止</button>
      <button class="ghost" id="save">保存配置</button>
      <span class="status" id="status">就绪</span>
    </div>
    <div class="progress"><div id="bar"></div></div>
  </section>

  <section class="card">
    <h2>运行日志</h2>
    <pre class="log" id="log"></pre>
  </section>

  <section class="card">
    <div class="sec-head">
      <h2>输出资源<span class="count" id="outCount"></span></h2>
      <div class="row">
        <button class="ghost" id="outRefresh">刷新</button>
      </div>
    </div>
    <div class="grid-out" id="outputs"></div>
  </section>
</div>

<dialog id="viewer">
  <div class="vhead">
    <span class="vname" id="vname">—</span>
    <button class="ghost" id="vclose">关闭</button>
  </div>
  <div class="vbody" id="vbody"></div>
</dialog>

<dialog id="browser">
  <div class="bhead"><strong id="btitle">选择文件</strong><button class="ghost" id="bclose">关闭</button></div>
  <div class="bpath"><button class="ghost" id="bup">↑ 上级</button><span id="bcur">—</span></div>
  <div class="blist" id="blist"></div>
</dialog>

<script>
(function(){
  var $ = function(id){ return document.getElementById(id); };
  var S = { func:'t2i', workdir:'', env:null, meta:null, running:false, downloading:false, dlModel:null };

  function esc(s){
    return String(s).replace(/[&<>"']/g, function(c){
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
    });
  }
  function exeName(base){ return /win/i.test(navigator.platform) ? base + '.exe' : base; }
  function joinPath(dir, name){
    var sep = /\\\\/.test(dir) ? '\\\\' : '/';
    return String(dir || '.').replace(/[\\\\/]+$/, '') + sep + name;
  }
  function stamp(){
    var d = new Date(), p = function(n){ return (n < 10 ? '0' : '') + n; };
    return '' + d.getFullYear() + p(d.getMonth()+1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  function fmtSize(n){
    if (!n) return '0 B';
    var u = ['B','KB','MB','GB','TB'], i = 0;
    while (n >= 1024 && i < u.length - 1){ n /= 1024; i++; }
    return (i ? n.toFixed(1) : n) + ' ' + u[i];
  }
  function fmtTime(ms){
    var d = new Date(ms), p = function(n){ return (n < 10 ? '0' : '') + n; };
    return p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function splitArgs(s){
    var out = [], cur = '', q = null, has = false;
    s = String(s || '');
    for (var i = 0; i < s.length; i++){
      var ch = s[i];
      if (q){ if (ch === q) q = null; else cur += ch; has = true; }
      else if (ch === '"' || ch === "'"){ q = ch; has = true; }
      else if (/\\s/.test(ch)){ if (has){ out.push(cur); cur = ''; has = false; } }
      else { cur += ch; has = true; }
    }
    if (has) out.push(cur);
    return out;
  }
  function quote(s){
    s = String(s);
    return /[\\s"']/.test(s) ? '"' + s.replace(/"/g, '\\\\"') + '"' : s;
  }

  // ---------- 参数收集与命令拼装（与后端规则一致） ----------
  function collect(){
    var refs = $('refs').value.split('\\n').map(function(x){ return x.trim(); }).filter(Boolean);
    return {
      workdir: S.workdir, func: S.func,
      prompt: $('prompt').value,
      refs: refs,
      size: $('size').value.trim(),
      steps: $('steps').value.trim(),
      batch: $('batch').value.trim(),
      frames: $('frames').value.trim(),
      lora: $('lora').value.trim(),
      output: $('output').value.trim(),
      extra: $('extra').value.trim()
    };
  }

  function buildArgs(func, p){
    var f = S.meta.funcs[func], a = [];
    if (f.kind === 'image'){
      if (p.prompt && p.prompt.trim()) a.push('-p', p.prompt.trim());
      for (var i = 0; i < p.refs.length; i++) a.push('-i', p.refs[i]);
      if (p.size) a.push('-s', p.size);
      if (p.steps) a.push('-l', p.steps);
      if (p.batch && p.batch !== '1') a.push('-b', p.batch);
      if (p.output) a.push('-o', p.output);
    } else {
      if (func === 'i2v') a.push('-t', 'fl2va');
      if (p.prompt && p.prompt.trim()) a.push('-p', p.prompt.trim());
      for (var j = 0; j < p.refs.length; j++) a.push('-i', p.refs[j]);
      if (p.size) a.push('-s', p.size);
      if (p.frames) a.push('-f', p.frames);
      if (p.lora) a.push('--lora', p.lora);
      if (p.output) a.push('-o', p.output);
    }
    if (p.extra) a = a.concat(splitArgs(p.extra));
    return a;
  }

  function refreshPreview(){
    if (!S.meta) return;
    var f = S.meta.funcs[S.func];
    var exe = joinPath(S.workdir, exeName(f.exe));
    var line = [exe].concat(buildArgs(S.func, collect())).map(quote).join(' ');
    $('preview').textContent = line;
  }

  // ---------- 功能切换 ----------
  function renderTabs(){
    var box = $('tabs');
    box.innerHTML = '';
    Object.keys(S.meta.funcs).forEach(function(key){
      var f = S.meta.funcs[key];
      var b = document.createElement('button');
      b.className = 'tab' + (key === S.func ? ' on' : '');
      b.innerHTML = '<span class="k">' + esc(f.short) + '</span><span class="n">' + esc(f.label) + '</span>';
      b.addEventListener('click', function(){ switchFunc(key); });
      box.appendChild(b);
    });
  }

  var PRESETS = {
    image: ['1024,1024', '1536,864', '864,1536', '2048,2048', '2560,1440', '4096,4096'],
    video: ['384,256', '640,352', '832,480', '1280,736', '1920,1088']
  };

  function renderSizePresets(kind){
    var sel = $('sizePreset');
    sel.innerHTML = '';
    var head = document.createElement('option');
    head.value = ''; head.textContent = '常用分辨率';
    sel.appendChild(head);
    (PRESETS[kind] || []).forEach(function(v){
      var o = document.createElement('option');
      o.value = v;
      o.textContent = v.replace(',', ' × ');
      sel.appendChild(o);
    });
    sel.value = '';
  }

  function applyVisibility(){
    var f = S.meta.funcs[S.func];
    var need = f.needImage ? '1' : '0';
    Array.prototype.forEach.call(document.querySelectorAll('.cond'), function(el){
      var when = el.getAttribute('data-when');
      var show = false;
      if (when === 'image') show = f.kind === 'image';
      else if (when === 'video') show = f.kind === 'video';
      else if (when === 'needimg') show = need === '1';
      el.style.display = show ? '' : 'none';
    });
  }

  function switchFunc(key){
    S.func = key;
    var f = S.meta.funcs[key];
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function(el, i){
      el.className = 'tab' + (Object.keys(S.meta.funcs)[i] === key ? ' on' : '');
    });
    $('funcHint').textContent = f.hint;
    if (f.kind === 'image'){
      $('size').value = key === 'i2i' ? '1024,1024' : '1024,1024';
      $('output').value = key + '_' + stamp() + '.png';
    } else {
      $('size').value = '832,480';
      $('output').value = key + '_' + stamp() + '.webm';
    }
    renderSizePresets(f.kind);
    applyVisibility();
    renderModelCard();
    refreshPreview();
  }

  // ---------- 环境与模型卡 ----------
  function refreshEnv(){
    return fetch('/api/env?workdir=' + encodeURIComponent(S.workdir))
      .then(function(r){ return r.json(); })
      .then(function(e){
        S.env = e;
        S.workdir = e.cwd;
        var b = $('badges');
        b.innerHTML = '';
        var f = S.meta.funcs[S.func];
        var exeOk = e.funcs[S.func] && e.funcs[S.func].exeExists;
        var m = e.models[f.model];
        [
          { text: exeOk ? (f.exe + ' 就绪') : ('缺 ' + f.exe), cls: exeOk ? 'ok' : 'warn' },
          { text: m.ready ? (f.model === 'image' ? '图像模型已下载' : '视频模型已下载') : '模型未就绪', cls: m.ready ? 'ok' : 'warn' },
          { text: 'Node ' + e.node, cls: '' }
        ].forEach(function(it){
          var s = document.createElement('span');
          s.className = 'badge ' + it.cls;
          s.textContent = it.text;
          b.appendChild(s);
        });
        renderModelCard();
      })
      .catch(function(){});
  }

  function renderModelCard(){
    if (!S.env || !S.meta) return;
    var f = S.meta.funcs[S.func];
    var m = S.env.models[f.model];
    var html = '';
    html += '<div class="mhead"><strong>' + esc(m.label) + '</strong>';
    var sizeLabel = m.bytes > 0 ? fmtSize(m.bytes) : (m.count + ' 个文件');
    html += '<span class="badge ' + (m.ready ? 'ok' : 'warn') + '">' +
      (m.ready ? ('已下载 ' + sizeLabel) : '未下载') + '</span></div>';
    html += '<p class="hint">' + esc(m.note) + '</p>';
    html += '<dl class="kv">';
    html += '<dt>仓库</dt><dd>' + esc(m.repo) + '</dd>';
    html += '<dt>目录</dt><dd>' + esc(m.dir) + '</dd>';
    html += '<dt>体积</dt><dd>' + esc(m.sizeText) + '</dd>';
    html += '</dl>';
    html += '<div class="row">';
    html += '<button class="primary" id="dlBtn">' + (m.ready ? '重新校验/续传' : '开始下载') + '</button>';
    html += '<button class="ghost" id="dlCopy">复制命令</button>';
    html += '<button class="ghost" id="dlStop" disabled>停止下载</button>';
    html += '</div>';
    html += '<div class="progress" style="margin-top:10px"><div id="dlbar"></div></div>';
    $('modelBody').innerHTML = html;

    $('dlBtn').addEventListener('click', function(){ startDownload(f.model); });
    $('dlCopy').addEventListener('click', function(){
      var cmd = 'hf download ' + m.repo + ' --local-dir "' + m.dir + '"';
      navigator.clipboard.writeText(cmd).then(function(){
        setStatus('下载命令已复制到剪贴板');
      }).catch(function(){
        setStatus('复制失败，命令：' + cmd, 'err');
      });
    });
    $('dlStop').addEventListener('click', function(){
      fetch('/api/download-stop', { method:'POST' }).then(function(r){ return r.json(); })
        .then(function(r){ if (!r.ok) setStatus(r.error, 'err'); });
    });
    if (S.downloading) $('dlStop').disabled = false;
  }

  function startDownload(target){
    var f = S.meta.funcs[S.func];
    setStatus('正在准备下载…');
    fetch('/api/download', {
      method:'POST', headers:{ 'content-type':'application/json' },
      body: JSON.stringify({ target: target, workdir: S.workdir })
    }).then(function(r){ return r.json(); }).then(function(r){
      if (!r.ok){
        setStatus(r.error, 'err');
        appendLog('[下载] ' + r.error, 'errline');
      }
    }).catch(function(e){ setStatus('请求失败：' + e.message, 'err'); });
  }

  // ---------- 状态与日志 ----------
  function setStatus(text, cls){
    var el = $('status');
    el.textContent = text;
    el.className = 'status' + (cls ? ' ' + cls : '');
  }
  function setRunning(on){
    S.running = on;
    $('run').disabled = on;
    $('estimate').disabled = on;
    $('stop').disabled = !on;
  }
  function appendLog(line, cls){
    var box = $('log');
    var div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = line;
    box.appendChild(div);
    while (box.childNodes.length > 2000) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }
  function updateProgress(line){
    var m = /(\\d{1,3})\\s*%/.exec(line);
    if (m) $('bar').style.width = Math.min(100, parseInt(m[1], 10)) + '%';
  }

  // ---------- 输出资源 ----------
  function renderOutputs(data){
    var box = $('outputs');
    box.innerHTML = '';
    if (data.error){ box.innerHTML = '<div class="empty">' + esc(data.error) + '</div>'; return; }
    var items = data.items || [];
    $('outCount').textContent = items.length ? '（' + items.length + ' 个 · ' + fmtSize(items.reduce(function(a,b){ return a + b.size; }, 0)) + '）' : '';
    if (!items.length){
      box.innerHTML = '<div class="empty">还没有输出文件。生成完成后会自动出现在这里。</div>';
      return;
    }
    items.forEach(function(it){
      var card = document.createElement('div');
      card.className = 'outcard';
      var url = '/api/file?root=' + encodeURIComponent(data.dir) + '&path=' + encodeURIComponent(it.path);
      var thumb = '';
      if (it.kind === 'image') thumb = '<img loading="lazy" src="' + url + '" alt="">';
      else if (it.kind === 'video') thumb = '<video preload="metadata" muted src="' + url + '#t=0.5"></video>';
      else thumb = '<span style="color:#64748b;font-size:12px">' + esc(it.name.split('.').pop().toUpperCase()) + '</span>';
      var ext = (it.name.split('.').pop() || '').toUpperCase();
      card.innerHTML =
        '<div class="thumb">' + thumb + '</div>' +
        '<span class="tag">' + esc(ext) + '</span>' +
        '<div class="meta"><div class="nm" title="' + esc(it.name) + '">' + esc(it.name) + '</div>' +
        '<div class="sub"><span>' + fmtSize(it.size) + '</span><span>' + fmtTime(it.mtime) + '</span></div></div>' +
        '<div class="acts"><button data-act="view">预览</button><button data-act="del" class="danger">删除</button></div>';
      card.querySelector('[data-act=view]').addEventListener('click', function(){ openViewer(it, url); });
      card.querySelector('[data-act=del]').addEventListener('click', function(){ removeOutput(it, data.dir); });
      box.appendChild(card);
    });
  }

  function loadOutputs(){
    if (!S.env) return;
    fetch('/api/outputs?dir=' + encodeURIComponent(S.env.outputs))
      .then(function(r){ return r.json(); })
      .then(renderOutputs)
      .catch(function(e){
        $('outputs').innerHTML = '<div class="empty">读取失败：' + esc(e.message) + '</div>';
      });
  }

  function removeOutput(it, root){
    if (!window.confirm('确定删除 ' + it.name + ' ？此操作不可恢复。')) return;
    fetch('/api/delete', {
      method:'POST', headers:{ 'content-type':'application/json' },
      body: JSON.stringify({ root: root, paths: [it.path] })
    }).then(function(r){ return r.json(); }).then(function(r){
      if (r.ok){ setStatus('已删除 ' + it.name); loadOutputs(); }
      else setStatus('删除失败：' + (r.failed[0] && r.failed[0].error || '未知'), 'err');
    });
  }

  function openViewer(it, url){
    $('vname').textContent = it.name + ' · ' + fmtSize(it.size);
    var body = $('vbody');
    body.innerHTML = '';
    var el;
    if (it.kind === 'image'){ el = document.createElement('img'); el.src = url; }
    else if (it.kind === 'video'){ el = document.createElement('video'); el.src = url; el.controls = true; el.autoplay = true; }
    else { el = document.createElement('div'); el.style.color = '#94a3b8'; el.textContent = '该格式无法在浏览器内预览，请用本地播放器打开。'; }
    body.appendChild(el);
    var d = $('viewer');
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  }

  // ---------- 事件绑定 ----------
  ['prompt','refs','size','steps','batch','frames','lora','output','extra'].forEach(function(id){
    var el = $(id);
    el.addEventListener('input', refreshPreview);
    el.addEventListener('change', refreshPreview);
  });

  $('run').addEventListener('click', function(){ submit('/api/run'); });
  $('estimate').addEventListener('click', function(){ submit('/api/estimate'); });
  $('stop').addEventListener('click', function(){
    setStatus('正在停止…');
    fetch('/api/stop', { method:'POST' }).then(function(r){ return r.json(); })
      .then(function(r){ if (!r.ok) setStatus(r.error, 'err'); });
  });
  $('save').addEventListener('click', function(){
    var p = collect();
    fetch('/api/config', {
      method:'POST', headers:{ 'content-type':'application/json' }, body: JSON.stringify(p)
    }).then(function(r){ return r.json(); }).then(function(r){
      setStatus(r.ok ? '配置已保存' : ('保存失败：' + r.error), r.ok ? '' : 'err');
    });
  });
  $('newName').addEventListener('click', function(){
    var f = S.meta.funcs[S.func];
    $('output').value = S.func + '_' + stamp() + (f.kind === 'image' ? '.png' : '.webm');
    refreshPreview();
  });
  $('pickRefs').addEventListener('click', function(){ openBrowser('refs'); });
  $('pickLora').addEventListener('click', function(){ openBrowser('lora'); });
  $('clearRefs').addEventListener('click', function(){ $('refs').value = ''; refreshPreview(); });
  $('sizePreset').addEventListener('change', function(){
    if (this.value){ $('size').value = this.value; refreshPreview(); }
    this.value = '';
  });
  $('outRefresh').addEventListener('click', loadOutputs);
  $('vclose').addEventListener('click', function(){
    var d = $('viewer');
    var v = d.querySelector('video');
    if (v) v.pause();
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
  });

  function submit(url){
    var p = collect();
    var f = S.meta.funcs[S.func];
    if (f.needImage && p.refs.length === 0){
      setStatus(f.label + ' 需要先添加输入图片', 'err');
      return;
    }
    if (!p.prompt.trim() && !p.refs.length){
      setStatus('提示词和输入图片至少要有一个', 'err');
      return;
    }
    $('bar').style.width = '0';
    fetch(url, {
      method:'POST', headers:{ 'content-type':'application/json' }, body: JSON.stringify(p)
    }).then(function(r){ return r.json(); }).then(function(r){
      if (!r.ok){
        setStatus(r.error || '启动失败', 'err');
        appendLog('[错误] ' + (r.error || '启动失败'), 'errline');
      }
    }).catch(function(e){ setStatus('请求失败：' + e.message, 'err'); });
  }

  // ---------- 日志流 ----------
  var es = new EventSource('/api/logs');
  es.onmessage = function(ev){
    var msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type === 'hello'){
      if (msg.running){ setRunning(true); setStatus('检测到已有任务在运行', 'run'); }
      if (msg.downloading){
        S.downloading = true;
        var b = $('dlStop'); if (b) b.disabled = false;
        setStatus('检测到模型下载正在进行', 'run');
      }
      return;
    }
    if (msg.type === 'start'){
      $('log').textContent = '';
      setRunning(true);
      setStatus(msg.estimate ? '运行中（估算内存）' : '运行中', 'run');
      appendLog('$ ' + msg.cmd.map(quote).join(' '), 'sysline');
      return;
    }
    if (msg.type === 'log'){
      appendLog(msg.line);
      updateProgress(msg.line);
      return;
    }
    if (msg.type === 'exit'){
      setRunning(false);
      var okExit = msg.code === 0;
      setStatus(okExit ? '完成' : ('异常退出（退出码 ' + msg.code + '）'), okExit ? '' : 'err');
      appendLog('[进程结束，退出码 ' + msg.code + (msg.signal ? '，信号 ' + msg.signal : '') + ']', 'sysline');
      if (okExit){ $('bar').style.width = '100%'; setTimeout(loadOutputs, 600); }
      return;
    }
    if (msg.type === 'dl-start'){
      $('log').textContent = '';
      S.downloading = true;
      S.dlModel = msg.model;
      setStatus('正在下载 ' + msg.repo, 'run');
      appendLog('$ hf download ' + msg.repo + ' --local-dir ' + msg.dir, 'sysline');
      var sb = $('dlStop'); if (sb) sb.disabled = false;
      return;
    }
    if (msg.type === 'dl-log'){
      appendLog(msg.line, 'dlline');
      var m = /(\\d{1,3})\\s*%/.exec(msg.line);
      if (m){ var bar = $('dlbar'); if (bar) bar.style.width = Math.min(100, parseInt(m[1], 10)) + '%'; }
      return;
    }
    if (msg.type === 'dl-exit'){
      S.downloading = false;
      setStatus(msg.code === 0 ? '模型下载完成' : ('下载中断（退出码 ' + msg.code + '）'), msg.code === 0 ? '' : 'err');
      appendLog('[下载进程结束，退出码 ' + msg.code + ']', 'sysline');
      var sb2 = $('dlStop'); if (sb2) sb2.disabled = true;
      refreshEnv().then(loadOutputs);
    }
  };

  // ---------- 目录浏览器 ----------
  var dlg = $('browser');
  var B = { mode: 'refs', cur: '', parent: null };
  function openBrowser(mode){
    B.mode = mode;
    $('btitle').textContent = mode === 'lora' ? '选择 LoRA 权重' : '选择输入图片';
    loadDir(S.workdir || '.');
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }
  function closeBrowser(){
    if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
  }
  function loadDir(dir){
    fetch('/api/list?dir=' + encodeURIComponent(dir))
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (d.error){ $('blist').textContent = d.error; return; }
        B.cur = d.dir; B.parent = d.parent;
        $('bcur').textContent = d.dir;
        var box = $('blist');
        box.innerHTML = '';
        d.items.forEach(function(it){
          var row = document.createElement('div');
          row.className = 'bitem' + (it.dir ? ' dir' : '');
          row.innerHTML = '<span>' + (it.dir ? '📁' : '🖼️') + '</span><span class="nm">' + esc(it.name) +
            '</span><span class="sz">' + (it.dir ? '' : fmtSize(it.size)) + '</span>';
          row.addEventListener('click', function(){
            var full = joinPath(B.cur, it.name);
            if (it.dir){ loadDir(full); return; }
            if (B.mode === 'lora'){ $('lora').value = full; closeBrowser(); refreshPreview(); return; }
            var ta = $('refs');
            ta.value = (ta.value.trim() ? ta.value.replace(/\\s+$/, '') + '\\n' : '') + full;
            refreshPreview();
          });
          box.appendChild(row);
        });
      })
      .catch(function(e){ $('blist').textContent = '读取失败：' + e.message; });
  }
  $('bup').addEventListener('click', function(){ if (B.parent) loadDir(B.parent); });
  $('bclose').addEventListener('click', closeBrowser);

  // ---------- 初始化 ----------
  fetch('/api/meta')
    .then(function(r){ return r.json(); })
    .then(function(meta){
      S.meta = meta;
      renderTabs();
      switchFunc('t2i');
      return fetch('/api/env');
    })
    .then(function(r){ return r.json(); })
    .then(function(e){
      S.workdir = e.cwd;
      S.env = e;
      return refreshEnv();
    })
    .then(function(){
      return fetch('/api/config');
    })
    .then(function(r){ return r.json(); })
    .then(function(c){
      if (c.func && S.meta.funcs[c.func]) switchFunc(c.func);
      ['prompt','size','steps','batch','frames','lora','output','extra'].forEach(function(k){
        if (c[k] !== undefined && c[k] !== '') $(k).value = c[k];
      });
      if (Array.isArray(c.refs)) $('refs').value = c.refs.join('\\n');
      refreshPreview();
      loadOutputs();
    })
    .catch(function(e){
      setStatus('初始化失败：' + e.message, 'err');
    });
})();
</script>
</body>
</html>`;

function openBrowser(url) {
  try {
    if (IS_WIN) spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true }).unref();
    else spawn('xdg-open', [url], { detached: true }).unref();
  } catch { /* 打不开就让用户手动访问 */ }
}

process.on('SIGINT', () => {
  if (child) killTree(child.pid, 'SIGTERM');
  if (dlProc) killTree(dlProc.pid, 'SIGTERM');
  process.exit(0);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('端口 ' + PORT + ' 已被占用，可用 PORT=8421 node h3_studio.mjs 换一个。');
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  const url = 'http://' + HOST + ':' + PORT + '/';
  console.log('MiniMax-H3 工作台已启动: ' + url);
  console.log('工作目录: ' + HERE);
  for (const key of Object.keys(FUNCS)) {
    const f = FUNCS[key];
    const exe = path.join(HERE, exeName(f.exe));
    console.log('  ' + f.label + ' -> ' + path.basename(exe) + (fs.existsSync(exe) ? ' 已找到' : ' 未找到'));
  }
  console.log('按 Ctrl+C 退出。');
  if (!NO_OPEN) openBrowser(url);
});
