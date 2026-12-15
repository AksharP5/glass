// Generate realistic JPEG frames using headless Chrome canvas encoding (q85),
// mirroring example/server.js screencast settings. Output: bench/corpus/<name>.json
// (frames as base64) + manifest sizes. Run: node bench/gen-corpus.mjs
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const exe = process.env.CHROMIUM || undefined; // playwright default when unset
const browser = await chromium.launch({ executablePath: exe, args: ["--mute-audio", "--force-device-scale-factor=1"] });
const corpus = {};
try {
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

await page.setContent(`<canvas id=c width=1100 height=720></canvas><script>
const c = document.getElementById('c'), x = c.getContext('2d');
function textPage(typed, scrollY, accent) {
  x.fillStyle = '#f7f5f0'; x.fillRect(0,0,1100,720);
  x.fillStyle = accent || '#1d4ed8'; x.fillRect(0,0,1100,64);
  x.fillStyle = '#fff'; x.font = 'bold 26px system-ui'; x.fillText('Glass — release notes', 24, 42);
  x.fillStyle = '#e8e6df'; x.fillRect(0,64,220,656);
  x.fillStyle = '#334155'; x.font = '16px system-ui';
  for (let i=0;i<28;i++) x.fillText('Sidebar item ' + i, 16, 100 + i*22 - (scrollY%22));
  x.font = '19px system-ui'; x.fillStyle = '#111827';
  const lines = [];
  for (let i=0;i<60;i++) lines.push('Line ' + i + ': the quick brown fox jumps over the lazy dog, packing my box with five dozen liquor jugs. ' + (i*7919 % 997));
  lines[10] = 'Note: ' + typed;
  for (let i=0;i<31;i++) {
    const y = 110 + i*20 - scrollY;
    if (y < 64 || y > 720) continue;
    x.fillText(lines[i], 250, y);
  }
  x.fillStyle = '#111827'; x.strokeStyle = '#111827';
  x.beginPath(); x.rect(250, 110+10*20-scrollY, 700, 24); x.stroke();
}
function chartPage(t) {
  x.fillStyle = '#0f172a'; x.fillRect(0,0,1100,720);
  for (let i=0;i<40;i++) {
    const h = 80 + 220*Math.abs(Math.sin(i*0.7 + t*0.004)) + 60*Math.sin(i*1.7 - t*0.01);
    x.fillStyle = 'hsl(' + (200+i*4) + ',80%,60%)';
    x.fillRect(30+i*26, 600-h, 18, h);
  }
  x.fillStyle = '#020617'; x.beginPath(); x.arc(200 + 700*((t%4000)/4000), 120, 46, 0, 7); x.fill();
  x.fillStyle = '#facc15'; x.beginPath(); x.arc(200 + 700*((t%4000)/4000), 120, 30, 0, 7); x.fill();
  x.fillStyle = '#e2e8f0'; x.font = '20px system-ui'; x.fillText('frame t=' + t, 30, 40);
}
function photoPage(seed) {
  // High-entropy region: pseudo-random blocks + gradients (photo-like JPEG)
  let s = seed;
  const rnd = () => (s = (s*1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const img = x.createImageData(830, 656);
  for (let yy=0; yy<656; yy++) for (let xx=0; xx<830; xx++) {
    const p = (yy*830+xx)*4;
    img.data[p]   = 120 + 100*Math.sin(xx*0.02+seed) + 30*rnd();
    img.data[p+1] = 110 + 100*Math.cos(yy*0.017) + 30*rnd();
    img.data[p+2] = 130 + 80*Math.sin((xx+yy)*0.01) + 30*rnd();
    img.data[p+3] = 255;
  }
  x.fillStyle = '#222'; x.fillRect(0,0,1100,720);
  x.putImageData(img, 240, 64);
  x.fillStyle = '#fff'; x.font = '18px system-ui'; x.fillText('photo ' + seed, 250, 40);
}
window.__scenes = { textPage, chartPage, photoPage };
window.__jpeg = (q) => new Promise(r => c.toBlob(b => {
  const fr = new FileReader();
  fr.onload = () => r(fr.result.split(',')[1]);
  fr.readAsDataURL(b);
}, 'image/jpeg', q ?? 0.85));
</script>`);

async function grab(fn, args, q = 0.85) {
  const b64str = await page.evaluate(async ([name, a, qq]) => {
    window.__scenes[name](...a);
    return window.__jpeg(qq);
  }, [fn, args, q]);
  return new Uint8Array(Buffer.from(b64str, "base64"));
}
const b64 = (u8) => Buffer.from(u8).toString("base64");

// typing: small edits on a text page
corpus.typing = [];
for (let i = 0; i < 12; i++) corpus.typing.push(b64(await grab("textPage", ["h" + "ello world ".repeat(i % 3) + "x".repeat(i), 0])));
// cursor blink + one char at a time (single-char edits)
corpus.keystrokes = [];
for (let i = 0; i < 12; i++) corpus.keystrokes.push(b64(await grab("textPage", ["h".repeat(i + 1), 0])));
// scroll by odd offsets
corpus.scrollOdd = [];
for (const s of [0, 37, 74, 111, 148, 185, 222, 259]) corpus.scrollOdd.push(b64(await grab("textPage", ["scroll test", s])));
// scroll by 16 (MCU aligned)
corpus.scroll16 = [];
for (const s of [0, 16, 32, 48, 64, 80]) corpus.scroll16.push(b64(await grab("textPage", ["scroll test", s])));
// animation (chart)
corpus.animation = [];
for (let t = 0; t < 12; t++) corpus.animation.push(b64(await grab("chartPage", [t * 83])));
// scene cut: text -> chart -> photo -> text
corpus.sceneCut = [
  b64(await grab("textPage", ["alpha", 0])),
  b64(await grab("chartPage", [0])),
  b64(await grab("photoPage", [42])),
  b64(await grab("textPage", ["alpha", 0])),
  b64(await grab("photoPage", [43])),
  b64(await grab("chartPage", [500])),
];
// photo small edit: same photo seed redrawn is identical; use near-seed + overlay text change via photo seeds
corpus.photo = [];
for (let s of [42, 42, 43, 44, 45]) corpus.photo.push(b64(await grab("photoPage", [s])));
// static/same frame repeated
const same = await grab("textPage", ["static", 0]);
corpus.static = [same, same, same, same].map(b64);
// low quality / high quality text edit
corpus.typingQ60 = [];
for (let i = 0; i < 6; i++) corpus.typingQ60.push(b64(await grab("textPage", ["q60 " + "y".repeat(i * 3), 0], 0.6)));
corpus.typingQ95 = [];
for (let i = 0; i < 6; i++) corpus.typingQ95.push(b64(await grab("textPage", ["q95 " + "z".repeat(i * 3), 0], 0.95)));

} finally {
  await browser.close();
}
await mkdir(new URL("./corpus", import.meta.url), { recursive: true });
const summary = {};
for (const [k, frames] of Object.entries(corpus)) {
  const sizes = frames.map(f => Buffer.from(f, "base64").length);
  summary[k] = { frames: frames.length, avgBytes: Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length), sizes };
}
await writeFile(new URL("./corpus/corpus.json", import.meta.url), JSON.stringify(corpus));
console.log(JSON.stringify(summary, null, 1));
