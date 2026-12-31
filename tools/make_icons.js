'use strict';
/* Render public/icon.svg to the PNG sizes phones want. Run: node tools/make_icons.js */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const pub = path.join(__dirname, '..', 'public');
const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));

(async () => {
  const svg = fs.readFileSync(path.join(pub, 'icon.svg'), 'utf8');
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  for (const size of [180, 192, 512]) {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    // iOS adds its own rounded mask, so the 180 px icon is drawn square to the edges
    const body = size === 180 ? svg.replace('rx="112"', 'rx="0"') : svg;
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${body}`);
    await page.screenshot({ path: path.join(pub, `icon-${size}.png`), omitBackground: true });
    console.log(`icon-${size}.png`);
  }
  await browser.close();
})();
