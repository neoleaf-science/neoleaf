// Harper's grammar engine runs in its own module worker. Document text never leaves this browser.
// English uses the pinned Harper.js npm runtime; Brazilian/European Portuguese use the fork's
// WebAssembly build with the Portuguese vocabulary and imported style rules (see NOTICES.md).
import { LocalLinter, Dialect } from '/static/harper/3.2.0/index.js';
import { slimBinary } from '/static/harper/3.2.0/slimBinary.js';

const PT_BASE = '/static/harper-pt';
let linter = null;
let ptModule = null;
let ptLinter = null;
let ptDialectLoaded = null;

function assetQuery() {
  try {
    const m = /[?&]v=([^&#]+)/.exec(self.location.search);
    return m ? '?v=' + m[1] : '';
  } catch (_) { return ''; }
}

async function ptLinterFor(dialectName) {
  if (!ptModule) {
    ptModule = await import(PT_BASE + '/harper_wasm_slim.js' + assetQuery());
    const wasmUrl = new URL(PT_BASE + '/harper_wasm_slim_bg.wasm' + assetQuery(), self.location.origin).href;
    await ptModule.default(wasmUrl);
  }
  const wanted = dialectName === 'pt-PT' ? ptModule.Dialect.European
    : dialectName === 'pt-AO' ? ptModule.Dialect.African
    : ptModule.Dialect.Brazilian;
  if (!ptLinter || ptDialectLoaded !== wanted) {
    if (ptLinter) ptLinter.free();
    ptLinter = ptModule.Linter.new(wanted);
    // The imported LanguageTool surface rules (redundancies, wordiness, typo pairs).
    // Portuguese spelling stays with the hunspell checker; the PT spell rule runs only
    // against the project/user dictionary, which stays empty here.
    const packResponse = await fetch(PT_BASE + '/pt-rules.weirpack' + assetQuery());
    if (packResponse.ok) {
      ptLinter.import_weirpack(new Uint8Array(await packResponse.arrayBuffer()));
    }
    ptDialectLoaded = wanted;
  }
  return ptLinter;
}

function lintPortuguese(l, text, markup) {
  const language = markup === 'markdown' ? ptModule.Language.Markdown
    : markup === 'typst' ? ptModule.Language.Typst
    : ptModule.Language.Plain;
  const findings = l.lint(text, language, false, null, false, false);
  const results = [];
  let index = 0;
  for (const finding of findings) {
    const span = finding.span();
    const suggestionList = finding.suggestions();
    const texts = [];
    for (const suggestion of suggestionList) {
      const t = suggestion.get_replacement_text();
      if (t) texts.push(t);
      suggestion.free();
    }
    suggestionList.free && suggestionList.free();
    results.push({
      start: span.start,
      end: span.end,
      message: finding.message(),
      suggestions: texts,
      index
    });
    index++;
    finding.free();
  }
  return results;
}

self.onmessage = async function (event) {
  const msg = event.data || {};
  if (msg.type !== 'check') return;
  try {
    const isPortuguese = typeof msg.dialect === 'string' && msg.dialect.startsWith('pt-');
    let findings;
    if (isPortuguese) {
      const l = await ptLinterFor(msg.dialect);
      findings = lintPortuguese(l, msg.text, msg.language || 'plaintext');
    } else {
      if (!linter) {
        linter = new LocalLinter({ binary: slimBinary, dialect: msg.dialect === 'en-GB' ? Dialect.British : Dialect.American });
        await linter.setup();
      }
      await linter.setDialect(msg.dialect === 'en-GB' ? Dialect.British : Dialect.American);
      const raw = await linter.lint(msg.text, { language: msg.language || 'plaintext' });
      findings = raw.map((finding, index) => {
        const span = finding.span();
        const suggestions = finding.suggestions();
        const result = {
          start: span.start,
          end: span.end,
          message: finding.message(),
          suggestions: suggestions.map(suggestion => suggestion.get_replacement_text()).filter(Boolean),
          index
        };
        span.free();
        suggestions.forEach(suggestion => suggestion.free());
        finding.free();
        return result;
      });
    }
    self.postMessage({ type: 'result', id: msg.id, version: msg.version, findings });
  } catch (error) {
    self.postMessage({ type: 'error', id: msg.id, version: msg.version, message: String(error && error.message || error).slice(0, 180) });
  }
};
