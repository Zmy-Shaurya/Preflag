// usage: node capture.cjs stills 0.5,2,4.5   |   node capture.cjs video   (pipes PNG frames into ffmpeg)
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const dir = __dirname, FPS = 30;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FFMPEG = process.env.LOCALAPPDATA + '/Microsoft/WinGet/Packages/Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe/ffmpeg-9.0.2-full_build/bin/ffmpeg.exe';
const [mode, arg] = process.argv.slice(2);
const port = 9333 + Math.floor(Math.random() * 500);

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--hide-scrollbars', '--force-device-scale-factor=1',
    '--window-size=1920,1080', '--allow-file-access-from-files', '--disable-gpu', `--user-data-dir=${path.join(dir, 'profile')}`, 'about:blank'], { stdio: 'ignore' });
  let targets;
  for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (targets.find(t => t.type === 'page')) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
  const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: 'file:///' + path.join(dir, (process.env.PAGE||'video.html')).replace(/\\/g, '/') });
  for (let i = 0; i < 100 && !(await ev('window.READY===true')); i++) await new Promise(r => setTimeout(r, 100));
  const shot = async t => { await ev(`window.RENDER(${t})`); const r = await send('Page.captureScreenshot', { format: 'png' }); return Buffer.from(r.result.data, 'base64'); };

  if (mode === 'stills') {
    for (const t of arg.split(',').map(Number)) fs.writeFileSync(path.join(dir, 'stills', `t${t.toFixed(2)}.png`), await shot(t));
  } else {
    fs.writeFileSync(path.join(dir, (process.env.CUES||'cues.json')), JSON.stringify(await ev('CUES'), null, 1));
    const END = await ev('window.END'), N = Math.round(END * FPS);
    const ff = spawn(FFMPEG, ['-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '14', '-preset', 'slow', path.join(dir, (process.env.OUT||'silent.mp4'))], { stdio: ['pipe', 'ignore', 'inherit'] });
    for (let f = 0; f < N; f++) { if (!ff.stdin.write(await shot(f / FPS))) await new Promise(r => ff.stdin.once('drain', r)); }
    ff.stdin.end(); await new Promise(r => ff.on('close', r));
    console.log('frames', N);
  }
  ws.close(); chrome.kill();
  process.exit(0);
})();
