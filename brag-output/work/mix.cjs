const { spawnSync } = require('child_process');
const fs = require('fs'), path = require('path');
const dir = __dirname, out = path.join(dir, '..');
const FF = process.env.LOCALAPPDATA + '/Microsoft/WinGet/Packages/Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe/ffmpeg-9.0.2-full_build/bin/ffmpeg.exe';
const SKILL = 'C:/Users/Lenovo/.claude/plugins/cache/brag/brag/0.5.0/skills/brag/assets';
const END = 21.84;
const cues = JSON.parse(fs.readFileSync(path.join(dir, 'cues.json'), 'utf8'));
let k = 0;
const inputs = ['-i', `${SKILL}/music/happy-beats-business-moves-vol-12-by-ende-dot-app.mp3`];
const f = [`[0:a]atrim=0:${END},asetpts=PTS-STARTPTS,volume=0.30,afade=t=in:d=0.5,afade=t=out:st=${END - 1.3}:d=1.3[m]`];
const labels = ['[m]'];
cues.forEach((c, i) => {
  const file = c.file === 'KEY' ? `${SKILL}/sfx/keyboard/keypress-${String(1 + (k++ * 7) % 32).padStart(3, '0')}.wav` : `${SKILL}/sfx/${c.file}`;
  inputs.push('-i', file);
  const ms = Math.round(c.t * 1000);
  // soften: low-pass, mono->stereo, tiny fade-out so nothing clicks
  f.push(`[${i + 1}:a]lowpass=f=8500,aformat=channel_layouts=stereo,volume=${(c.vol * 0.8).toFixed(2)},adelay=${ms}|${ms}[s${i}]`);
  labels.push(`[s${i}]`);
});
f.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0:duration=first,alimiter=limit=0.9[a]`);
const r = spawnSync(FF, ['-y', ...inputs, '-filter_complex', f.join(';'), '-map', '[a]', '-t', String(END), path.join(dir, 'mix.wav')], { stdio: 'inherit' });
process.exit(r.status);
