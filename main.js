import { Actor, Dataset, KeyValueStore, log } from 'apify';
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const SEARCH_URL = 'https://www.bioladen.de/bio-haendler-suche';
const ZIP_INPUT_SEL = 'input[name="tx_biohandel_plg[searchplz]"]';
const RADIUS_SELECT_SEL = 'select[name="tx_biohandel_plg[distance]"]';
const FIND_CANDIDATES = 'a:has-text("BIO-HÄNDLER FINDEN"), a:has-text("BIO-H\\u00c4NDLER FINDEN"), button:has-text("BIO-HÄNDLER FINDEN"), button:has-text("BIO-H\\u00c4NDLER FINDEN"), [role="button"]:has-text("BIO-HÄNDLER FINDEN"), [role="button"]:has-text("BIO-H\\u00c4NDLER FINDEN")';
const DETAILS_CANDIDATES = 'a:has-text("DETAILS"), button:has-text("DETAILS"), [role="button"]:has-text("DETAILS")';
const DETAILS_TEXT = 'Details';
const MODAL_SEL = '.modal, [role="dialog"]';
const STEP_TIMEOUT = 15000;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const padZip = (z) => (''+z).padStart(5, '0');
const recKey = (r) => [ (r.name||'').toLowerCase().trim(), (r.strasse||'').toLowerCase().trim(), (r.plz||'').trim() ].join('||');

async function tryClick(ctx, selector, timeout=1200) {
  const el = ctx.locator(selector).first();
  if (await el.count()) { try { await el.click({ timeout }); return true; } catch {} }
  return false;
}

async function dismissCookieBanners(pageOrFrame) {
  const candidates = [
    '[data-testid="uc-accept-all-button"]',
    'button:has-text("Akzeptieren")',
    'button:has-text("Einverstanden")',
    'button:has-text("Zustimmen")',
    '#usercentrics-root button:has-text("Zustimmen")',
  ];
  for (const sel of candidates) if (await tryClick(pageOrFrame, sel)) { log.info(`Cookie-Banner akzeptiert.`); return; }
}

async function autoScrollAll(ctx, maxLoops=30) {
  let stable = 0;
  for (let i=0; i<maxLoops; i++) {
    const h1 = await ctx.evaluate(()=>document.body.scrollHeight);
    await ctx.evaluate(()=>window.scrollBy(0, document.body.scrollHeight));
    await sleep(250);
    const h2 = await ctx.evaluate(()=>document.body.scrollHeight);
    if (h2 === h1) { stable++; if (stable >= 2) break; } else { stable = 0; }
  }
  await ctx.evaluate(()=>window.scrollTo(0,0)).catch(()=>{});
}

async function waitForResults(ctx, extraMs=0) {
  await Promise.race([
    ctx.locator(DETAILS_CANDIDATES).first().waitFor({ state: 'visible', timeout: 5000+extraMs }).catch(()=>{}),
    ctx.locator('section, .tx_biohandel_plg').first().waitFor({ state: 'visible', timeout: 5000+extraMs }).catch(()=>{}),
  ]);
}

function bestResultsContext(page) {
  // pick the frame (or page) with most DETAILS candidates or many rows
  const contexts = [page, ...page.frames()];
  let best = page, bestScore = -1;
  return Promise.all(contexts.map(async (ctx)=>{
    try {
      const btns = await ctx.locator(DETAILS_CANDIDATES).count().catch(()=>0);
      const rows = await ctx.locator('.tx_biohandel_plg .row, article, li').count().catch(()=>0);
      const score = btns*10 + rows;
      return { ctx, score };
    } catch { return { ctx, score: -1 }; }
  })).then(list=>{
    for (const {ctx, score} of list) { if (score > bestScore) { best = ctx; bestScore = score; } }
    return best;
  });
}

