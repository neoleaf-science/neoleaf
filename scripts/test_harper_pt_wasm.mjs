// Checks the built Portuguese Harper runtime the same way the browser worker loads it.
// Usage: node scripts/test_harper_pt_wasm.mjs static/harper-pt/1.0.0
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = path.resolve(process.argv[2] || 'static/harper-pt/1.0.0');
const mod = await import(pathToFileURL(path.join(dir, 'harper_wasm_slim.js')).href);
const bytes = fs.readFileSync(path.join(dir, 'harper_wasm_slim_bg.wasm'));

await mod.default({ module_or_path: new Response(bytes, { headers: { 'Content-Type': 'application/wasm' } }) });

const { Linter, Dialect, Language } = mod;

function lintAll(linter, text, language) {
  const findings = linter.lint(text, language ?? Language.Plain, false, null, true, false);
  const out = [];
  for (const f of findings) {
    const s = f.span();
    out.push({ start: s.start, end: s.end, text: text.slice(s.start, s.end), message: f.message(), kind: f.lint_kind() });
    f.free();
  }
  return out;
}

let failures = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); if (!ok) failures++; };

// --- português no navegador: só regras importadas, sem flood de ortografia (hunspell cobre) ---
const pt = Linter.new(Dialect.Brazilian);
const t0 = Date.now();
const bare = lintAll(pt, 'O cachorro bebeu agua e corrêo pra casa da Maria.');
console.log(`(criação do linter PT + lint: ${Date.now() - t0} ms)`);
check('PT sem regras: sem flood de ortografia', bare.length === 0, JSON.stringify(bare.map(r => r.text)));

const pack = fs.readFileSync(path.join(dir, 'pt-rules.weirpack'));
pt.import_weirpack(new Uint8Array(pack));
const r2 = lintAll(pt, 'Em case de incêndio, a minha mãe e o meu pai usaram a cor amarela.');
check('PT com weirpack: regras importadas disparam', r2.length >= 3, JSON.stringify(r2.map(r => r.kind)));
check('PT weirpack: message em português', r2.every(r => r.message.length > 3));

const r3 = lintAll(pt, 'Em case de dúvida, a minha mãe e o meu pai chegaram.', Language.Markdown);
check('PT markdown com regras funciona', r3.length >= 2, JSON.stringify(r3.map(r => r.text)));

// --- inglês intacto no mesmo runtime ---
const en = Linter.new(Dialect.American);
const e1 = lintAll(en, 'Teh quick brown fox is here.');
check('EN ainda flagua "Teh"', e1.some(r => r.text === 'Teh'), JSON.stringify(e1.map(r => r.text)));
check('EN frase correta: zero lints', lintAll(en, 'The quick brown fox jumps over the lazy dog.').length === 0);

// --- memória do módulo: o dicionário grande NÃO pode estar embutido ---
const raw = fs.readFileSync(path.join(dir, 'harper_wasm_slim_bg.wasm'));
check('wasm sem vocabulário extenso embutido', !raw.includes('carreteiro') && raw.length < 26_000_000, `${(raw.length / 1048576).toFixed(1)} MB`);

console.log(failures ? `FALHAS: ${failures}` : 'OK: runtime pt-BR verificado');
process.exit(failures ? 1 : 0);
