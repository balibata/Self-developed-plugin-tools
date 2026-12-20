#!/usr/bin/env node
'use strict';
/**
 * Render the webview markup with real (or fixture) data into a static HTML file
 * for visual / structural inspection. Uses the exact renderer the webview uses.
 *
 * usage: node scripts/render-static.js [--fixture test/fixtures/real_running.json ...] [--out out/preview.html]
 *        (without --fixture it runs `squeue --me --json` once)
 */
const fs = require('fs');
const path = require('path');
const R = require('../media/render');
const sq = require('../lib/squeue');
const { Collector } = require('../lib/collector');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
let out = path.join(ROOT, 'out', 'preview.html');
const fixtures = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') out = path.resolve(args[++i]);
  else if (args[i] === '--fixture') fixtures.push(path.resolve(args[++i]));
}

// A dark-theme subset of VS Code's CSS variables so the file looks right in a browser.
const THEME = `
:root{--vscode-font-family:system-ui,-apple-system,"Segoe UI",sans-serif;--vscode-font-size:13px;--vscode-editor-font-family:Menlo,Consolas,monospace;
--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-sideBar-background:#181818;--vscode-editor-background:#1f1f1f;
--vscode-editorWidget-background:#202020;--vscode-widget-border:#313131;--vscode-badge-background:#616161;--vscode-badge-foreground:#f8f8f8;
--vscode-charts-green:#89d185;--vscode-charts-yellow:#cca700;--vscode-charts-blue:#3794ff;--vscode-charts-purple:#b180d7;--vscode-charts-red:#f14c4c;
--vscode-editorWarning-foreground:#cca700;--vscode-inputValidation-warningBackground:#352a05;--vscode-inputValidation-errorBackground:#5a1d1d;
--vscode-inputValidation-errorBorder:#be1100;--vscode-progressBar-background:#0078d4;--vscode-scrollbarSlider-background:rgba(121,121,121,.4);
--vscode-list-hoverBackground:#2a2d2e;--vscode-textLink-foreground:#4daafc;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#cccccc;}
body{background:#1f1f1f} .frame{border:1px dashed #555;margin:12px;background:var(--vscode-sideBar-background);overflow:hidden} h2{font:600 12px sans-serif;color:#aaa;margin:16px 12px 0}
.frame.narrow{width:300px}.frame.wide{width:1000px}`;

async function main() {
  let snap;
  if (fixtures.length) {
    const d = JSON.parse(fs.readFileSync(fixtures[0], 'utf8'));
    for (const f of fixtures.slice(1)) d.jobs = d.jobs.concat(JSON.parse(fs.readFileSync(f, 'utf8')).jobs);
    snap = sq.parseSqueueJson(d, Date.now());
  } else {
    snap = await new Collector(() => ({})).fetch();
  }
  const now = Date.now();
  const view = { snapshot: snap, config: { warnMinutes: 30, warnPercent: 10 } };
  const firstId = snap.jobs.length ? new Set([String(snap.jobs[0].jobId)]) : new Set();
  const mk = (mode, expanded) => R.renderView(view, { mode, now, snapLocal: snap.fetchedAt, expanded, inlineStyle: true });
  const css = fs.readFileSync(path.join(ROOT, 'media', 'style.css'), 'utf8');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Slurm Jobs preview</title>
<style>${THEME}\n${css}\nbody{padding:0}</style></head><body>
<h2>Sidebar (300px, cards, first job expanded)</h2><div class="frame narrow"><div id="root" class="mode-cards" style="padding:6px 8px">${mk('cards', firstId)}</div></div>
<h2>Wide (&ge;700px, table)</h2><div class="frame wide"><div id="root2" class="mode-table" style="padding:6px 8px">${mk('table', new Set())}</div></div>
</body></html>`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);

  // structural self-check
  const table = mk('table', new Set());
  const cards = mk('cards', new Set());
  const ths = [...table.matchAll(/<th>([^<]*)<\/th>/g)].map((m) => m[1]);
  const rows = (table.match(/<tr class="jrow /g) || []).length;
  const ncards = (cards.match(/<div class="card /g) || []).length;
  const gpuCells = [...table.matchAll(/<td class="num gpu-cell">([^<]*)<\/td>/g)].map((m) => m[1]);
  console.log(`wrote ${out}`);
  console.log(`source=${snap.source} jobs=${snap.jobs.length} tableRows=${rows} cards=${ncards}`);
  console.log(`header: ${ths.join(' | ')}`);
  snap.jobs.forEach((j, i) => console.log(`  ${j.jobId}: GPU cell="${gpuCells[i]}"  cpus=${j.cpus} mem=${R.fmtMem(j.memMB)}`));
  const ok = rows === snap.jobs.length && ncards === snap.jobs.length && gpuCells.length === snap.jobs.length &&
    snap.jobs.every((j, i) => gpuCells[i] === R.fmtGpu(j.gpus));
  console.log(ok ? 'STRUCTURE OK' : 'STRUCTURE MISMATCH');
  if (!ok) process.exitCode = 1;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
