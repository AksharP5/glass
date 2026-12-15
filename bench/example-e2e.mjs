// E2E smoke: launches example/server.js (real Chrome screencast), opens the
// viewer, types, and verifies the canvas paints changing frames.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const exe = process.env.CHROMIUM || undefined; // playwright default when unset
const server = spawn(process.execPath, ["example/server.js"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: { ...process.env, ...(exe ? { CHROMIUM: exe } : {}) },
  stdio: ["ignore", "pipe", "pipe"],
});
let url = "";
server.stdout.on("data", (d) => { url += d.toString(); });
server.stderr.on("data", (d) => process.stderr.write("[server] " + d));
let browser;
try {
  for (let i = 0; i < 50 && !url.includes("http://"); i++) await new Promise((r) => setTimeout(r, 200));
  if (!url.includes("http://")) throw new Error("example server did not print a URL within 10s; output so far: " + url.slice(0, 200));
  url = url.trim().split("\n")[0].trim();
  console.log("viewer:", url);
  browser = await chromium.launch({ executablePath: exe, args: ["--mute-audio"] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("Failed to load resource")) errors.push(m.text()); });
  await page.goto(url);
  await page.waitForTimeout(2500);
  const pixels = () => page.evaluate(() => {
    const c = document.querySelector("canvas");
    const x = c.getContext("2d");
    const d = x.getImageData(0, 0, c.width, c.height).data;
    let sum = 0, vary = 0;
    for (let i = 0; i < d.length; i += 4000) { sum += d[i]; if (d[i] !== d[(i + 400) % d.length]) vary++; }
    return { sum, vary, w: c.width, h: c.height, bodyText: document.body.textContent.slice(0, 60) };
  });
  const before = await pixels();
  console.log("before typing:", JSON.stringify(before));
  await page.keyboard.type("Hello Glass performance check 12345", { delay: 30 });
  await page.waitForTimeout(2000);
  const after = await pixels();
  console.log("after typing: ", JSON.stringify(after));
  const painted = after.vary > 10 && after.sum !== before.sum && !after.bodyText.includes("Disconnected");
  console.log(painted && !errors.length ? "E2E OK: frames painted, canvas changed, no console errors" : `E2E PROBLEM painted=${painted} errors=${errors.join(" | ")}`);
  if (!(painted && !errors.length)) process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
}