async function performFormFallback(page, zipStr, radiusKm) {
  await page.goto(SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT });
  await dismissCookieBanners(page);
  // fill ZIP
  const zipInput = page.locator(ZIP_INPUT_SEL).first();
  if (await zipInput.count()) {
    try { await zipInput.click({ timeout: 1500 }); await page.fill(ZIP_INPUT_SEL, zipStr, { timeout: 1500 }); }
    catch { await page.evaluate(({sel,v})=>{ const el=document.querySelector(sel); if(el){ el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); }}, { sel: ZIP_INPUT_SEL, v: zipStr }); }
  }
  try { await page.selectOption(RADIUS_SELECT_SEL, { value: String(radiusKm) }); } catch {}
  const findBtn = page.locator(FIND_CANDIDATES).first();
  if (await findBtn.count()) { await findBtn.click().catch(()=>{}); } else { await page.keyboard.press('Enter').catch(()=>{}); }
  // after submit, use best context
  const ctx = await bestResultsContext(page);
  await waitForResults(ctx, 3000);
  await autoScrollAll(ctx);
  return ctx;
}

async function openSearch(page, zip, radiusKm) {
  const zipStr = padZip(zip);
  const url = `${SEARCH_URL}?tx_biohandel_plg[searchplz]=${encodeURIComponent(zipStr)}&tx_biohandel_plg[distance]=${encodeURIComponent(String(radiusKm))}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT });
  await dismissCookieBanners(page);
  let ctx = await bestResultsContext(page);
  await waitForResults(ctx, 2000);
  await autoScrollAll(ctx);

  // If still too few candidates → fallback to form
  const btnCount = await ctx.locator(DETAILS_CANDIDATES).count().catch(()=>0);
  const cardCount = await ctx.locator('.tx_biohandel_plg .row, article, li').count().catch(()=>0);
  if (btnCount === 0 && cardCount <= 5) {
    ctx = await performFormFallback(page, zipStr, radiusKm);
  }
  return ctx;
}

function parseFromText(text) {
  const pick = (re)=>{const m=text.match(re); return m? m[1].trim(): null;};
  const email = pick(/mailto:([^\s)]+)/i) || pick(/E-?Mail\s*[:\-]?\s*([^\s,;]+)/i);
  const tel = pick(/(?:Telefon|Tel\.?)\s*[:\-]?\s*([+\d][\d \/\-\(\)]{6,})/i);
  const plzOrt = text.match(/(\d{5})\s+([A-Za-zÄÖÜäöüß.\-\' ]+)/);
  const strasse = pick(/\b([A-Za-zÄÖÜäöüß.\-\' ]+\s+\d+[a-zA-Z]?)\b/);
  return { email, telefon: tel, plz: plzOrt ? plzOrt[1] : null, ort: plzOrt ? plzOrt[2].trim() : null, strasse };
}

async function parseModal(ctx) {
  const modal = ctx.locator(MODAL_SEL).first();
  await modal.waitFor({ state: 'visible', timeout: 2500 });
  const text = (await modal.textContent().catch(()=>''))?.replace(/\s+/g,' ').trim() || '';
  const name = (await modal.locator('h1,h2,h3,strong').first().textContent().catch(()=>null))?.trim() || null;
  const mailHref = await modal.locator('a[href^="mailto:"]').first().getAttribute('href').catch(()=>null);
  const webHref = await modal.locator('a[href^="http"]').first().getAttribute('href').catch(()=>null);
  const parsed = parseFromText(text);
  if (name) parsed.name = name;
  if (mailHref && mailHref.startsWith('mailto:')) parsed.email = parsed.email || mailHref.replace(/^mailto:/i,'');
  if (webHref) parsed.webseite = webHref;
  const closeBtn = modal.locator('button:has-text("Schliessen"), button:has-text("Schließen"), [aria-label*="close" i], .close').first();
  if (await closeBtn.count()) { await closeBtn.click({ timeout: 1200 }).catch(()=>{}); } else { await ctx.keyboard.press('Escape').catch(()=>{}); }
  await sleep(80);
  return parsed;
}

async function scrapeResults(ctx) {
  const out = [];
  let buttons = ctx.locator(DETAILS_CANDIDATES);
  let n = await buttons.count();
  log.info(`DETAILS candidates (ctx): ${n}`);

  if (n === 0) {
    const texts = ctx.locator(`text=/\\b${DETAILS_TEXT}\\b/i`);
    const tcount = await texts.count();
    log.info(`DETAILS text nodes (ctx): ${tcount}`);
    for (let i=0; i<tcount; i++) {
      const node = texts.nth(i);
      try {
        await node.scrollIntoViewIfNeeded();
        const handle = await node.elementHandle();
        const clicked = await ctx.evaluate((el)=>{
          function closestClickable(e){
            let cur=e;
            for(let k=0;k<4 && cur;k++){
              if (cur.matches && (cur.matches('a,button,[role=button]'))) { cur.click(); return true; }
              cur = cur.parentElement;
            }
            return false;
          }
          return closestClickable(el);
        }, handle);
        if (clicked) {
          const rec = await parseModal(ctx);
          if (rec.name || rec.plz) out.push(rec);
        }
      } catch {}
    }
  }

  n = await buttons.count();
  for (let i=0; i<n; i++) {
    const btn = buttons.nth(i);
    try {
      await btn.scrollIntoViewIfNeeded();
      await btn.click({ timeout: 1500 });
      const rec = await parseModal(ctx);
      if (rec.name || rec.plz) out.push(rec);
    } catch {}
  }

  if (out.length === 0) {
    const cards = await ctx.locator('.tx_biohandel_plg .row, .store-list-item, .shop-list-item, article, li').all();
    log.info(`Card-fallback (ctx) count: ${cards.length}`);
    for (const c of cards) {
      const text = (await c.textContent().catch(()=>''))?.replace(/\s+/g,' ').trim() || '';
      const name = (await c.locator('h1,h2,h3,strong').first().textContent().catch(()=>null))?.trim() || null;
      const extra = parseFromText(text);
      const rec = { name, ...extra };
      if (rec.name || rec.plz) out.push(rec);
    }
  }

  return out;
}

await Actor.main(async () => {
  const input = await Actor.getInput() || {};
  const radiusKm = Number(input.radiusKm ?? 50);
  const delayMs = Number(input.delayMsBetweenZips ?? 15);

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  await context.route('**/*', route => {
    const t = route.request().resourceType();
    const u = route.request().url();
    if (['font','media','websocket'].includes(t)) return route.abort();
    // allow ALL bioladen.de subdomains + cdn; block only obvious third-party
    if (!/bioladen\\.de/.test(u)) return route.abort();
    route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);

  const plzPath = path.join(process.cwd(), 'plz_full.json');
  if (!fs.existsSync(plzPath)) throw new Error('plz_full.json fehlt.');
  const zips = JSON.parse(fs.readFileSync(plzPath, 'utf-8'));
  log.info(`PLZ in Lauf: ${zips.length}`);

  const kv = await KeyValueStore.open('seen-store');
  const seenKey = 'seen-map';
  let seen = await kv.getValue(seenKey) || {};

  for (let i = 0; i < zips.length; i++) {
    const zip = zips[i];
    log.info(`=== ${i+1}/${zips.length} | PLZ ${zip} ===`);
    try {
      const ctx = await openSearch(page, zip, radiusKm);
      const recs = await scrapeResults(ctx);
      log.info(`PLZ ${zip}: ${recs.length} Datensätze`);
      let added = 0;
      for (const rec of recs) {
        const key = recKey(rec);
        if (seen[key]) continue;
        seen[key] = 1;
        await Dataset.pushData(rec);
        added++;
      }
      if (added > 0) await kv.setValue(seenKey, seen);
    } catch (e) {
      log.warning(`PLZ ${zip} Fehler: ${e.message}`);
    }
    if (delayMs > 0) await sleep(delayMs);
  }

  await page.close(); await context.close(); await browser.close();
  await Dataset.pushData({ __summary__: true, deduped_total: Object.keys(seen).length, plz_processed: zips.length });
});
