// Grammar checking in Monaco with Harper: English via Harper.js, Portuguese via the fork's
// WebAssembly build with imported LanguageTool rules. The worker and its WebAssembly run on the user's device.
(function () {
  'use strict';

  const ASSET_QUERY = (function () {
    try {
      const m = document.currentScript && /[?&]v=([^&#]+)/.exec(document.currentScript.src);
      return m ? '?v=' + m[1] : '';
    } catch (_) { return ''; }
  })();

  const SKIP_ENVS = new Set(['equation', 'align', 'gather', 'multline', 'flalign', 'alignat', 'split', 'matrix', 'pmatrix', 'bmatrix', 'vmatrix', 'Vmatrix', 'verbatim', 'lstlisting', 'minted', 'tikzpicture', 'circuitikz', 'tabular', 'tabular*']);
  const SKIP_ARGS = new Set(['label', 'ref', 'pageref', 'eqref', 'autoref', 'cref', 'Cref', 'cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'nocite', 'input', 'include', 'subfile', 'usepackage', 'documentclass', 'bibliography', 'bibliographystyle', 'addbibresource', 'includegraphics', 'url', 'href', 'pgfkeys', 'tikzset']);
  let worker = null;
  let timer = null;
  let requestId = 0;
  let lastVersion = -1;
  let failureShown = false;
  let fixes = new Map();
  let checkCount = 0;
  const pendingScans = new Map();
  const panelState = { busy: false, status: '', groups: [], total: 0, scanned: false };

  function blank(chars, start, end) {
    for (let i = start; i < end; i++) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = '\0';
  }

  // Keep offsets identical to the Monaco model while removing LaTeX markup and non-prose regions.
  function latexProse(source) {
    // Harper reports UTF-16 offsets, so operate on JS code units rather than code points.
    const units = source.split('');
    const hideGroup = (start) => {
      if (source[start] !== '{') return start;
      let depth = 0;
      for (let i = start; i < source.length; i++) {
        if (source[i] === '{' && source[i - 1] !== '\\') depth++;
        else if (source[i] === '}' && source[i - 1] !== '\\' && --depth === 0) { blank(units, start, i + 1); return i + 1; }
      }
      blank(units, start, source.length);
      return source.length;
    };
    for (let i = 0; i < source.length;) {
      if (source[i] === '%' && source[i - 1] !== '\\') {
        let end = source.indexOf('\n', i);
        if (end < 0) end = source.length;
        blank(units, i, end); i = end; continue;
      }
      if (source[i] === '$' && source[i - 1] !== '\\') {
        const delimiter = source.startsWith('$$', i) ? '$$' : '$';
        const end = source.indexOf(delimiter, i + delimiter.length);
        const stop = end < 0 ? source.length : end + delimiter.length;
        blank(units, i, stop); i = stop; continue;
      }
      if (source.startsWith('\\[', i) || source.startsWith('\\(', i)) {
        const close = source.startsWith('\\[', i) ? '\\]' : '\\)';
        const end = source.indexOf(close, i + 2);
        const stop = end < 0 ? source.length : end + 2;
        blank(units, i, stop); i = stop; continue;
      }
      const env = source.slice(i).match(/^\\begin\{([a-zA-Z*]+)\}/);
      if (env && (SKIP_ENVS.has(env[1]) || SKIP_ENVS.has(env[1].replace(/\*$/, '')))) {
        const endMarker = '\\end{' + env[1] + '}';
        const end = source.indexOf(endMarker, i + env[0].length);
        const stop = end < 0 ? source.length : end + endMarker.length;
        blank(units, i, stop); i = stop; continue;
      }
      const command = source.slice(i).match(/^\\([a-zA-Z]+)/);
      if (command) {
        const commandEnd = i + command[0].length;
        blank(units, i, commandEnd);
        let next = commandEnd;
        while (source[next] === ' ' || source[next] === '\t') next++;
        if (source[next] === '[') {
          const close = source.indexOf(']', next + 1);
          const optionEnd = close < 0 ? next : close + 1;
          if (optionEnd > next) { blank(units, next, optionEnd); next = optionEnd; }
        }
        while (source[next] === ' ' || source[next] === '\t') next++;
        if (SKIP_ARGS.has(command[1]) && source[next] === '{') next = hideGroup(next);
        i = next;
        continue;
      }
      // Braces and TeX alignment markers are structure, not English words.
      if ('{}&'.includes(source[i])) units[i] = ' ';
      i++;
    }
    return units.join('');
  }

  function tr(text, ...args) {
    let value = window.T ? window.T(text) : text;
    args.forEach((arg, index) => { value = value.split('{' + index + '}').join(arg); });
    return value;
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('/static/js/harper-worker.js' + ASSET_QUERY, { type: 'module' });
    worker.onmessage = event => {
      const msg = event.data || {};
      if (pendingScans.has(msg.id)) {
        const resolve = pendingScans.get(msg.id);
        pendingScans.delete(msg.id);
        resolve(msg);
        return;
      }
      if (msg.id !== requestId) return;
      if (msg.type === 'error') {
        if (!failureShown && typeof window.neoToast === 'function') {
          failureShown = true;
          window.neoToast(tr('The English grammar checker could not start: {0}', msg.message || 'unknown error'));
        }
        return;
      }
      if (msg.type !== 'result' || typeof editor === 'undefined' || !editor || !window.monaco) return;
      const model = editor.getModel();
      if (!model || model.getVersionId() !== msg.version) return;
      fixes = new Map();
      const markers = [];
      (msg.findings || []).forEach((finding, i) => {
        const start = Math.max(0, Math.min(finding.start, model.getValueLength()));
        const end = Math.max(start, Math.min(finding.end, model.getValueLength()));
        if (end === start) return;
        const position = model.getPositionAt(start);
        const finish = model.getPositionAt(end);
        const code = 'harper-' + i;
        fixes.set(code, { start, end, suggestions: finding.suggestions || [], version: msg.version });
        markers.push({
          startLineNumber: position.lineNumber, startColumn: position.column,
          endLineNumber: finish.lineNumber, endColumn: finish.column,
          message: tr('Harper: {0}', finding.message),
          source: 'Harper', code, severity: monaco.MarkerSeverity.Warning
        });
      });
      lastVersion = msg.version;
      monaco.editor.setModelMarkers(model, 'grammarcheck', markers);
    };
    worker.onerror = () => {
      if (!failureShown && typeof window.neoToast === 'function') {
        failureShown = true;
        window.neoToast(tr('The English grammar checker could not start.'));
      }
    };
    return worker;
  }

  function checkNow() {
    if (typeof editor === 'undefined' || !editor || !window.monaco || !window.SpellCheck) return;
    const model = editor.getModel();
    if (!model) return;
    const kind = model.getLanguageId();
    if (!['latex', 'markdown', 'typst'].includes(kind)) {
      monaco.editor.setModelMarkers(model, 'grammarcheck', []);
      fixes.clear();
      return;
    }
    const source = model.getValue();
    const configured = SpellCheck.getLanguage ? SpellCheck.getLanguage() : 'auto';
    const ui = window.LDI18n && LDI18n.lang ? LDI18n.lang() : 'en';
    const target = SpellCheck.detectLanguage(source, kind, configured, ui) || (configured && configured !== 'auto' ? configured : '');
    const supported = /^(en|pt)(-[A-Z]{2})?$/.test(target || '');
    if (!supported) {
      monaco.editor.setModelMarkers(model, 'grammarcheck', []);
      fixes.clear();
      return;
    }
    const text = kind === 'latex' ? latexProse(source) : source;
    if (!text.trim()) return;
    const version = model.getVersionId();
    const id = ++requestId;
    lastVersion = -1;
    checkCount++;
    ensureWorker().postMessage({ type: 'check', id, version, dialect: target, language: kind === 'markdown' ? 'markdown' : kind === 'typst' ? 'typst' : 'plaintext', text });
  }

  function scheduleCheck() {
    clearTimeout(timer);
    if (typeof editor !== 'undefined' && editor && window.monaco) {
      const model = editor.getModel();
      if (model) monaco.editor.setModelMarkers(model, 'grammarcheck', []);
    }
    fixes.clear();
    timer = setTimeout(checkNow, 800);
  }

  function registerActions() {
    const provider = {
      provideCodeActions(model, range, context) {
        const actions = [];
        for (const marker of context.markers || []) {
          const fix = fixes.get(marker.code);
          if (!fix || fix.version !== model.getVersionId()) continue;
          for (const replacement of fix.suggestions) {
            const start = model.getPositionAt(fix.start);
            const end = model.getPositionAt(fix.end);
            actions.push({
              title: tr('Apply Harper suggestion: {0}', replacement),
              kind: 'quickfix',
              diagnostics: [marker],
              edit: { edits: [{ resource: model.uri, versionId: model.getVersionId(), textEdit: { range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column), text: replacement } }] }
            });
          }
        }
        return { actions, dispose() {} };
      }
    };
    for (const language of ['latex', 'markdown', 'typst']) monaco.languages.registerCodeActionProvider(language, provider);
  }

  window.addEventListener('editor-ready', function () {
    if (!window.monaco || !editor) return;
    registerActions();
    editor.onDidChangeModelContent(scheduleCheck);
    editor.onDidChangeModel(function () {
      const model = editor.getModel();
      if (model) monaco.editor.setModelMarkers(model, 'grammarcheck', []);
      fixes.clear();
      scheduleCheck();
    });
    scheduleCheck();
  });

  function scanFileWithWorker(dialect, language, text) {
    return new Promise(resolve => {
      const id = ++requestId;
      pendingScans.set(id, resolve);
      ensureWorker().postMessage({ type: 'check', id, version: 0, dialect, language, text });
    });
  }

  function kindForPath(path) {
    const ext = (path.split('.').pop() || '').toLowerCase();
    if (ext === 'md' || ext === 'markdown') return 'markdown';
    if (ext === 'typ') return 'typst';
    if (ext === 'txt') return 'plaintext';
    return 'latex';
  }

  function offsetToLineCol(source, offset) {
    let line = 1, lastNl = -1;
    for (let i = 0; i < offset && i < source.length; i++) {
      if (source[i] === '\n') { line++; lastNl = i; }
    }
    return { line, col: offset - lastNl };
  }

  function openProjectFile(path) {
    return new Promise(resolve => {
      const entries = (window.FT && FT.entries()) || [];
      const entry = entries.find(e => e.path === path);
      if (!entry) { resolve(false); return; }
      if (typeof currentFileId !== 'undefined' && entry.id === currentFileId) { resolve(true); return; }
      if (window.Tabs) Tabs.open(entry, { pin: true }); else if (typeof switchFile === 'function') switchFile(entry.id, entry.path);
      const t0 = Date.now();
      const t = setInterval(() => {
        if (typeof currentFileId !== 'undefined' && currentFileId === entry.id && (window.collabActive || Date.now() - t0 > 3000)) {
          clearInterval(t); setTimeout(() => resolve(true), 200);
        } else if (Date.now() - t0 > 8000) { clearInterval(t); resolve(false); }
      }, 150);
    });
  }

  async function jumpTo(path, line, col) {
    if (!(await openProjectFile(path))) return;
    if (typeof editor !== 'undefined' && editor) {
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: col });
      editor.focus();
    }
  }

  function updateBadge() {
    const badge = document.getElementById('grammar-badge');
    if (!badge) return;
    badge.textContent = String(panelState.total);
    badge.style.display = panelState.total > 0 ? 'inline-block' : 'none';
  }

  function renderPanel() {
    const box = document.getElementById('grammar-container');
    if (!box) return;
    box.innerHTML = '';
    const esc = s => String(s || '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m]));
    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-bottom:1px solid var(--border-color);';
    const title = document.createElement('span');
    title.style.cssText = 'font-size:12px;font-weight:600;';
    title.textContent = panelState.busy ? (panelState.status || 'Scanning...') : `${panelState.total} ${panelState.total === 1 ? 'finding' : 'findings'}`;
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.style.cssText = 'padding:3px 8px;font-size:11px;';
    btn.textContent = panelState.busy ? '...' : '↻ Rescan';
    btn.disabled = panelState.busy;
    btn.onclick = scanProject;
    hdr.append(title, btn);
    box.append(hdr);

    const list = document.createElement('div');
    list.style.cssText = 'padding:8px 10px;overflow:auto;';
    if (!panelState.busy && panelState.groups.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'color:var(--muted);font-size:12px;padding:12px 0;';
      empty.textContent = panelState.scanned ? 'No grammar findings in supported project files (en/pt).' : 'Click Rescan to check all project files.';
      list.append(empty);
    }
    for (const g of panelState.groups) {
      const fh = document.createElement('div');
      fh.style.cssText = 'font-size:11px;font-weight:600;color:var(--accent-color);margin:10px 0 4px;';
      fh.textContent = `${g.path} (${g.items.length})`;
      list.append(fh);
      for (const it of g.items) {
        const row = document.createElement('div');
        row.style.cssText = 'padding:6px 8px;margin-bottom:4px;border:1px solid var(--border-color);border-radius:4px;cursor:pointer;font-size:12px;';
        row.onclick = () => jumpTo(g.path, it.line, it.col);
        const sug = it.suggestions.length ? `<div style="margin-top:3px;color:var(--muted);font-size:11px;">→ ${it.suggestions.slice(0, 4).map(esc).join(', ')}</div>` : '';
        row.innerHTML = `<div><span style="color:var(--muted);font-family:monospace;">L${it.line}</span> <b>${esc(it.snippet)}</b></div><div style="margin-top:2px;">${esc(it.message)}</div>${sug}`;
        list.append(row);
      }
    }
    box.append(list);
  }

  async function scanProject() {
    if (panelState.busy || typeof Project === 'undefined' || !Project.texts) return;
    panelState.busy = true;
    panelState.status = 'Loading files...';
    renderPanel();
    try {
      const data = await Project.texts();
      const map = new Map((data.files || []).map(f => [f.path, f.text]));
      const entries = (window.FT && FT.entries()) || [];
      const cur = typeof currentFileId !== 'undefined' ? entries.find(e => e.id === currentFileId) : null;
      if (cur && typeof editor !== 'undefined' && editor) map.set(cur.path, editor.getValue());
      const proseFiles = [...map.entries()].filter(([p]) => /\.(tex|ltx|md|markdown|typ|txt)$/i.test(p)).sort((a, b) => a[0].localeCompare(b[0]));
      const configured = window.SpellCheck && SpellCheck.getLanguage ? SpellCheck.getLanguage() : 'auto';
      const ui = window.LDI18n && LDI18n.lang ? LDI18n.lang() : 'en';
      const groups = [];
      let total = 0;
      for (let i = 0; i < proseFiles.length; i++) {
        const [path, source] = proseFiles[i];
        panelState.status = `Scanning ${i + 1}/${proseFiles.length}...`;
        renderPanel();
        const kind = kindForPath(path);
        const target = window.SpellCheck && SpellCheck.detectLanguage ? (SpellCheck.detectLanguage(source, kind, configured, ui) || (configured !== 'auto' ? configured : '')) : '';
        if (!/^(en|pt)(-[A-Z]{2})?$/.test(target || '')) continue;
        const text = kind === 'latex' ? latexProse(source) : source;
        if (!text.trim()) continue;
        const res = await scanFileWithWorker(target, kind === 'markdown' ? 'markdown' : kind === 'typst' ? 'typst' : 'plaintext', text);
        if (res.type === 'result' && res.findings && res.findings.length) {
          const items = res.findings.map(f => {
            const pos = offsetToLineCol(source, f.start);
            return { line: pos.line, col: pos.col, snippet: source.slice(f.start, f.end), message: f.message, suggestions: f.suggestions || [] };
          });
          groups.push({ path, items });
          total += items.length;
        }
      }
      panelState.groups = groups;
      panelState.total = total;
      panelState.scanned = true;
    } catch (e) {
      panelState.status = `Error: ${e.message}`;
    } finally {
      panelState.busy = false;
      updateBadge();
      renderPanel();
    }
  }

  function openTab() {
    renderPanel();
    if (!panelState.scanned && !panelState.busy) scanProject();
  }

  window.GrammarCheck = { checkNow, openTab, scanProject, getState: () => ({ loaded: !!worker, lastVersion, checkCount }) };
})();
