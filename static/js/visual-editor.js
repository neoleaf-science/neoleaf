// Visual (WYSIWYM) block editor for LaTeX files: parses the open Monaco model into
// editable blocks (headings, paragraphs with inline KaTeX/citations/refs, math, tables,
// figures, lists) and applies minimal edits back to Monaco so Undo, BrowserGit and Yjs
// real-time collaboration stay in sync. In a project split with \input/\include it shows the whole
// article, assembled from the main file: the open file is editable and a click on a part of another
// file opens that file in place.
// Classic script: depends on VisualParser, T(), editor, monaco, BrowserGit, Project, PdfView, MathPreview.
(function () {
  'use strict';

  const MODE_KEY = 'neoleaf.editor.mode';
  const WHOLE_KEY = 'neoleaf.visual.whole';
  const tr = (s, ...a) => (typeof T === 'function' ? T(s, ...a) : s);

  const st = {
    mode: 'code',
    doc: null,
    activeId: null,
    applyingFromVisual: false,
    renderTimer: null,
    commitTimer: null,
    pendingCommit: null,
    rawOpen: new Set(),
    headerOpen: false,
    preambleRawOpen: false, // the LaTeX of the front matter is shown: the preamble and the tags before the first section
    imgCache: new Map(), // path -> { url, missing }
    bibCache: null,
    bibCacheAt: 0,
    bibTexts: new Map(),    // path -> text of each .bib, as the last loadBibEntries read it
    refEdit: null,          // { blockId, key, path, text, error, busy } of the reference open for editing
    pop: null,
    floatBar: null,
    savedRange: null,
    whole: true,            // show the whole article assembled from the main file
    assembly: null,         // { items, main, mainDoc, ownDoc } of the last render, or null
    texts: new Map(),       // path -> text of the other files of the article (null = unreadable)
    renderedFile: null,     // the open file of the last render
    lastOwnText: null,      // its text, kept for the next render after a file switch
    pendingFocus: null      // { path, line, top } of a part clicked in another file
  };

  const $ = id => document.getElementById(id);

  function loadPrefMode() {
    try { return localStorage.getItem(MODE_KEY) === 'visual' ? 'visual' : 'code'; } catch (_) { return 'code'; }
  }
  function savePrefMode(m) {
    try { localStorage.setItem(MODE_KEY, m); } catch (_) {}
  }
  function loadPrefWhole() {
    try { return localStorage.getItem(WHOLE_KEY) !== '0'; } catch (_) { return true; }
  }
  function savePrefWhole(on) {
    try { localStorage.setItem(WHOLE_KEY, on ? '1' : '0'); } catch (_) {}
  }

  function isTexFile() {
    if (typeof editor === 'undefined' || !editor) return false;
    const m = editor.getModel();
    if (!m) return false;
    if (m.getLanguageId() === 'latex') return true;
    const f = typeof currentFileId === 'string' ? currentFileId : '';
    return /\.(tex|ltx)$/i.test(f);
  }

  function isActive() {
    return st.mode === 'visual' && isTexFile();
  }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') el.setAttribute('style', v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const k of kids) {
      if (k === null || k === undefined || k === false) continue;
      el.append(typeof k === 'string' ? document.createTextNode(k) : k);
    }
    return el;
  }

  // ------------------------------------------------------------------ project metadata helpers

  async function loadBibEntries(force) {
    if (!force && st.bibCache && Date.now() - st.bibCacheAt < 8000) return st.bibCache;
    const entries = [];
    const seen = new Set();
    const bibTexts = new Map();
    try {
      const texts = (await Project.texts()).files || [];
      for (const f of texts) {
        if (!/\.bib$/i.test(f.path)) continue;
        bibTexts.set(f.path, f.text || '');
        if (window.LD && LD.smart && LD.smart.parseBib) {
          for (const b of LD.smart.parseBib(f.path, f.text)) {
            if (seen.has(b.key)) continue;
            seen.add(b.key);
            entries.push(b);
          }
        }
      }
      // also include \bibitem keys from .tex files if not already in .bib
      if (window.LD && LD.smart && LD.smart.aggregate && editor && editor.getModel()) {
        for (const b of LD.smart.aggregate(editor.getModel()).bib || []) {
          if (seen.has(b.key)) continue;
          seen.add(b.key);
          entries.push(b);
        }
      }
    } catch (_) {}
    st.bibCache = entries;
    st.bibTexts = bibTexts;
    st.bibCacheAt = Date.now();
    return entries;
  }

  function shortCiteLabel(key, entries) {
    const found = (entries || []).find(e => e.key === key);
    if (!found) return key;
    const author = String(found.author || '').trim();
    const year = String(found.year || '').trim();
    if (!author && !year) return key;
    const first = author.split(/\s+and\s+|;/i)[0].trim();
    let surname = first;
    if (first.includes(',')) surname = first.split(',')[0].trim();
    else {
      const parts = first.split(/\s+/).filter(Boolean);
      if (parts.length) surname = parts[parts.length - 1];
    }
    surname = surname.replace(/[{}]/g, '');
    if (surname && year) return `${surname}, ${year}`;
    return surname || key;
  }

  async function loadProjectLabels() {
    const out = [], seen = new Set();
    try {
      const cur = typeof currentFileId === 'string' ? currentFileId : '';
      const files = (await Project.texts()).files || [];
      for (const f of files) {
        if (!/\.(tex|ltx)$/i.test(f.path)) continue;
        const text = f.path === cur && editor ? editor.getValue() : f.text;
        for (const m of String(text || '').matchAll(/\\label\s*\{([^}\n]+)\}/g)) {
          const key = m[1].trim();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          out.push({ key, hint: f.path });
        }
      }
    } catch (_) {}
    return out.slice(0, 600);
  }

  function friendlyRefLabel(key) {
    const k = String(key || '').trim();
    if (/^(tab|tbl|table)[:_-]/i.test(k)) return '→ ' + tr('Table') + ' (' + k.replace(/^(tab|tbl|table)[:_-]/i, '') + ')';
    if (/^(fig|figure|img)[:_-]/i.test(k)) return '→ ' + tr('Figure') + ' (' + k.replace(/^(fig|figure|img)[:_-]/i, '') + ')';
    if (/^(eq|eqn|equation)[:_-]/i.test(k)) return '→ ' + tr('Eq.') + ' (' + k.replace(/^(eq|eqn|equation)[:_-]/i, '') + ')';
    if (/^(sec|chap|ch|subsec)[:_-]/i.test(k)) return '→ ' + tr('Section') + ' (' + k.replace(/^(sec|chap|ch|subsec)[:_-]/i, '') + ')';
    return '→ ' + k;
  }

  async function resolveImageUrl(imgPath) {
    const clean = String(imgPath || '').trim().replace(/^\.\//, '');
    if (!clean) return null;
    if (st.imgCache.has(clean)) return st.imgCache.get(clean);
    if (!window.BrowserGit || !(await BrowserGit.isCloned())) return null;

    const exts = ['', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'];
    const curDir = (typeof currentFileId === 'string' && currentFileId.includes('/'))
      ? currentFileId.slice(0, currentFileId.lastIndexOf('/') + 1) : '';
    const dirs = [''];
    if (curDir) dirs.push(curDir);
    const mainDoc = st.assembly && st.assembly.mainDoc;
    if (mainDoc && st.assembly.main.includes('/')) dirs.push(st.assembly.main.slice(0, st.assembly.main.lastIndexOf('/') + 1));
    for (const pre of [st.doc && st.doc.preamble, mainDoc && mainDoc !== st.doc && mainDoc.preamble]) {
      if (!pre) continue;
      for (const m of pre.matchAll(/\\graphicspath\s*\{((?:\{[^{}]*\}\s*)+)\}/g)) {
        for (const d of m[1].matchAll(/\{([^{}]*)\}/g)) dirs.push(d[1].replace(/^\.\//, ''));
      }
    }

    let foundPath = null;
    let entries = [];
    try { entries = await BrowserGit.listFiles(); } catch (_) {}
    const fileSet = new Set(entries.filter(e => !e.is_folder).map(e => e.path));
    for (const d of dirs) {
      for (const e of exts) {
        const cand = d + clean + e;
        if (fileSet.has(cand)) { foundPath = cand; break; }
      }
      if (foundPath) break;
    }

    if (!foundPath) {
      const res = { url: null, missing: true, resolved: clean };
      st.imgCache.set(clean, res);
      return res;
    }

    if (/\.pdf$/i.test(foundPath)) {
      const res = { url: null, isPdf: true, resolved: foundPath };
      st.imgCache.set(clean, res);
      return res;
    }

    try {
      const bytes = await BrowserGit.readFile(foundPath, 'uint8array');
      const ext = foundPath.split('.').pop().toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const res = { url, resolved: foundPath };
      st.imgCache.set(clean, res);
      return res;
    } catch (_) {
      const res = { url: null, missing: true, resolved: foundPath };
      st.imgCache.set(clean, res);
      return res;
    }
  }

  function clearImageCache() {
    for (const v of st.imgCache.values()) {
      if (v && v.url) { try { URL.revokeObjectURL(v.url); } catch (_) {} }
    }
    st.imgCache.clear();
  }

  // ------------------------------------------------------------------ Monaco edit syncing

  function flushPendingCommit() {
    if (st.commitTimer) { clearTimeout(st.commitTimer); st.commitTimer = null; }
    if (st.pendingCommit) {
      const fn = st.pendingCommit;
      st.pendingCommit = null;
      fn();
    }
  }

  function scheduleCommit(fn) {
    st.pendingCommit = fn;
    if (st.commitTimer) clearTimeout(st.commitTimer);
    st.commitTimer = setTimeout(() => {
      st.commitTimer = null;
      if (st.pendingCommit) {
        const f = st.pendingCommit;
        st.pendingCommit = null;
        f();
      }
    }, 320);
  }

  function applyRangeEdit(startOffset, endOffset, newText, reparse) {
    if (!editor || !editor.getModel()) return;
    const model = editor.getModel();
    const cur = model.getValue().slice(startOffset, endOffset);
    if (cur === newText) return;
    const p1 = model.getPositionAt(startOffset);
    const p2 = model.getPositionAt(endOffset);
    st.applyingFromVisual = true;
    try {
      editor.executeEdits('visual-editor', [{
        range: new monaco.Range(p1.lineNumber, p1.column, p2.lineNumber, p2.column),
        text: newText,
        forceMoveMarkers: true
      }]);
      if (typeof markPdfStale === 'function') markPdfStale();
    } finally {
      st.applyingFromVisual = false;
    }
    if (reparse) {
      renderFromModel();
    } else if (st.doc) {
      const delta = newText.length - (endOffset - startOffset);
      const src = model.getValue();
      const starts = [];
      starts.push(0);
      for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
      const lineOf = off => {
        let lo = 0, hi = starts.length - 1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (starts[mid] <= off) lo = mid + 1; else hi = mid - 1; }
        return Math.max(1, hi + 1);
      };
      for (const b of st.doc.blocks) {
        if (b.startOffset === startOffset && b.endOffset === endOffset) {
          b.endOffset += delta;
          b.raw = newText;
          b.startLine = lineOf(b.startOffset);
          b.endLine = lineOf(Math.max(b.startOffset, b.endOffset - 1));
        } else if (b.startOffset >= endOffset) {
          b.startOffset += delta;
          b.endOffset += delta;
          b.startLine = lineOf(b.startOffset);
          b.endLine = lineOf(Math.max(b.startOffset, b.endOffset - 1));
        }
      }
      st.doc.bodyEnd += delta;
      if (startOffset < st.doc.preambleEnd) {
        st.doc.preambleEnd += delta;
        st.doc.preamble = src.slice(0, st.doc.preambleEnd);
      }
      if (st.doc.meta) {
        for (const k of Object.keys(st.doc.meta)) {
          const m = st.doc.meta[k];
          if (m.innerStart === startOffset && m.innerEnd === endOffset) {
            m.innerEnd += delta;
            m.end += delta;
            m.value = newText;
          } else if (m.start >= endOffset) {
            m.start += delta;
            m.end += delta;
            m.innerStart += delta;
            m.innerEnd += delta;
          }
        }
      }
    }
  }

  function commitBlock(block, newRaw, reparse) {
    applyRangeEdit(block.startOffset, block.endOffset, newRaw, !!reparse);
  }

  function insertAfterBlock(block, insertedRaw, focusNew) {
    flushPendingCommit();
    if (!editor || !editor.getModel()) return;
    const model = editor.getModel();
    const pos = block ? block.endOffset : (st.doc ? st.doc.bodyEnd : model.getValue().length);
    const prefix = block ? '\n\n' : (st.doc && st.doc.hasDocument ? '\n' : '');
    const suffix = (!block && st.doc && st.doc.hasDocument) ? '\n' : '';
    const text = prefix + insertedRaw + suffix;
    const targetOffset = pos + prefix.length;
    applyRangeEdit(pos, pos, text, true);
    if (focusNew && st.doc) {
      const hit = st.doc.blocks.find(b => b.startOffset === targetOffset) || st.doc.blocks[st.doc.blocks.length - 1];
      if (hit) focusBlock(hit.id);
    }
  }

  function deleteBlock(block) {
    flushPendingCommit();
    if (!editor || !editor.getModel() || !block) return;
    const src = editor.getModel().getValue();
    let start = block.startOffset;
    let end = block.endOffset;
    // Also clean surrounding blank lines neatly
    while (end < src.length && (src[end] === ' ' || src[end] === '\t')) end++;
    if (src[end] === '\n') {
      end++;
      if (src[end] === '\n') end++;
    } else if (start > 0 && src[start - 1] === '\n') {
      start--;
    }
    const idx = st.doc ? st.doc.blocks.indexOf(block) : -1;
    applyRangeEdit(start, end, '', true);
    if (st.doc && st.doc.blocks.length) {
      const next = st.doc.blocks[Math.min(idx, st.doc.blocks.length - 1)];
      if (next) setActiveBlock(next.id);
    }
  }

  // ------------------------------------------------------------------ inline DOM <-> AST

  function renderInlineNodes(container, nodes, bibEntries) {
    container.textContent = '';
    for (const n of nodes) {
      container.append(buildInlineNode(n, bibEntries));
    }
  }

  function buildInlineNode(n, bibEntries) {
    if (n.type === 'text') return document.createTextNode(n.text);
    if (n.type === 'bold') {
      const el = document.createElement('strong');
      for (const c of n.children || []) el.append(buildInlineNode(c, bibEntries));
      return el;
    }
    if (n.type === 'italic') {
      const el = document.createElement('em');
      el.dataset.cmd = n.cmd || 'textit';
      for (const c of n.children || []) el.append(buildInlineNode(c, bibEntries));
      return el;
    }
    if (n.type === 'underline') {
      const el = document.createElement('u');
      for (const c of n.children || []) el.append(buildInlineNode(c, bibEntries));
      return el;
    }
    if (n.type === 'smallcaps') {
      // \textsc: real small caps, like the PDF; the span round-trips back to \textsc{}.
      const el = h('span', { class: 've-sc', 'data-cmd': 'textsc' });
      for (const c of n.children || []) el.append(buildInlineNode(c, bibEntries));
      return el;
    }
    if (n.type === 'styled') {
      const el = h('span', { class: 've-styled ve-cmd-' + n.cmd, 'data-cmd': n.cmd });
      for (const c of n.children || []) el.append(buildInlineNode(c, bibEntries));
      return el;
    }
    if (n.type === 'code') {
      const el = document.createElement('code');
      for (const c of n.children || []) el.append(buildInlineNode(c, bibEntries));
      return el;
    }
    if (n.type === 'math') {
      const span = h('span', {
        class: 've-tok ve-tok-math',
        contenteditable: 'false',
        'data-tok': 'math',
        'data-delim': n.delim || '$',
        'data-tex': n.tex || '',
        title: n.tex || ''
      }, '$' + (n.tex || '') + '$');
      if (window.MathPreview && MathPreview.render) {
        MathPreview.render({ source: n.tex || '', display: false }).then(html => {
          if (html && span.isConnected) span.innerHTML = html;
        }).catch(() => {});
      }
      return span;
    }
    if (n.type === 'cite') {
      const keys = n.keys || [];
      const text = '[' + keys.map(k => shortCiteLabel(k, bibEntries)).join('; ') + ']';
      const tips = keys.map(k => {
        const b = (bibEntries || []).find(x => x.key === k);
        return b && b.title ? `${k}: ${b.title}` : k;
      }).join('\n');
      return h('span', {
        class: 've-tok ve-tok-cite',
        contenteditable: 'false',
        'data-tok': 'cite',
        'data-cmd': n.cmd || 'cite',
        'data-opts': JSON.stringify(n.opts || []),
        'data-keys': keys.join(','),
        title: tips
      }, text);
    }
    if (n.type === 'ref') {
      const keys = n.keys || [];
      const text = keys.map(friendlyRefLabel).join(', ');
      return h('span', {
        class: 've-tok ve-tok-ref',
        contenteditable: 'false',
        'data-tok': 'ref',
        'data-cmd': n.cmd || 'ref',
        'data-keys': keys.join(','),
        title: '\\' + (n.cmd || 'ref') + '{' + keys.join(', ') + '}'
      }, text);
    }
    if (n.type === 'rawtex') {
      if (n.spaceLike) {
        return h('span', {
          class: 've-tok ve-tok-space',
          contenteditable: 'false',
          'data-tok': 'rawtex',
          'data-tex': n.tex || '~',
          title: '~'
        }, '\u00A0');
      }
      return h('span', {
        class: 've-tok ve-tok-tex',
        contenteditable: 'false',
        'data-tok': 'rawtex',
        'data-tex': n.tex || '',
        title: n.tex || ''
      }, n.label || n.tex || '');
    }
    return document.createTextNode('');
  }

  function domToInlineNodes(el) {
    const nodes = [];
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (child.nodeValue) nodes.push({ type: 'text', text: child.nodeValue });
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tok = child.dataset && child.dataset.tok;
      if (tok === 'math') {
        nodes.push({ type: 'math', delim: child.dataset.delim || '$', tex: child.dataset.tex || '' });
        continue;
      }
      if (tok === 'cite') {
        let opts = [];
        try { opts = JSON.parse(child.dataset.opts || '[]'); } catch (_) {}
        const keys = (child.dataset.keys || '').split(',').map(s => s.trim()).filter(Boolean);
        nodes.push({ type: 'cite', cmd: child.dataset.cmd || 'cite', opts, keys });
        continue;
      }
      if (tok === 'ref') {
        const keys = (child.dataset.keys || '').split(',').map(s => s.trim()).filter(Boolean);
        nodes.push({ type: 'ref', cmd: child.dataset.cmd || 'ref', keys });
        continue;
      }
      if (tok === 'rawtex') {
        nodes.push({ type: 'rawtex', tex: child.dataset.tex || '' });
        continue;
      }
      const tag = child.tagName;
      if (tag === 'BR') {
        nodes.push({ type: 'text', text: '\n' });
      } else if (tag === 'STRONG' || tag === 'B') {
        nodes.push({ type: 'bold', children: domToInlineNodes(child) });
      } else if (tag === 'EM' || tag === 'I') {
        nodes.push({ type: 'italic', cmd: (child.dataset && child.dataset.cmd) || 'textit', children: domToInlineNodes(child) });
      } else if (tag === 'U') {
        nodes.push({ type: 'underline', children: domToInlineNodes(child) });
      } else if (tag === 'CODE') {
        nodes.push({ type: 'code', children: domToInlineNodes(child) });
      } else if (tag === 'SPAN' && child.dataset && child.dataset.cmd === 'textsc') {
        nodes.push({ type: 'smallcaps', children: domToInlineNodes(child) });
      } else if (tag === 'SPAN' && child.dataset && VisualParser.STYLE_WRAP_CMDS.has(child.dataset.cmd)) {
        nodes.push({ type: 'styled', cmd: child.dataset.cmd, children: domToInlineNodes(child) });
      } else if (tag === 'SPAN' && child.style && (child.style.fontWeight === 'bold' || Number(child.style.fontWeight) >= 600)) {
        nodes.push({ type: 'bold', children: domToInlineNodes(child) });
      } else if (tag === 'SPAN' && child.style && child.style.fontStyle === 'italic') {
        nodes.push({ type: 'italic', cmd: 'textit', children: domToInlineNodes(child) });
      } else {
        nodes.push(...domToInlineNodes(child));
      }
    }
    return nodes;
  }

  function serializeEditableEl(el) {
    return VisualParser.serializeInline(domToInlineNodes(el)).trim();
  }

  // ------------------------------------------------------------------ popovers (cite, ref, math, image)

  function closePop() {
    if (st.pop) { st.pop.remove(); st.pop = null; }
  }

  function saveCaretIfInside(container) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (container && container.contains(r.commonAncestorContainer)) {
      st.savedRange = r.cloneRange();
      return st.savedRange;
    }
    return null;
  }

  function insertNodeAtEditable(editable, node) {
    editable.focus();
    const sel = window.getSelection();
    let range = st.savedRange;
    if (!range || !editable.contains(range.commonAncestorContainer)) {
      if (sel && sel.rangeCount && editable.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        range = sel.getRangeAt(0);
      } else {
        range = document.createRange();
        range.selectNodeContents(editable);
        range.collapse(false);
      }
    }
    range.deleteContents();
    range.insertNode(node);
    const space = document.createTextNode(' ');
    node.after(space);
    range.setStartAfter(space);
    range.collapse(true);
    if (sel) { sel.removeAllRanges(); sel.addRange(range); }
    st.savedRange = null;
    editable.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function openPop(anchor, builder, cls) {
    closePop();
    const pop = h('div', { class: 've-pop ' + (cls || ''), 'data-no-i18n': true });
    builder(pop);
    document.body.append(pop);
    st.pop = pop;
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth || 360;
    const ph = pop.offsetHeight || 280;
    let top = r.bottom + 6;
    if (top + ph > window.innerHeight - 10) top = Math.max(8, r.top - ph - 6);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 10));
    pop.style.top = top + 'px';
    pop.style.left = left + 'px';
    return pop;
  }

  function openCitePicker(anchor, onPick, existingKeys) {
    const activeEditable = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ve-editable')
      ? document.activeElement : null;
    if (activeEditable) saveCaretIfInside(activeEditable);

    openPop(anchor, pop => {
      const head = h('div', { class: 've-pop-head' },
        h('span', null, tr('Cite from bibliography')),
        h('button', { type: 'button', class: 've-pop-close', onclick: closePop }, '×')
      );
      const search = h('input', { type: 'search', class: 'form-control ve-pop-search', placeholder: tr('Search author, title or key...') });
      const hint = h('div', { class: 've-pop-hint' }, tr('Only works already in the project bibliography appear here.'));
      const list = h('div', { class: 've-pop-list' }, h('div', { class: 've-pop-empty' }, tr('Loading...')));
      const foot = h('div', { class: 've-pop-foot' },
        h('button', {
          type: 'button',
          class: 'btn',
          onclick: () => { closePop(); if (typeof switchTab === 'function') switchTab('refs'); }
        }, tr('Search papers to cite...'))
      );
      pop.append(head, search, hint, list, foot);

      let all = [];
      const draw = () => {
        const q = search.value.trim().toLowerCase();
        list.textContent = '';
        const rows = all.filter(b => {
          if (!q) return true;
          return (b.key + ' ' + b.author + ' ' + b.title + ' ' + b.year + ' ' + b.venue).toLowerCase().includes(q);
        }).slice(0, 60);
        if (!rows.length) {
          list.append(h('div', { class: 've-pop-empty' }, all.length ? tr('Nothing found.') : tr('No .bib entry found in the project.')));
          return;
        }
        for (const b of rows) {
          const isCur = existingKeys && existingKeys.includes(b.key);
          const lbl = shortCiteLabel(b.key, all);
          const row = h('button', {
            type: 'button',
            class: 've-pop-row' + (isCur ? ' active' : ''),
            onclick: () => { closePop(); onPick(b.key, all); }
          },
            h('div', { class: 've-pop-row-main' }, lbl !== b.key ? `${lbl} (${b.key})` : b.key),
            b.title ? h('div', { class: 've-pop-row-sub' }, b.title) : null
          );
          list.append(row);
        }
      };
      search.addEventListener('input', draw);
      loadBibEntries(true).then(res => { all = res; draw(); });
      setTimeout(() => search.focus(), 0);
    }, 've-pop-wide');
  }

  function openRefPicker(anchor, onPick) {
    const activeEditable = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ve-editable')
      ? document.activeElement : null;
    if (activeEditable) saveCaretIfInside(activeEditable);

    openPop(anchor, pop => {
      const head = h('div', { class: 've-pop-head' },
        h('span', null, tr('Reference a label')),
        h('button', { type: 'button', class: 've-pop-close', onclick: closePop }, '×')
      );
      const search = h('input', { type: 'search', class: 'form-control ve-pop-search', placeholder: tr('Filter...') });
      const list = h('div', { class: 've-pop-list' }, h('div', { class: 've-pop-empty' }, tr('Loading...')));
      pop.append(head, search, list);

      let all = [];
      const draw = () => {
        const q = search.value.trim().toLowerCase();
        list.textContent = '';
        const rows = all.filter(r => !q || (r.key + ' ' + r.hint).toLowerCase().includes(q)).slice(0, 60);
        if (!rows.length) {
          list.append(h('div', { class: 've-pop-empty' }, all.length ? tr('Nothing found.') : tr('No \\label found in the project.')));
          return;
        }
        for (const r of rows) {
          list.append(h('button', {
            type: 'button',
            class: 've-pop-row',
            onclick: () => { closePop(); onPick(r.key); }
          },
            h('div', { class: 've-pop-row-main' }, friendlyRefLabel(r.key)),
            h('div', { class: 've-pop-row-sub' }, `${r.key} · ${r.hint}`)
          ));
        }
      };
      search.addEventListener('input', draw);
      loadProjectLabels().then(res => { all = res; draw(); });
      setTimeout(() => search.focus(), 0);
    }, 've-pop-wide');
  }

  function openInlineMathEditor(span, onUpdate, onDelete) {
    openPop(span, pop => {
      const inp = h('input', { type: 'text', class: 'form-control', value: span.dataset.tex || '', placeholder: 'E = mc^2' });
      const prev = h('div', { class: 've-math-live-prev' });
      const updatePrev = () => {
        if (window.MathPreview && MathPreview.render) {
          MathPreview.render({ source: inp.value, display: false }).then(html => {
            if (html) prev.innerHTML = html;
            else prev.textContent = inp.value;
          }).catch(() => { prev.textContent = inp.value; });
        } else prev.textContent = inp.value;
      };
      inp.addEventListener('input', updatePrev);
      const save = () => { closePop(); onUpdate(inp.value); };
      inp.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
        if (e.key === 'Escape') closePop();
      });
      pop.append(
        h('div', { class: 've-pop-head' },
          h('span', null, tr('Inline formula')),
          h('button', { type: 'button', class: 've-pop-close', onclick: closePop }, '×')
        ),
        inp,
        prev,
        h('div', { class: 've-pop-foot' },
          h('button', { type: 'button', class: 'btn', onclick: () => { closePop(); onDelete(); } }, tr('Delete')),
          h('button', { type: 'button', class: 'btn btn-primary', onclick: save }, tr('Apply'))
        )
      );
      updatePrev();
      setTimeout(() => { inp.focus(); inp.select(); }, 0);
    });
  }

  function openRawChipEditor(span, onUpdate, onDelete) {
    openPop(span, pop => {
      const inp = h('input', { type: 'text', class: 'form-control', value: span.dataset.tex || '' });
      const save = () => { closePop(); onUpdate(inp.value); };
      inp.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
        if (e.key === 'Escape') closePop();
      });
      pop.append(
        h('div', { class: 've-pop-head' },
          h('span', null, 'LaTeX'),
          h('button', { type: 'button', class: 've-pop-close', onclick: closePop }, '×')
        ),
        inp,
        h('div', { class: 've-pop-foot' },
          h('button', { type: 'button', class: 'btn', onclick: () => { closePop(); onDelete(); } }, tr('Delete')),
          h('button', { type: 'button', class: 'btn btn-primary', onclick: save }, tr('Apply'))
        )
      );
      setTimeout(() => { inp.focus(); inp.select(); }, 0);
    });
  }

  function openImagePicker(anchor, onPick) {
    openPop(anchor, pop => {
      const head = h('div', { class: 've-pop-head' },
        h('span', null, tr('Project images')),
        h('button', { type: 'button', class: 've-pop-close', onclick: closePop }, '×')
      );
      const fileInp = h('input', { type: 'file', accept: 'image/*,.pdf', style: 'display:none' });
      const upBtn = h('button', {
        type: 'button',
        class: 'btn ve-pop-upload',
        onclick: () => fileInp.click()
      }, '⬆ ' + tr('Upload image...'));
      fileInp.addEventListener('change', async () => {
        const f = fileInp.files && fileInp.files[0];
        if (!f) return;
        closePop();
        try {
          const path = await uploadProjectImage(f);
          if (path) onPick(path);
        } catch (e) {
          alert(tr('Could not upload the image: {0}', (e && e.message) || String(e)));
        }
      });
      const search = h('input', { type: 'search', class: 'form-control ve-pop-search', placeholder: tr('Filter...') });
      const list = h('div', { class: 've-pop-list' }, h('div', { class: 've-pop-empty' }, tr('Loading...')));
      pop.append(head, upBtn, fileInp, search, list);

      let all = [];
      const draw = () => {
        const q = search.value.trim().toLowerCase();
        list.textContent = '';
        const rows = all.filter(p => !q || p.toLowerCase().includes(q)).slice(0, 60);
        if (!rows.length) {
          list.append(h('div', { class: 've-pop-empty' }, all.length ? tr('Nothing found.') : tr('No image in the project yet: upload one.')));
          return;
        }
        for (const p of rows) {
          list.append(h('button', { type: 'button', class: 've-pop-row', onclick: () => { closePop(); onPick(p); } },
            h('div', { class: 've-pop-row-main' }, p)
          ));
        }
      };
      search.addEventListener('input', draw);
      (async () => {
        try {
          const entries = await BrowserGit.listFiles();
          all = entries.filter(e => !e.is_folder && /\.(png|jpe?g|gif|svg|webp|pdf)$/i.test(e.name) && !/^\.(git|neoleaf)(\/|$)/.test(e.path)).map(e => e.path);
        } catch (_) {}
        draw();
      })();
      setTimeout(() => search.focus(), 0);
    }, 've-pop-wide');
  }

  async function uploadProjectImage(file) {
    if (!window.BrowserGit) return null;
    const IMG_DIRS = ['images', 'imagens', 'img', 'figures', 'figuras', 'fig'];
    const all = await BrowserGit.listFiles();
    const dirs = all.filter(f => f.is_folder).map(f => f.path);
    let dir = 'images';
    for (const d of IMG_DIRS) { const hit = dirs.find(x => x.toLowerCase() === d); if (hit) { dir = hit; break; } }
    if (dir === 'images') {
      const withImg = all.find(f => !f.is_folder && /\.(png|jpe?g|gif|svg|webp)$/i.test(f.name) && f.path.includes('/'));
      if (withImg) dir = withImg.path.slice(0, withImg.path.lastIndexOf('/'));
    }
    const clean = file.name.replace(/[^A-Za-z0-9._-]+/g, '_');
    const taken = new Set(all.map(f => f.path));
    let name = clean, i = 1;
    while (taken.has(dir + '/' + name)) {
      const dot = clean.lastIndexOf('.');
      name = (dot > 0 ? clean.slice(0, dot) : clean) + '-' + (++i) + (dot > 0 ? clean.slice(dot) : '');
    }
    const target = dir + '/' + name;
    await BrowserGit.writeFile(target, new Uint8Array(await file.arrayBuffer()));
    st.imgCache.delete(target);
    if (window.FT && FT.refresh) await FT.refresh();
    return target;
  }

  // ------------------------------------------------------------------ block actions & floating bar

  function activeBlock() {
    if (!st.doc || !st.activeId) return null;
    return st.doc.blocks.find(b => b.id === st.activeId) || null;
  }

  function setActiveBlock(blockId) {
    st.activeId = blockId;
    const host = $('visual-editor');
    if (!host) return;
    host.querySelectorAll('.ve-block.active').forEach(el => el.classList.remove('active'));
    const el = host.querySelector(`.ve-block[data-block-id="${blockId}"]`);
    if (el) {
      el.classList.add('active');
      dockFloatBar(el);
    } else if (st.floatBar) {
      st.floatBar.style.display = 'none';
    }
  }

  function focusBlock(blockId) {
    setActiveBlock(blockId);
    const host = $('visual-editor');
    if (!host) return;
    const el = host.querySelector(`.ve-block[data-block-id="${blockId}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const ed = el.querySelector('.ve-editable, .ve-cell-input, .ve-caption-input, textarea');
    if (ed) setTimeout(() => ed.focus(), 0);
  }

  function buildFloatBar() {
    if (st.floatBar) return st.floatBar;
    const bar = h('div', { class: 've-float-bar', style: 'display:none', 'data-no-i18n': true });
    bar.addEventListener('mousedown', e => {
      // Preserve caret when clicking toolbar buttons inside an editable block
      if (e.target.closest('button')) e.preventDefault();
    });

    const btn = (id, icon, label, fn, cls) => h('button', {
      type: 'button',
      class: 've-fbtn' + (cls ? ' ' + cls : ''),
      'data-action': id,
      title: label,
      onclick: () => fn(bar.querySelector(`[data-action="${id}"]`))
    }, h('span', { class: 've-ficon' }, icon), h('span', null, label));

    bar.append(
      btn('cite', '”', tr('Cite'), a => {
        const b = activeBlock();
        const ed = activeEditableEl();
        openCitePicker(a, (key, entries) => {
          if (ed) {
            insertNodeAtEditable(ed, buildInlineNode({ type: 'cite', cmd: 'cite', opts: [], keys: [key] }, entries));
          } else if (b && b.type === 'paragraph') {
            commitBlock(b, b.raw + ' \\cite{' + key + '}', true);
          }
        });
      }),
      btn('para', '+', tr('Paragraph'), () => {
        insertAfterBlock(activeBlock(), tr('New paragraph.'), true);
      }),
      btn('sec', 'H', tr('Section'), () => {
        insertAfterBlock(activeBlock(), `\\section{${tr('New section')}}`, true);
      }),
      btn('fig', '🖼', tr('Figure'), a => {
        openImagePicker(a, path => {
          const base = path.replace(/^.*\//, '').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase() || 'image';
          const tex = `\\begin{figure}[htbp]\n\t\\centering\n\t\\includegraphics[width=0.8\\linewidth]{${path}}\n\t\\caption{${tr('Caption')}}\n\t\\label{fig:${base}}\n\\end{figure}`;
          insertAfterBlock(activeBlock(), tex, true);
        });
      }),
      btn('tbl', '⊞', tr('Table'), () => {
        const tex = [
          '\\begin{table}[htbp]',
          '\t\\centering',
          `\t\\caption{${tr('Caption')}}`,
          '\t\\label{tab:table}',
          '\t\\begin{tabular}{lcc}',
          '\t\t\\hline',
          `\t\t${tr('Column 1')} & ${tr('Column 2')} & ${tr('Column 3')} \\\\`,
          '\t\t\\hline',
          '\t\t &  &  \\\\',
          '\t\t &  &  \\\\',
          '\t\t\\hline',
          '\t\\end{tabular}',
          '\\end{table}'
        ].join('\n');
        insertAfterBlock(activeBlock(), tex, true);
      }),
      btn('math', '∑', tr('Math'), () => {
        insertAfterBlock(activeBlock(), '\\[\nE = mc^2\n\\]', true);
      }),
      window.AIChat ? btn('ai', '✨', tr('AI'), () => askAiForBlock(activeBlock())) : null,
      btn('pdf', '📄', 'PDF', () => locateBlockInPdf(activeBlock())),
      btn('latex', '👁', 'LaTeX', () => {
        const b = activeBlock();
        if (!b) return;
        flushPendingCommit();
        if (st.rawOpen.has(b.id)) st.rawOpen.delete(b.id);
        else st.rawOpen.add(b.id);
        renderBlocks();
        setActiveBlock(b.id);
      }),
      btn('del', '🗑', tr('Delete'), () => deleteBlock(activeBlock()), 'danger')
    );

    st.floatBar = bar;
    return bar;
  }

  function dockFloatBar(blockEl) {
    const bar = buildFloatBar();
    const host = $('visual-editor');
    const canvas = host && host.querySelector('.ve-canvas');
    if (!canvas || !blockEl) return;
    if (bar.parentElement !== canvas) canvas.append(bar);
    bar.style.display = 'flex';
    const top = Math.max(8, blockEl.offsetTop - bar.offsetHeight - 6);
    const left = Math.max(12, Math.min(blockEl.offsetLeft, canvas.clientWidth - bar.offsetWidth - 12));
    bar.style.top = top + 'px';
    bar.style.left = left + 'px';
  }

  function activeEditableEl() {
    const host = $('visual-editor');
    if (!host) return null;
    const ae = document.activeElement;
    if (ae && host.contains(ae) && ae.classList.contains('ve-editable')) return ae;
    const act = activeBlock();
    if (!act) return null;
    const el = host.querySelector(`.ve-block[data-block-id="${act.id}"] .ve-editable`);
    return el || null;
  }

  function locateBlockInPdf(block) {
    if (!block || !window.PdfView || !editor) return;
    const line = block.type === 'table' || block.type === 'figure'
      ? Math.min(block.endLine, block.startLine + 1)
      : block.startLine;
    editor.setPosition({ lineNumber: line, column: 1 });
    PdfView.locate();
  }

  function askAiForBlock(block) {
    if (!block || !window.AIChat || !editor) return;
    const path = typeof currentFileId === 'string' ? currentFileId : 'main.tex';
    const passage = { path, from: block.startLine, to: block.endLine, text: block.raw };
    if (typeof switchTab === 'function') switchTab('ai');
    const s = window.AISettings && AISettings.get();
    if (!s) return;
    const excerpt = block.raw.length > 160 ? block.raw.slice(0, 160) + '…' : block.raw;
    AIChat.ask(
      'Improve the clarity, academic tone and grammar of this passage, proposing the replacement with add_suggestion.',
      { passage, display: '✨ ' + tr('Improve passage') + '\n📎 ' + path + ':' + block.startLine + '-' + block.endLine + '\n' + excerpt }
    );
  }

  // ------------------------------------------------------------------ editable paragraph / text helpers

  function bindEditable(el, block, onSerialize, opts) {
    opts = opts || {};
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('data-no-i18n', '');
    el.spellcheck = true;

    el.addEventListener('focus', () => setActiveBlock(block.id));

    el.addEventListener('input', () => {
      scheduleCommit(() => {
        const nextRaw = onSerialize(el);
        commitBlock(block, nextRaw, false);
      });
    });

    el.addEventListener('blur', () => {
      flushPendingCommit();
    });

    el.addEventListener('paste', e => {
      e.preventDefault();
      const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
      if (!text) return;
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const r = sel.getRangeAt(0);
      r.deleteContents();
      const tn = document.createTextNode(text.replace(/\r?\n+/g, ' '));
      r.insertNode(tn);
      r.setStartAfter(tn);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    el.addEventListener('click', e => {
      const tok = e.target.closest('.ve-tok');
      if (!tok) return;
      e.preventDefault();
      e.stopPropagation();
      const kind = tok.dataset.tok;
      if (kind === 'cite') {
        const curKeys = (tok.dataset.keys || '').split(',').map(s => s.trim()).filter(Boolean);
        openCitePicker(tok, (newKey, entries) => {
          tok.dataset.keys = newKey;
          tok.textContent = '[' + shortCiteLabel(newKey, entries) + ']';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }, curKeys);
      } else if (kind === 'ref') {
        openRefPicker(tok, newKey => {
          tok.dataset.keys = newKey;
          tok.textContent = friendlyRefLabel(newKey);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        });
      } else if (kind === 'math') {
        openInlineMathEditor(tok, newTex => {
          tok.dataset.tex = newTex;
          tok.title = newTex;
          tok.textContent = '$' + newTex + '$';
          if (window.MathPreview && MathPreview.render) {
            MathPreview.render({ source: newTex, display: false }).then(html => {
              if (html && tok.isConnected) tok.innerHTML = html;
            }).catch(() => {});
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }, () => {
          tok.remove();
          el.dispatchEvent(new Event('input', { bubbles: true }));
        });
      } else if (kind === 'rawtex') {
        openRawChipEditor(tok, newTex => {
          tok.dataset.tex = newTex;
          tok.title = newTex;
          tok.textContent = newTex;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }, () => {
          tok.remove();
          el.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
    });

    el.addEventListener('keydown', e => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key === 'Enter') {
        e.preventDefault();
        flushPendingCommit();
        if (typeof recompileLatex === 'function') recompileLatex(e);
        return;
      }
      if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        document.execCommand('bold', false);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      if (mod && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        document.execCommand('italic', false);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && opts.onEnter) {
        e.preventDefault();
        opts.onEnter(e);
      } else if (e.key === 'Backspace' && opts.onEmptyBackspace && !el.textContent.trim() && !el.querySelector('.ve-tok')) {
        e.preventDefault();
        opts.onEmptyBackspace(e);
      }
    });
  }

  // ------------------------------------------------------------------ block card renderers

  function renderRawEditor(block, labelText, hasVisual) {
    const ta = h('textarea', { class: 've-raw-ta', 'data-no-i18n': true, rows: Math.min(18, Math.max(3, block.raw.split('\n').length + 1)) });
    ta.value = block.raw;
    ta.addEventListener('focus', () => setActiveBlock(block.id));
    ta.addEventListener('input', () => {
      ta.rows = Math.min(22, Math.max(3, ta.value.split('\n').length + 1));
      scheduleCommit(() => commitBlock(block, ta.value, false));
    });
    ta.addEventListener('blur', flushPendingCommit);
    const backBtn = block.type !== 'raw' || hasVisual
      ? h('button', {
        type: 'button',
        class: 've-card-btn',
        onclick: () => { flushPendingCommit(); st.rawOpen.delete(block.id); renderFromModel(); setActiveBlock(block.id); }
      }, tr('Visual'))
      : null;

    return h('div', { class: 've-card ve-card-raw' },
      h('div', { class: 've-card-head' },
        h('span', { class: 've-card-kind' }, labelText || 'LaTeX'),
        h('div', { class: 've-card-actions' }, backBtn)
      ),
      ta
    );
  }

  function renderHeadingBlock(block, bibEntries) {
    const levelNames = {
      part: tr('Part'),
      chapter: tr('Chapter'),
      section: tr('Section'),
      subsection: tr('Subsection'),
      subsubsection: tr('Subsubsection'),
      paragraph: tr('Paragraph heading')
    };
    const sel = h('select', {
      class: 've-level-sel',
      title: tr('Heading level'),
      onchange: () => {
        block.cmd = sel.value;
        block.level = VisualParser.HEADING_LEVELS[block.cmd];
        commitBlock(block, VisualParser.serializeBlock(block), true);
      }
    }, ...Object.keys(levelNames).map(k => h('option', { value: k, selected: block.cmd === k }, levelNames[k])));

    const ed = h('div', { class: 've-editable ve-heading-text ve-lv-' + Math.min(4, block.level || 2) });
    renderInlineNodes(ed, VisualParser.parseInline(block.title), bibEntries);
    bindEditable(ed, block, el => {
      block.title = serializeEditableEl(el);
      return VisualParser.serializeBlock(block);
    }, {
      onEnter: () => insertAfterBlock(block, tr('New paragraph.'), true)
    });

    const lblBadge = block.label
      ? h('span', { class: 've-label-pill', title: '\\label{' + block.label + '}', 'data-no-i18n': true }, '#' + block.label)
      : null;

    return h('div', { class: 've-heading-wrap' },
      h('div', { class: 've-block-label' }, sel, lblBadge),
      ed
    );
  }

  function renderParagraphBlock(block, bibEntries) {
    const ed = h('div', { class: 've-editable ve-para-text' });
    renderInlineNodes(ed, VisualParser.parseInline(block.text), bibEntries);
    bindEditable(ed, block, el => {
      block.text = serializeEditableEl(el);
      return block.text;
    }, {
      onEnter: () => {
        flushPendingCommit();
        // Split paragraph at caret into two blocks
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          insertAfterBlock(block, '', true);
          return;
        }
        const range = sel.getRangeAt(0);
        const afterRange = document.createRange();
        afterRange.selectNodeContents(ed);
        afterRange.setStart(range.endContainer, range.endOffset);
        const frag = afterRange.extractContents();
        const tmp = document.createElement('div');
        tmp.append(frag);
        const firstText = serializeEditableEl(ed) || tr('Paragraph');
        const secondText = serializeEditableEl(tmp) || tr('New paragraph.');
        commitBlock(block, firstText + '\n\n' + secondText, true);
        if (st.doc) {
          const hit = st.doc.blocks.find(b => b.startOffset > block.startOffset);
          if (hit) focusBlock(hit.id);
        }
      },
      onEmptyBackspace: () => deleteBlock(block)
    });
    return ed;
  }

  function renderKeywordsBlock(block) {
    const ed = h('div', { class: 've-editable ve-kw-text' });
    ed.textContent = block.content;
    bindEditable(ed, block, el => {
      block.content = VisualParser.escapePlainText(el.textContent.trim());
      return VisualParser.serializeBlock(block);
    }, { onEnter: () => insertAfterBlock(block, tr('New paragraph.'), true) });
    return h('div', { class: 've-kw-wrap' },
      h('div', { class: 've-block-label' }, tr('KEYWORDS')),
      ed
    );
  }

  // "ABSTRACT" for \begin{abstract}; the document's own word for resumo/resumen, or the heading given as \begin{resumo}[...]
  function abstractLabel(block) {
    const own = block.opt ? cleanTexText(block.opt) : (block.env && block.env !== 'abstract' ? block.env : '');
    return own
      ? h('span', { class: 've-card-kind', 'data-no-i18n': true }, own.toUpperCase())
      : h('span', { class: 've-card-kind' }, tr('ABSTRACT'));
  }

  function renderAbstractBlock(block, bibEntries) {
    const ed = h('div', { class: 've-editable ve-para-text' });
    renderInlineNodes(ed, VisualParser.parseInline(block.content), bibEntries);
    bindEditable(ed, block, el => {
      block.content = serializeEditableEl(el);
      return VisualParser.serializeBlock(block);
    });
    return h('div', { class: 've-card' },
      h('div', { class: 've-card-head' }, abstractLabel(block)),
      ed
    );
  }

  function renderMathBlock(block) {
    const preview = h('div', { class: 've-math-display', 'data-no-i18n': true }, block.latex);
    const renderKatex = src => {
      if (window.MathPreview && MathPreview.render) {
        const env = block.env;
        const bare = env === '\\[' || env === '$$' || env === 'equation' || env === 'equation*' || env === 'displaymath';
        const wrapped = bare ? src : `\\begin{${env}}${src}\\end{${env}}`;
        MathPreview.render({ source: wrapped, display: true }).then(html => {
          if (html && preview.isConnected) preview.innerHTML = html;
          else preview.textContent = src;
        }).catch(() => { preview.textContent = src; });
      }
    };
    renderKatex(block.latex);

    const editBox = h('div', { class: 've-math-edit-box', style: 'display:none' });
    const ta = h('textarea', { class: 've-raw-ta', rows: Math.min(8, Math.max(2, block.latex.split('\n').length)), 'data-no-i18n': true });
    ta.value = block.latex;
    ta.addEventListener('input', () => {
      block.latex = ta.value;
      renderKatex(ta.value);
      scheduleCommit(() => commitBlock(block, VisualParser.serializeBlock(block), false));
    });
    ta.addEventListener('blur', () => { flushPendingCommit(); });
    editBox.append(ta);

    preview.addEventListener('click', () => {
      setActiveBlock(block.id);
      const open = editBox.style.display === 'none';
      editBox.style.display = open ? 'block' : 'none';
      if (open) ta.focus();
    });

    return h('div', { class: 've-card ve-card-math' },
      h('div', { class: 've-card-head' },
        h('span', { class: 've-card-kind' }, '∑ ' + tr('Equation')),
        h('div', { class: 've-card-actions' },
          h('button', { type: 'button', class: 've-card-btn', onclick: () => {
            const open = editBox.style.display === 'none';
            editBox.style.display = open ? 'block' : 'none';
            if (open) ta.focus();
          } }, tr('Edit')),
          h('button', { type: 'button', class: 've-card-btn', onclick: () => { st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); } }, 'LaTeX')
        )
      ),
      preview,
      editBox
    );
  }

  function parseClipboardTable(e) {
    const plain = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
    const html = (e.clipboardData && e.clipboardData.getData('text/html')) || '';
    if (html && /<table[\s>]/i.test(html)) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const trs = [...doc.querySelectorAll('tr')];
      if (trs.length > 1 || (trs[0] && trs[0].querySelectorAll('td,th').length > 1)) {
        return trs.map(r => [...r.querySelectorAll('td,th')].map(c => c.textContent.trim()));
      }
    }
    if (plain.includes('\t') || plain.includes('\n')) {
      const lines = plain.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      if (lines.length > 1 || lines[0].includes('\t')) {
        return lines.map(l => l.split('\t').map(c => c.trim()));
      }
    }
    return null;
  }

  function renderTableBlock(block) {
    const tbl = block.table;
    if (!tbl || tbl.complex) {
      const rawCard = renderRawEditor(block, '⊞ ' + tr('Table (complex LaTeX)'));
      return rawCard;
    }

    const commitTable = (reparse) => {
      commitBlock(block, VisualParser.serializeTable(tbl), !!reparse);
    };

    const head = h('div', { class: 've-card-head' },
      h('span', { class: 've-card-kind' }, '⊞ ' + tr('Table')),
      h('div', { class: 've-card-actions' },
        window.AIChat ? h('button', { type: 'button', class: 've-card-btn', onclick: () => askAiForBlock(block) }, '✨ ' + tr('AI')) : null,
        h('button', { type: 'button', class: 've-card-btn', onclick: () => { flushPendingCommit(); st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); } }, '👁 LaTeX')
      )
    );

    const capRow = tbl.outerEnv ? h('div', { class: 've-caption-row' },
      h('span', { class: 've-caption-lbl' }, tr('CAPTION')),
      (() => {
        const inp = h('input', { type: 'text', class: 've-caption-input', value: tbl.caption || '', placeholder: tr('Table caption...'), 'data-no-i18n': true });
        inp.addEventListener('focus', () => setActiveBlock(block.id));
        inp.addEventListener('input', () => { tbl.caption = inp.value; scheduleCommit(() => commitTable(false)); });
        inp.addEventListener('blur', flushPendingCommit);
        return inp;
      })(),
      tbl.label ? h('span', { class: 've-label-pill', 'data-no-i18n': true }, '#' + tbl.label) : null
    ) : null;

    const cols = tbl.rows[0] ? tbl.rows[0].length : 1;
    const grid = h('table', { class: 've-table-grid', 'data-no-i18n': true });

    // Column controls row
    const ctrlRow = h('tr', { class: 've-tbl-ctrl-row' });
    for (let c = 0; c < cols; c++) {
      ctrlRow.append(h('th', null,
        h('div', { class: 've-tbl-col-ctrls' },
          h('button', { type: 'button', title: tr('Insert column'), onclick: () => {
            tbl.rows.forEach(r => r.splice(c + 1, 0, ''));
            tbl.colSpec = '';
            commitTable(true);
            setActiveBlock(block.id);
          } }, '+'),
          cols > 1 ? h('button', { type: 'button', title: tr('Remove column'), onclick: () => {
            tbl.rows.forEach(r => r.splice(c, 1));
            tbl.colSpec = '';
            commitTable(true);
            setActiveBlock(block.id);
          } }, '×') : null
        )
      ));
    }
    ctrlRow.append(h('th', { class: 've-tbl-row-ctrl-cell' }));
    grid.append(ctrlRow);

    tbl.rows.forEach((row, rIdx) => {
      const trEl = h('tr', { class: rIdx === 0 && tbl.hasHeaderRule ? 've-tbl-head-row' : '' });
      row.forEach((cellVal, cIdx) => {
        const inp = h('input', { type: 'text', class: 've-cell-input', value: cellVal, 'data-r': rIdx, 'data-c': cIdx, 'data-no-i18n': true });
        inp.addEventListener('focus', () => setActiveBlock(block.id));
        inp.addEventListener('input', () => {
          tbl.rows[rIdx][cIdx] = inp.value;
          scheduleCommit(() => commitTable(false));
        });
        inp.addEventListener('blur', flushPendingCommit);
        inp.addEventListener('paste', e => {
          const matrix = parseClipboardTable(e);
          if (!matrix) return;
          e.preventDefault();
          const needRows = rIdx + matrix.length;
          const needCols = cIdx + matrix.reduce((m, r) => Math.max(m, r.length), 0);
          while (tbl.rows.length < needRows) tbl.rows.push(Array(tbl.rows[0].length).fill(''));
          if (needCols > tbl.rows[0].length) {
            const add = needCols - tbl.rows[0].length;
            tbl.rows.forEach(r => { for (let k = 0; k < add; k++) r.push(''); });
            tbl.colSpec = '';
          }
          for (let dr = 0; dr < matrix.length; dr++) {
            for (let dc = 0; dc < matrix[dr].length; dc++) {
              tbl.rows[rIdx + dr][cIdx + dc] = VisualParser.escapePlainText(matrix[dr][dc]);
            }
          }
          commitTable(true);
          setActiveBlock(block.id);
        });
        inp.addEventListener('keydown', e => {
          if (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.shiftKey)) {
            e.preventDefault();
            const next = grid.querySelector(`.ve-cell-input[data-r="${rIdx + 1}"][data-c="${cIdx}"]`);
            if (next) next.focus();
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            const prev = grid.querySelector(`.ve-cell-input[data-r="${rIdx - 1}"][data-c="${cIdx}"]`);
            if (prev) prev.focus();
          }
        });
        trEl.append(h('td', null, inp));
      });
      trEl.append(h('td', { class: 've-tbl-row-ctrl-cell' },
        h('button', { type: 'button', title: tr('Insert row'), onclick: () => {
          tbl.rows.splice(rIdx + 1, 0, Array(tbl.rows[0].length).fill(''));
          commitTable(true);
          setActiveBlock(block.id);
        } }, '+'),
        tbl.rows.length > 1 ? h('button', { type: 'button', title: tr('Remove row'), onclick: () => {
          tbl.rows.splice(rIdx, 1);
          commitTable(true);
          setActiveBlock(block.id);
        } }, '×') : null
      ));
      grid.append(trEl);
    });

    const foot = h('div', { class: 've-tbl-foot' },
      h('button', { type: 'button', class: 've-card-btn', onclick: () => {
        tbl.rows.push(Array(tbl.rows[0].length).fill(''));
        commitTable(true);
        setActiveBlock(block.id);
      } }, '+ ' + tr('Row')),
      h('button', { type: 'button', class: 've-card-btn', onclick: () => {
        tbl.rows.forEach(r => r.push(''));
        tbl.colSpec = '';
        commitTable(true);
        setActiveBlock(block.id);
      } }, '+ ' + tr('Column')),
      h('span', { class: 've-tbl-tip' }, tr('Tip: copy cells from Excel or Google Sheets and paste into a cell here.'))
    );

    return h('div', { class: 've-card ve-card-table' }, head, capRow, h('div', { class: 've-table-scroll' }, grid), foot);
  }

  function renderFigureBlock(block) {
    const fig = block.figure;
    if (fig && fig.complex && window.VisualFigurePreview && /\\begin\{(?:tikzpicture|lstlisting)\}/.test(block.raw || '')) {
      return renderDrawnFigureBlock(block);
    }
    if (!fig || fig.complex) {
      return renderRawEditor(block, '🖼 ' + tr('Figure (complex LaTeX)'));
    }

    const commitFig = reparse => commitBlock(block, VisualParser.serializeFigure(fig), !!reparse);

    const previewWrap = h('div', { class: 've-fig-preview' },
      h('div', { class: 've-fig-loading' }, fig.path || tr('No image'))
    );
    resolveImageUrl(fig.path).then(res => {
      if (!previewWrap.isConnected) return;
      previewWrap.textContent = '';
      if (res && res.url) {
        previewWrap.append(h('img', { src: res.url, alt: fig.caption || fig.path, class: 've-fig-img' }));
      } else if (res && res.isPdf) {
        previewWrap.append(h('div', { class: 've-fig-badge' }, '📄 ' + res.resolved));
      } else {
        previewWrap.append(h('div', { class: 've-fig-badge missing' }, tr('Image not found: {0}', fig.path || '?')));
      }
    });

    const widthMatch = /width\s*=\s*([^,\]]+)/.exec(fig.opts || '');
    const curWidth = widthMatch ? widthMatch[1].trim() : '0.8\\linewidth';
    const widthSel = h('select', {
      class: 've-width-sel',
      title: tr('Image width'),
      onchange: () => {
        const w = widthSel.value;
        if (/width\s*=/.test(fig.opts || '')) {
          fig.opts = fig.opts.replace(/width\s*=\s*[^,\]]+/, 'width=' + w);
        } else {
          fig.opts = (fig.opts ? fig.opts + ', ' : '') + 'width=' + w;
        }
        commitFig(false);
      }
    },
      ...['0.4\\linewidth', '0.6\\linewidth', '0.8\\linewidth', '\\linewidth'].map(w =>
        h('option', { value: w, selected: curWidth === w }, w === '\\linewidth' ? '100%' : Math.round(parseFloat(w) * 100) + '%')
      )
    );
    if (!['0.4\\linewidth', '0.6\\linewidth', '0.8\\linewidth', '\\linewidth'].includes(curWidth)) {
      widthSel.prepend(h('option', { value: curWidth, selected: true }, curWidth));
    }

    const changeBtn = h('button', {
      type: 'button',
      class: 've-card-btn',
      onclick: () => openImagePicker(changeBtn, newPath => {
        fig.path = newPath;
        commitFig(true);
        setActiveBlock(block.id);
      })
    }, tr('Change image'));

    const capRow = fig.outerEnv ? h('div', { class: 've-caption-row' },
      h('span', { class: 've-caption-lbl' }, tr('CAPTION')),
      (() => {
        const inp = h('input', { type: 'text', class: 've-caption-input', value: fig.caption || '', placeholder: tr('Figure caption...'), 'data-no-i18n': true });
        inp.addEventListener('focus', () => setActiveBlock(block.id));
        inp.addEventListener('input', () => { fig.caption = inp.value; scheduleCommit(() => commitFig(false)); });
        inp.addEventListener('blur', flushPendingCommit);
        return inp;
      })(),
      fig.label ? h('span', { class: 've-label-pill', 'data-no-i18n': true }, '#' + fig.label) : null
    ) : null;

    return h('div', { class: 've-card ve-card-fig' },
      h('div', { class: 've-card-head' },
        h('span', { class: 've-card-kind' }, '🖼 ' + tr('Figure') + (fig.path ? ' · ' + fig.path : '')),
        h('div', { class: 've-card-actions' },
          widthSel,
          changeBtn,
          window.AIChat ? h('button', { type: 'button', class: 've-card-btn', onclick: () => askAiForBlock(block) }, '✨ ' + tr('AI')) : null,
          h('button', { type: 'button', class: 've-card-btn', onclick: () => { flushPendingCommit(); st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); } }, '👁 LaTeX')
        )
      ),
      previewWrap,
      capRow
    );
  }

  // A figure drawn with LaTeX (TikZ): compiled on its own with the project's preamble and shown as an image, with the
  // caption below. A click on the drawing opens its LaTeX; the .tex changes only when the person edits.
  // How many times the listings counter (lstlisting) goes up before `block` in the article shown: a listing
  // with a caption, an \lstinputlisting with a caption, or an explicit \refstepcounter{lstlisting}.
  function listingsBefore(block) {
    const blocks = st.assembly
      ? st.assembly.items.filter(it => it.kind === 'block').map(it => it.block)
      : ((st.doc && st.doc.blocks) || []);
    const steps = raw => {
      const s = String(raw || '').replace(/(^|[^\\])%.*$/gm, '$1');
      let n = (s.match(/\\refstepcounter\s*\{lstlisting\}/g) || []).length;
      for (const m of s.matchAll(/\\(?:begin\s*\{lstlisting\}|lstinputlisting)\s*\[([^\]]*)\]/g)) {
        if (/(^|[,\s])caption\s*=/.test(m[1])) n++;
      }
      return n;
    };
    let n = 0;
    for (const b of blocks) {
      if (b === block || b.id === block.id) break;
      n += steps(b.raw);
    }
    return n;
  }

  function renderDrawnFigureBlock(block) {
    const listing = !/\\begin\{tikzpicture\}/.test(block.raw || '');
    const openLatex = () => { flushPendingCommit(); st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); };
    const previewWrap = h('div', {
      class: 've-fig-preview ve-fig-drawing ve-fig-clickable',
      title: tr('Click to edit the LaTeX of this figure'),
      onclick: openLatex
    }, h('div', { class: 've-fig-loading' }, tr('Drawing the figure...')));
    VisualFigurePreview.render(previewWrap, block.raw, { listingsBefore: listing ? listingsBefore(block) : 0 });

    const capHit = () => VisualParser.findCommandArg(block.raw, 'caption', 0, block.raw.length);
    const lblHit = VisualParser.findCommandArg(block.raw, 'label', 0, block.raw.length);
    const cap = capHit();
    const capRow = cap ? h('div', { class: 've-caption-row' },
      h('span', { class: 've-caption-lbl' }, tr('CAPTION')),
      (() => {
        const inp = h('input', { type: 'text', class: 've-caption-input', value: cap.value.replace(/\s*\n\s*/g, ' ').trim(), placeholder: tr('Figure caption...'), 'data-no-i18n': true });
        inp.addEventListener('focus', () => setActiveBlock(block.id));
        inp.addEventListener('input', () => {
          scheduleCommit(() => {
            const hit = capHit();
            if (!hit) return;
            commitBlock(block, block.raw.slice(0, hit.innerStart) + inp.value + block.raw.slice(hit.innerEnd), false);
          });
        });
        inp.addEventListener('blur', flushPendingCommit);
        return inp;
      })(),
      lblHit ? h('span', { class: 've-label-pill', 'data-no-i18n': true }, '#' + lblHit.value.trim()) : null
    ) : (lblHit ? h('div', { class: 've-caption-row ve-label-only' },
      h('span', { class: 've-label-pill', 'data-no-i18n': true }, '#' + lblHit.value.trim())
    ) : null);

    return h('div', { class: 've-card ve-card-fig ve-card-fig-drawn' },
      h('div', { class: 've-card-head' },
        h('span', { class: 've-card-kind' }, '🖼 ' + tr('Figure') + ' · ' + (listing ? tr('Code') : 'TikZ')),
        h('div', { class: 've-card-actions' },
          window.AIChat ? h('button', { type: 'button', class: 've-card-btn', onclick: () => askAiForBlock(block) }, '✨ ' + tr('AI')) : null,
          h('button', { type: 'button', class: 've-card-btn', onclick: openLatex }, '👁 LaTeX')
        )
      ),
      previewWrap,
      capRow
    );
  }

  function renderListBlock(block, bibEntries) {
    const lst = block.list;
    if (!lst || lst.complex) return renderRawEditor(block, '• ' + tr('List (nested LaTeX)'));

    const commitList = reparse => commitBlock(block, VisualParser.serializeList(lst), !!reparse);
    const tag = lst.env === 'enumerate' ? 'ol' : 'ul';
    const listEl = h(tag, { class: 've-list-items' });

    lst.items.forEach((it, idx) => {
      const ed = h('div', { class: 've-editable ve-list-ed' });
      renderInlineNodes(ed, VisualParser.parseInline(it.text), bibEntries);
      bindEditable(ed, block, el => {
        lst.items[idx].text = serializeEditableEl(el);
        return VisualParser.serializeList(lst);
      }, {
        onEnter: () => {
          flushPendingCommit();
          lst.items.splice(idx + 1, 0, { opt: null, text: '' });
          commitList(true);
          setActiveBlock(block.id);
          const host = $('visual-editor');
          const eds = host && host.querySelectorAll(`.ve-block[data-block-id="${block.id}"] .ve-list-ed`);
          if (eds && eds[idx + 1]) setTimeout(() => eds[idx + 1].focus(), 0);
        },
        onEmptyBackspace: () => {
          if (lst.items.length <= 1) { deleteBlock(block); return; }
          flushPendingCommit();
          lst.items.splice(idx, 1);
          commitList(true);
          setActiveBlock(block.id);
        }
      });
      listEl.append(h('li', null, ed));
    });

    return h('div', { class: 've-card ve-card-list' },
      h('div', { class: 've-card-head' },
        h('span', { class: 've-card-kind' }, lst.env === 'enumerate' ? '1. ' + tr('Numbered list') : '• ' + tr('Bulleted list')),
        h('div', { class: 've-card-actions' },
          h('button', { type: 'button', class: 've-card-btn', onclick: () => {
            lst.env = lst.env === 'enumerate' ? 'itemize' : 'enumerate';
            commitList(true);
            setActiveBlock(block.id);
          } }, lst.env === 'enumerate' ? tr('Bulleted') : tr('Numbered')),
          h('button', { type: 'button', class: 've-card-btn', onclick: () => {
            lst.items.push({ opt: null, text: '' });
            commitList(true);
            setActiveBlock(block.id);
          } }, '+ ' + tr('Item')),
          h('button', { type: 'button', class: 've-card-btn', onclick: () => { flushPendingCommit(); st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); } }, '👁 LaTeX')
        )
      ),
      listEl
    );
  }

  function renderRawStrip(block) {
    if (st.rawOpen.has(block.id)) return renderRawEditor(block, 'LaTeX');
    const summary = block.subtype === 'comment'
      ? '% ' + block.raw.replace(/^%\s*/, '').split('\n')[0].slice(0, 70)
      : (block.env ? '\\begin{' + block.env + '}' : block.raw.split('\n')[0].slice(0, 70));
    return h('div', {
      class: 've-raw-strip',
      title: block.raw,
      onclick: () => { setActiveBlock(block.id); st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); }
    },
      h('span', { class: 've-raw-pill' }, 'LaTeX'),
      h('span', { class: 've-raw-summary', 'data-no-i18n': true }, summary)
    );
  }

  // ------------------------------------------------------------------ references (\bibliography, \printbibliography, thebibliography)

  const BIB_CMDS = new Set(['bibliography', 'printbibliography']);

  function isReferencesBlock(b) {
    return !!b && b.type === 'raw' && ((b.subtype === 'cmd' && BIB_CMDS.has(b.cmd)) || (b.subtype === 'env' && b.env === 'thebibliography'));
  }

  const stripTexComments = t => String(t || '').replace(/(^|[^\\])%[^\n]*/g, '$1');

  // The keys cited in the article (every file of it on screen), or null when \nocite{*} cites them all.
  function citedKeys() {
    const texts = [st.lastOwnText || ''];
    if (st.assembly) for (const t of st.texts.values()) if (typeof t === 'string') texts.push(t);
    const keys = new Set();
    for (const t of texts) {
      for (const m of stripTexComments(t).matchAll(/\\[A-Za-z]*cite[A-Za-z]*\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^{}]*)\}/g)) {
        for (const k of m[1].split(',')) {
          const key = k.trim();
          if (key === '*') return null;
          if (key) keys.add(key);
        }
      }
    }
    return keys;
  }

  // The .bib files that \bibliography{a,b} or the \addbibresource lines name; empty when none is named.
  function namedBibFiles(block) {
    let names = [];
    if (block.cmd === 'bibliography') {
      const m = /\{([^{}]*)\}/.exec(block.raw || '');
      names = m ? m[1].split(',') : [];
    } else {
      const text = [st.lastOwnText, st.assembly && st.assembly.mainDoc && st.assembly.mainDoc.preamble].map(stripTexComments).join('\n');
      for (const m of text.matchAll(/\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g)) names.push(m[1]);
    }
    return names.map(n => n.trim().replace(/^\.\//, '')).filter(Boolean).map(n => (/\.bib$/i.test(n) ? n : n + '.bib'));
  }

  const samePath = (path, name) => path === name || path.endsWith('/' + name);

  function surnameOf(author) {
    const first = String(author || '').split(/\s+and\s+/i)[0].trim();
    return (first.includes(',') ? first.split(',')[0] : first.split(/\s+/).pop() || '').trim().toLowerCase();
  }

  // "Lima, Carla and Souza, Ana and others" -> "Carla Lima, Ana Souza et al."
  function readableAuthors(author) {
    const names = String(author || '').split(/\s+and\s+/i).map(n => n.trim()).filter(Boolean);
    const others = names.length > 1 && /^others$/i.test(names[names.length - 1]);
    const shown = (others ? names.slice(0, -1) : names).map(n => {
      if (!n.includes(',')) return n;
      const [last, ...rest] = n.split(',');
      return (rest.join(' ').trim() + ' ' + last.trim()).trim();
    });
    return shown.join(', ') + (others ? ' et al.' : '');
  }

  const withStop = s => (/[.?!]$/.test(s) ? s : s + '.');

  // The entries a references block prints: those of the .bib files it names (all .bib entries when it names none or
  // none of them is in the project), sorted by first author and year. Also returns the named files that are missing.
  function bibReferencesOf(block) {
    const all = (cachedBib || []).filter(e => e.type !== 'bibitem' && /\.bib$/i.test(e.path || ''));
    const names = namedBibFiles(block);
    const files = [...st.bibTexts.keys()];
    const missing = names.filter(n => !files.some(p => samePath(p, n)));
    const chosen = all.filter(e => names.some(n => samePath(e.path, n)));
    const list = (chosen.length ? chosen : all).slice();
    list.sort((a, b) => surnameOf(a.author).localeCompare(surnameOf(b.author)) || String(a.year).localeCompare(String(b.year)) || a.key.localeCompare(b.key));
    return { list, missing };
  }

  // The \bibitem entries of a thebibliography environment, in order, as readable text.
  function bibitemsOf(block) {
    const raw = stripTexComments(block.raw);
    const marks = [...raw.matchAll(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}/g)];
    const stop = raw.search(/\\end\s*\{thebibliography\}/);
    return marks.map((m, i) => ({
      key: m[1].trim(),
      text: cleanTexText(raw.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : (stop >= 0 ? stop : raw.length)))
    }));
  }

  // Where the entry with this key is in a .bib text: from its @ to its closing brace (or parenthesis).
  function bibEntryRange(text, key) {
    const re = new RegExp('@[A-Za-z]+\\s*([{(])\\s*' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*,', 'g');
    const m = re.exec(text);
    if (!m) return null;
    let depth = 0;
    for (let i = re.lastIndex; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') { i++; continue; }
      if (c === '{') depth++;
      else if (c === '}') { if (!depth && m[1] === '{') return { start: m.index, end: i + 1 }; depth--; }
      else if (c === ')' && !depth && m[1] === '(') return { start: m.index, end: i + 1 };
    }
    return null;
  }

  // Opens a project file in the editor and waits until it is there (and in its live room, when it has one).
  function openProjectFile(path) {
    return new Promise(resolve => {
      const entry = ((window.FT && FT.entries()) || []).find(e => e.path === path);
      if (!entry) { resolve(false); return; }
      if (entry.id === currentFileId) { resolve(true); return; }
      if (window.Tabs) Tabs.open(entry, { pin: true }); else switchFile(entry.id, entry.path);
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (currentFileId === entry.id && (window.collabActive || Date.now() - t0 > 3000)) { clearInterval(timer); setTimeout(() => resolve(true), 200); }
        else if (Date.now() - t0 > 20000) { clearInterval(timer); resolve(false); }
      }, 150);
    });
  }

  async function openRefEditor(block, entry) {
    flushPendingCommit();
    await loadBibEntries(true);   // the .bib may have changed since the last render
    cachedBib = st.bibCache;
    const text = st.bibTexts.get(entry.path);
    const r = typeof text === 'string' ? bibEntryRange(text, entry.key) : null;
    st.refEdit = {
      blockId: block.id, key: entry.key, path: entry.path,
      text: r ? text.slice(r.start, r.end) : '',
      error: r ? '' : tr('The entry {0} is no longer in {1}.', entry.key, entry.path),
      busy: false
    };
    renderBlocks();
    setActiveBlock(block.id);
    const ta = $('visual-editor') && $('visual-editor').querySelector('.ve-ref-ta');
    if (ta) ta.focus({ preventScroll: true });
  }

  function closeRefEditor() {
    st.refEdit = null;
    renderBlocks();
  }

  // The new text of the entry is written by the editor itself (opens the .bib, replaces the entry, saves and comes
  // back), like the References tab, so live editing, undo and saving keep working for the .bib.
  async function saveRefEntry(block) {
    const ed = st.refEdit;
    if (!ed || ed.busy) return;
    const text = ed.text.trim();
    const head = /^@[A-Za-z]+\s*[{(]\s*([^,\s{}()]+)\s*,/.exec(text);
    const whole = head && bibEntryRange(text, head[1]);
    if (!whole || whole.end !== text.length) { ed.error = tr('This is not a BibTeX entry.'); renderBlocks(); return; }
    flushPendingCommit();
    ed.busy = true;
    ed.error = '';
    renderBlocks();
    const origin = currentFileId;
    const host = $('visual-editor');
    const el = host && host.querySelector(`.ve-block[data-block-id="${block.id}"]`);
    const top = el ? el.getBoundingClientRect().top - host.getBoundingClientRect().top : null;
    try {
      if (!(await openProjectFile(ed.path))) throw new Error(tr('Could not open {0}.', ed.path));
      const model = editor.getModel();
      const r = bibEntryRange(model.getValue(), ed.key);
      if (!r) throw new Error(tr('The entry {0} is no longer in {1}.', ed.key, ed.path));
      const a = model.getPositionAt(r.start), b = model.getPositionAt(r.end);
      editor.pushUndoStop();
      editor.executeEdits('ld-visual-refs', [{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text }]);
      editor.pushUndoStop();
      if (typeof saveCurrentFile === 'function') await saveCurrentFile();
      if (st.refEdit === ed) st.refEdit = null;
    } catch (err) {
      ed.error = String((err && err.message) || err);
    }
    ed.busy = false;
    st.bibCache = null;
    if (currentFileId !== origin) {
      st.pendingFocus = { path: origin, line: block.startLine, top };
      await openProjectFile(origin);
    }
    if (isActive()) renderFromModel();
  }

  // Opens the .bib in the code editor at the entry.
  async function openBibAt(path, key) {
    flushPendingCommit();
    st.refEdit = null;
    if (!(await openProjectFile(path))) return;
    const model = editor.getModel();
    const r = bibEntryRange(model.getValue(), key);
    if (!r) return;
    const p = model.getPositionAt(r.start);
    editor.setPosition(p);
    editor.revealPositionInCenter(p);
    editor.focus();
  }

  function renderRefEditor(block) {
    const ed = st.refEdit;
    const rowsOf = v => Math.min(22, Math.max(4, v.split('\n').length + 1));
    const ta = h('textarea', { class: 've-raw-ta ve-ref-ta', 'data-no-i18n': true, spellcheck: 'false', rows: rowsOf(ed.text) });
    ta.value = ed.text;
    ta.disabled = ed.busy;
    ta.addEventListener('input', () => { ed.text = ta.value; ta.rows = rowsOf(ta.value); });
    ta.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeRefEditor(); }
      else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); saveRefEntry(block); }
    });
    return h('div', { class: 've-ref-item ve-ref-editing', 'data-key': ed.key },
      h('span', { class: 've-ref-file', 'data-no-i18n': true }, ed.path),
      ta,
      ed.error ? h('div', { class: 've-ref-error', role: 'alert' }, ed.error) : null,
      h('div', { class: 've-ref-actions' },
        h('button', { type: 'button', class: 've-card-btn ve-ref-save', disabled: ed.busy, onclick: () => saveRefEntry(block) }, ed.busy ? tr('Saving...') : tr('Save')),
        h('button', { type: 'button', class: 've-card-btn', disabled: ed.busy, onclick: closeRefEditor }, tr('Cancel')),
        h('button', { type: 'button', class: 've-card-btn', disabled: ed.busy, onclick: () => openBibAt(ed.path, ed.key) }, tr('Open in {0}', ed.path))
      )
    );
  }

  // The bibliography as the PDF lists it: every entry, the ones the text does not cite marked; a click on an entry
  // opens its BibTeX to edit (a thebibliography opens its LaTeX, where the entries are).
  function renderReferencesBlock(block, foreign) {
    if (!foreign && st.rawOpen.has(block.id)) return renderRawEditor(block, tr('📚 References'), true);
    const openLatex = () => { flushPendingCommit(); st.refEdit = null; st.rawOpen.add(block.id); renderBlocks(); setActiveBlock(block.id); };
    const cited = citedKeys();
    const isCited = key => !cited || cited.has(key);
    const list = h('div', { class: 've-ref-list' });
    let total = 0, nCited = 0, missing = [];

    if (block.subtype === 'env') {
      for (const it of bibitemsOf(block)) {
        total++;
        if (isCited(it.key)) nCited++;
        list.append(h('div', {
          class: 've-ref-item' + (isCited(it.key) ? '' : ' ve-ref-uncited'),
          'data-key': it.key,
          title: foreign ? null : tr('Click to edit this entry'),
          onclick: foreign ? null : openLatex
        },
          h('div', { class: 've-ref-text', 'data-no-i18n': true }, it.text),
          h('div', { class: 've-ref-meta' },
            isCited(it.key) ? null : h('span', { class: 've-ref-tag', title: tr('Not cited in the text, so it does not appear in the PDF') }, tr('not cited')),
            h('span', { class: 've-label-pill', 'data-no-i18n': true }, it.key))
        ));
      }
    } else {
      const refs = bibReferencesOf(block);
      missing = refs.missing;
      for (const e of refs.list) {
        total++;
        if (isCited(e.key)) nCited++;
        if (!foreign && st.refEdit && st.refEdit.blockId === block.id && st.refEdit.key === e.key) { list.append(renderRefEditor(block)); continue; }
        const who = readableAuthors(e.author);
        list.append(h('div', {
          class: 've-ref-item' + (isCited(e.key) ? '' : ' ve-ref-uncited'),
          'data-key': e.key,
          title: foreign ? null : tr('Click to edit this entry'),
          onclick: foreign ? null : () => openRefEditor(block, e)
        },
          h('div', { class: 've-ref-text', 'data-no-i18n': true },
            who ? h('span', { class: 've-ref-authors' }, withStop(who) + ' ') : null,
            e.title ? h('span', { class: 've-ref-title' }, withStop(e.title) + ' ') : null,
            e.venue ? h('span', { class: 've-ref-venue' }, e.year ? e.venue + ', ' : withStop(e.venue)) : null,
            e.year ? h('span', { class: 've-ref-year' }, e.year + '.') : null,
            !who && !e.title && !e.venue && !e.year ? h('span', null, e.key) : null),
          h('div', { class: 've-ref-meta' },
            isCited(e.key) ? null : h('span', { class: 've-ref-tag', title: tr('Not cited in the text, so it does not appear in the PDF') }, tr('not cited')),
            h('span', { class: 've-label-pill', 'data-no-i18n': true }, e.key))
        ));
      }
    }
    if (!total) list.append(h('div', { class: 've-ref-empty' }, tr('No entries in the bibliography yet. Add them to a .bib file or from the References tab.')));

    return h('div', { class: 've-card ve-card-refs ve-refs' },
      h('div', { class: 've-card-head' },
        h('span', { class: 've-card-kind' }, tr('📚 References')),
        total ? h('span', { class: 've-ref-count' }, tr('{0} entries, {1} cited', String(total), String(nCited))) : null,
        h('div', { class: 've-card-actions' },
          h('button', { type: 'button', class: 've-card-btn', onclick: foreign ? null : openLatex }, '👁 LaTeX')
        )
      ),
      missing.length ? h('div', { class: 've-ref-note', role: 'note' }, tr('{0} was not found in the project.', missing.join(', '))) : null,
      list
    );
  }

  // ------------------------------------------------------------------ header card & topbar

  // Readable text of a title or author list: \inst{1}, \thanks{...} and the like go away, \\ and \and become commas.
  function cleanTexText(s) {
    let t = String(s || '').replace(/(^|[^\\])%[^\n]*/g, '$1');
    t = t.replace(/\\(?:inst|thanks|footnote|footnotemark|IEEEauthorrefmark|orcidlink|orcid|textsuperscript|email|affil|label)\*?\s*(\[[^\]]*\])?\s*(\{(?:[^{}]|\{[^{}]*\})*\})?/g, '');
    t = t.replace(/\\\\(\[[^\]]*\])?|\\and\b|\\AND\b|\\And\b|\\newline\b/g, ', ');
    for (let k = 0; k < 4; k++) t = t.replace(/\\[A-Za-z@]+\*?\s*(\[[^\]]*\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, '$2');
    t = t.replace(/---/g, '\u2014').replace(/--/g, '\u2013').replace(/``|''/g, '"');
    t = t.replace(/\\(LaTeX|TeX|BibTeX|XeTeX|LuaTeX)(?![A-Za-z])/g, '$1');
    t = t.replace(/\\([&%$#_{}])/g, '$1').replace(/\\[A-Za-z@]+\*?/g, ' ').replace(/[{}]/g, '').replace(/~/g, ' ');
    return t.replace(/\s+/g, ' ').replace(/\s*,(\s*,)+/g, ',').replace(/\s+,/g, ',').replace(/^[\s,]+|[\s,]+$/g, '').trim();
  }

  // A paragraph made only of commands (\sloppy, \thispagestyle{empty}, \title{...} in the body): layout, not text.
  function isCommandOnly(text) {
    return VisualParser.parseInline(text).every(n => n.type === 'rawtex' || (n.type === 'text' && !n.text.trim()));
  }

  // The front matter is what comes before the first section (or before the first real text when there is no section).
  // Its LaTeX tags (\maketitle, \vspace, comments, layout commands, other environments) are hidden: the title,
  // the authors and the abstract stand for it. Returns the set of hidden blocks.
  function frontHiddenBlocks(blocks) {
    const hidden = new Set();
    if (st.preambleRawOpen) return hidden;
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'heading') break;
      if (b.type === 'abstract' || b.type === 'keywords') continue;
      if (b.type === 'raw') {
        if (b.subtype === 'cmd' && INCLUDE_CMDS.has(b.cmd)) continue;
        hidden.add(b);
        continue;
      }
      if (b.type === 'paragraph' && isCommandOnly(b.text)) { hidden.add(b); continue; }
      break;
    }
    return hidden;
  }

  // \today as LaTeX prints it, in the document's language (babel/polyglossia Portuguese, else English)
  function todayText(doc) {
    const pt = /\\usepackage\s*\[[^\]]*\b(brazil|brazilian|portuguese|portugues)\b|\\setmainlanguage\s*(\[[^\]]*\])?\s*\{portuguese\}|\\documentclass\s*(\[[^\]]*\])?\s*\{abntex2\}/.test(doc.preamble || '');
    return new Date().toLocaleDateString(pt ? 'pt-BR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  // The cover as it reads in the PDF, in a simple form: title, authors, institution/address, advisor (abntex2),
  // place and date. A click on any of them edits the LaTeX of that field. Hover shows "Edit preamble".
  function renderFrontCard(doc, editable) {
    if (!doc || !doc.hasDocument) return null;
    const meta = doc.meta || {};
    const card = h('div', { class: 've-front' });
    // Turns el into a field for the raw LaTeX argument of hit; a textarea keeps the line breaks (and any % comment) intact.
    const makeEditable = (el, hit, label, rebuild) => {
      if (!editable) return el;
      el.classList.add('ve-front-edit');
      el.addEventListener('click', () => {
        const multi = hit.value.includes('\n');
        const inp = multi
          ? h('textarea', { class: 'form-control ve-meta-input ve-front-ta', rows: Math.min(6, hit.value.split('\n').length), 'data-no-i18n': true, 'aria-label': label })
          : h('input', { type: 'text', class: 'form-control ve-meta-input', 'data-no-i18n': true, 'aria-label': label });
        inp.value = hit.value;
        inp.addEventListener('input', () => scheduleCommit(() => applyRangeEdit(hit.innerStart, hit.innerEnd, inp.value, false)));
        inp.addEventListener('blur', () => {
          flushPendingCommit();
          if (inp.isConnected) inp.replaceWith(rebuild() || h('div', { class: 've-front-meta ve-front-empty' }));
        });
        inp.addEventListener('keydown', e => {
          if (e.key === 'Escape' || (e.key === 'Enter' && !multi)) { e.preventDefault(); inp.blur(); }
        });
        el.replaceWith(inp);
        inp.focus();
      });
      return el;
    };
    const field = (name, cls, label, prefix) => {
      const hit = meta[name];
      if (!hit) return null;
      const raw = name === 'date' ? hit.value.replace(/\\today\b/g, todayText(doc)) : hit.value;
      const shown = cleanTexText(raw);
      if (!shown && name !== 'title') return null;
      const el = h('div', { class: cls, 'data-no-i18n': true }, prefix ? prefix + shown : (shown || tr('Title')));
      return makeEditable(el, hit, label, () => field(name, cls, label, prefix));
    };
    // The address keeps its lines (\\, \and, \newline), like the PDF; e-mails and footnote marks go away.
    const addressField = () => {
      const hit = meta.address;
      if (!hit) return null;
      // \nextinstitute (SBC), \and (LNCS) start the next institution
      const insts = hit.value.split(/\\nextinstitute\b|\\and\b|\\AND\b/)
        .map(part => part.split(/\\\\(?:\[[^\]]*\])?|\\newline\b/).map(cleanTexText).filter(Boolean))
        .filter(lines => lines.length);
      if (!insts.length) return null;
      const el = h('div', { class: 've-front-meta ve-front-address', 'data-no-i18n': true });
      insts.forEach((lines, k) => lines.forEach((l, j) => el.append(h('div', { class: k && !j ? 've-front-inst' : null }, l))));
      return makeEditable(el, hit, tr('Author'), addressField);
    };
    card.append(
      h('button', {
        type: 'button',
        class: 've-card-btn ve-front-latex',
        title: tr('Edit preamble'),
        onclick: () => { flushPendingCommit(); st.preambleRawOpen = true; st.headerOpen = true; renderBlocks(); }
      }, tr('Edit preamble'))
    );
    // abntex2 prints these labels in Portuguese, so they follow the document, not the interface language
    const parts = [
      field('title', 've-front-title', tr('Title')),
      field('author', 've-front-authors', tr('Author')),
      addressField(),
      field('advisor', 've-front-meta ve-front-advisor', tr('Author'), 'Orientador: '),
      field('coadvisor', 've-front-meta ve-front-advisor', tr('Author'), 'Coorientador: ')
    ].filter(Boolean);
    const place = field('place', 've-front-place', tr('Date'));
    const date = field('date', 've-front-date', tr('Date'));
    if (place || date) parts.push(h('div', { class: 've-front-meta ve-front-when' }, place, place && date ? h('span', null, ', ') : null, date));
    card.append(...parts);
    if (!parts.length) card.classList.add('ve-front-bare');
    return card;
  }

  function renderHeaderCard(doc) {
    if (!doc || !doc.hasDocument) return null;
    const meta = doc.meta || {};
    const titlePreview = meta.title ? meta.title.value.replace(/\\[A-Za-z]+\*?\s*\{([^{}]*)\}/g, '$1').replace(/\s+/g, ' ').trim() : tr('Document header');

    const body = st.headerOpen ? h('div', { class: 've-header-body' }) : null;
    if (body) {
      for (const [field, label] of [['title', tr('Title')], ['author', tr('Author')], ['date', tr('Date')]]) {
        const hit = meta[field];
        if (!hit) continue;
        const inp = h('input', { type: 'text', class: 'form-control ve-meta-input', value: hit.value, 'data-no-i18n': true });
        inp.addEventListener('input', () => {
          scheduleCommit(() => applyRangeEdit(hit.innerStart, hit.innerEnd, inp.value, false));
        });
        inp.addEventListener('blur', flushPendingCommit);
        body.append(h('label', { class: 've-meta-field' }, h('span', null, label), inp));
      }
      if (st.preambleRawOpen) {
        const ta = h('textarea', { class: 've-raw-ta', rows: Math.min(18, Math.max(5, doc.preamble.split('\n').length)), 'data-no-i18n': true });
        ta.value = doc.preamble;
        ta.addEventListener('input', () => {
          scheduleCommit(() => applyRangeEdit(0, doc.preambleEnd, ta.value, false));
        });
        ta.addEventListener('blur', () => flushPendingCommit());
        body.append(ta);
      }
    }

    return h('div', { class: 've-header-card' },
      h('div', { class: 've-header-bar' },
        h('button', {
          type: 'button',
          class: 've-header-toggle',
          onclick: () => { st.headerOpen = !st.headerOpen; renderBlocks(); }
        }, (st.headerOpen ? '▾ ' : '▸ ') + tr('Preamble & metadata') + ' · ', h('span', { class: 've-header-title', 'data-no-i18n': true }, titlePreview)),
        st.headerOpen ? h('button', {
          type: 'button',
          class: 've-card-btn',
          onclick: () => { flushPendingCommit(); st.preambleRawOpen = !st.preambleRawOpen; if (!st.preambleRawOpen) st.headerOpen = false; renderBlocks(); }
        }, st.preambleRawOpen ? tr('Hide LaTeX') : tr('Edit preamble')) : null
      ),
      body
    );
  }

  function renderTopbar(canAssemble) {
    const execFormat = cmd => {
      const ed = activeEditableEl();
      if (!ed) return;
      ed.focus();
      document.execCommand(cmd, false);
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const bar = h('div', { class: 've-topbar' });
    bar.addEventListener('mousedown', e => {
      if (e.target.closest('button')) e.preventDefault();
    });

    const bBtn = (id, label, tip, fn, cls) => h('button', {
      type: 'button',
      id: 've-tb-' + id,
      class: 've-tbtn' + (cls ? ' ' + cls : ''),
      title: tip,
      onclick: () => fn(bar.querySelector('#ve-tb-' + id))
    }, label);

    bar.append(...[
      h('div', { class: 've-tgroup' },
        bBtn('undo', '↶', tr('Undo (Ctrl+Z)'), () => { flushPendingCommit(); if (editor) editor.trigger('visual', 'undo', null); }),
        bBtn('redo', '↷', tr('Redo (Ctrl+Y)'), () => { flushPendingCommit(); if (editor) editor.trigger('visual', 'redo', null); })
      ),
      h('div', { class: 've-tgroup' },
        bBtn('bold', 'B', tr('Bold (Ctrl+B)'), () => execFormat('bold'), 'bold'),
        bBtn('italic', 'I', tr('Italic (Ctrl+I)'), () => execFormat('italic'), 'italic'),
        bBtn('underline', 'U', tr('Underline'), () => execFormat('underline'), 'underline')
      ),
      h('div', { class: 've-tgroup' },
        bBtn('math', '∑ ' + tr('Math'), tr('Insert inline formula'), () => {
          const ed = activeEditableEl();
          if (ed) {
            const span = buildInlineNode({ type: 'math', delim: '$', tex: 'x^2' });
            insertNodeAtEditable(ed, span);
            openInlineMathEditor(span, newTex => {
              span.dataset.tex = newTex;
              span.textContent = '$' + newTex + '$';
              if (window.MathPreview && MathPreview.render) {
                MathPreview.render({ source: newTex, display: false }).then(html => { if (html && span.isConnected) span.innerHTML = html; });
              }
              ed.dispatchEvent(new Event('input', { bubbles: true }));
            }, () => { span.remove(); ed.dispatchEvent(new Event('input', { bubbles: true })); });
          } else {
            insertAfterBlock(activeBlock(), '\\[\nE = mc^2\n\\]', true);
          }
        }),
        bBtn('cite', '” ' + tr('Cite'), tr('Cite from bibliography'), a => {
          const ed = activeEditableEl();
          openCitePicker(a, (key, entries) => {
            if (ed) insertNodeAtEditable(ed, buildInlineNode({ type: 'cite', cmd: 'cite', opts: [], keys: [key] }, entries));
            else insertAfterBlock(activeBlock(), `\\cite{${key}}`, true);
          });
        }),
        bBtn('ref', '🏷 ' + tr('Reference'), tr('Reference a label'), a => {
          const ed = activeEditableEl();
          openRefPicker(a, key => {
            if (ed) insertNodeAtEditable(ed, buildInlineNode({ type: 'ref', cmd: 'ref', keys: [key] }));
            else insertAfterBlock(activeBlock(), `\\ref{${key}}`, true);
          });
        })
      ),
      h('div', { class: 've-tgroup' },
        bBtn('sec', '+ H', tr('Add section'), () => insertAfterBlock(activeBlock(), `\\section{${tr('New section')}}`, true)),
        bBtn('para', '+ ¶', tr('Add paragraph'), () => insertAfterBlock(activeBlock(), tr('New paragraph.'), true)),
        bBtn('fig', '🖼', tr('Insert figure'), a => {
          openImagePicker(a, path => {
            const base = path.replace(/^.*\//, '').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase() || 'image';
            insertAfterBlock(activeBlock(), `\\begin{figure}[htbp]\n\t\\centering\n\t\\includegraphics[width=0.8\\linewidth]{${path}}\n\t\\caption{${tr('Caption')}}\n\t\\label{fig:${base}}\n\\end{figure}`, true);
          });
        }),
        bBtn('tbl', '⊞', tr('Insert table'), () => {
          insertAfterBlock(activeBlock(), [
            '\\begin{table}[htbp]', '\t\\centering', `\t\\caption{${tr('Caption')}}`, '\t\\label{tab:table}',
            '\t\\begin{tabular}{lcc}', '\t\t\\hline', `\t\t${tr('Column 1')} & ${tr('Column 2')} & ${tr('Column 3')} \\\\`,
            '\t\t\\hline', '\t\t &  &  \\\\', '\t\t\\hline', '\t\\end{tabular}', '\\end{table}'
          ].join('\n'), true);
        })
      ),
      canAssemble ? h('div', { class: 've-tgroup' },
        bBtn('whole', '📄 ' + tr('Whole article'), tr('Show the whole article, assembled from the main file'), () => {
          flushPendingCommit();
          st.whole = !st.whole;
          savePrefWhole(st.whole);
          renderBlocks();
        }, st.whole ? 'on' : '')
      ) : null
    ].filter(Boolean));
    const wholeBtn = bar.querySelector('#ve-tb-whole');
    if (wholeBtn) wholeBtn.setAttribute('aria-pressed', st.whole ? 'true' : 'false');
    return bar;
  }

  // ------------------------------------------------------------------ whole article (main file + \input/\include)

  const INCLUDE_CMDS = new Set(['input', 'include', 'subfile']);
  const MAX_INCLUDE_DEPTH = 8;

  function mainFilePath() {
    const m = String((typeof projectConfig !== 'undefined' && projectConfig && projectConfig.mainFile) || '').replace(/^\.\//, '');
    return /\.(tex|ltx)$/i.test(m) ? m : '';
  }

  function dirOf(path) {
    return path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  }

  function normPath(path) {
    const out = [];
    for (const part of path.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop(); else out.push(part);
    }
    return out.join('/');
  }

  // The project file that an \input/\include/\subfile block brings in, as LaTeX finds it: next to the
  // main file first, then next to the file that has the command. Null when it is not such a block.
  function includeTarget(block, fromPath, mainDir, files) {
    if (!block || block.type !== 'raw' || block.subtype !== 'cmd' || !INCLUDE_CMDS.has(block.cmd)) return null;
    const m = /\{([^{}]+)\}/.exec(block.raw || '');
    const arg = m ? m[1].trim() : '';
    if (!arg) return null;
    const names = /\.[A-Za-z]+$/.test(arg) ? [arg, arg + '.tex'] : [arg + '.tex', arg];
    for (const dir of [mainDir, dirOf(fromPath)]) {
      for (const n of names) {
        const p = normPath(dir + n);
        if (files.has(p)) return p;
      }
    }
    return null;
  }

  async function readArticleText(path) {
    if (st.texts.has(path)) return st.texts.get(path);
    let text = null;
    try {
      const t = await BrowserGit.readFile(path);
      text = typeof t === 'string' ? t : new TextDecoder().decode(t);
    } catch (_) {}
    st.texts.set(path, text);
    return text;
  }

  // The article in reading order, from the main file, with the open file parsed as ownDoc:
  // items are { kind: 'block', path, own, block }, { kind: 'file', path } where an included file
  // starts, and { kind: 'empty' } where the open file has no blocks yet. Null when the open file
  // is not part of the main file's article or the article has nothing from other files.
  async function buildAssembly(ownDoc) {
    const main = mainFilePath();
    const cur = typeof currentFileId === 'string' ? currentFileId : '';
    if (!main || !cur || !window.BrowserGit || !window.VisualParser) return null;
    if (!(await BrowserGit.isCloned())) return null;
    let files;
    try { files = new Set((await BrowserGit.listFiles()).filter(e => !e.is_folder).map(e => e.path)); } catch (_) { return null; }
    if (main !== cur && !files.has(main)) return null;

    const mainDir = dirOf(main);
    const items = [];
    let mainDoc = null;
    let hasOwn = false;
    const walk = async (path, depth, stack) => {
      // the open file is editable once; a second \input of it shows a read-only copy
      const own = path === cur && !hasOwn;
      let doc = ownDoc;
      if (!own) {
        const text = path === cur ? st.lastOwnText : await readArticleText(path);
        if (text === null || text === undefined) return false;
        doc = VisualParser.parse(text);
      }
      if (path === main) mainDoc = doc;
      if (own) {
        hasOwn = true;
        if (!doc.blocks.length) items.push({ kind: 'empty' });
      }
      for (const b of doc.blocks) {
        const target = depth < MAX_INCLUDE_DEPTH ? includeTarget(b, path, mainDir, files) : null;
        if (target && !stack.includes(target)) {
          items.push({ kind: 'file', path: target });
          if (await walk(target, depth + 1, stack.concat(target))) continue;
          items.pop();
        }
        items.push({ kind: 'block', path, own, block: b });
      }
      return true;
    };
    if (!(await walk(main, 0, [main]))) return null;
    if (!hasOwn || !items.some(it => it.kind === 'block' && !it.own)) return null;
    return { items, main, mainDoc, ownDoc };
  }

  // A part of another file: drawn like the open file's blocks but not editable; a click opens its file here.
  function renderForeignBlock(block, path) {
    const body = h('div', { class: 've-foreign-body' }, renderBlockContent(block, true));
    body.inert = true;
    const el = h('div', {
      class: 've-block ve-foreign ve-type-' + block.type,
      'data-file': path,
      'data-type': block.type,
      'data-start-line': block.startLine,
      title: tr('From {0}. Click to edit this part.', path)
    }, body);
    el.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      openArticlePart(path, block.startLine, el);
    });
    return el;
  }

  // Where an included file starts: its name, quiet until the mouse is over it.
  function renderFileMark(path) {
    const own = path === currentFileId;
    const el = h('div', {
      class: 've-file-mark' + (own ? ' own' : ''),
      'data-file': path,
      title: own ? null : tr('From {0}. Click to edit this part.', path)
    }, h('span', { class: 've-file-mark-name', 'data-no-i18n': true }, path));
    el.addEventListener('mousedown', e => {
      if (e.button !== 0 || own) return;
      e.preventDefault();
      openArticlePart(path, 0, el);
    });
    return el;
  }

  function openArticlePart(path, line, anchorEl) {
    if (path === currentFileId) return;
    flushPendingCommit();
    const host = $('visual-editor');
    const top = anchorEl && host ? anchorEl.getBoundingClientRect().top - host.getBoundingClientRect().top : null;
    st.pendingFocus = { path, line: Number(line) || 0, top };
    if (window.FT && FT.openPath && FT.entries().some(e => e.path === path)) FT.openPath(path);
    else if (typeof switchFile === 'function') switchFile(path, path);
  }

  // After the clicked file opened: the same part stays where it was on screen and takes the caret.
  function settlePendingFocus(host) {
    const pf = st.pendingFocus;
    if (!pf || pf.path !== currentFileId || !st.doc) return;
    st.pendingFocus = null;
    if (!st.doc.blocks.length) return;
    const hit = pf.line
      ? st.doc.blocks.reduce((best, b) => (!best || Math.abs(b.startLine - pf.line) < Math.abs(best.startLine - pf.line) ? b : best), null)
      : st.doc.blocks[0];
    const el = host.querySelector(`.ve-block[data-block-id="${hit.id}"]`);
    if (!el) return;
    if (pf.top !== null) host.scrollTop += el.getBoundingClientRect().top - host.getBoundingClientRect().top - pf.top;
    setActiveBlock(hit.id);
    const ed = el.querySelector('.ve-editable, .ve-cell-input, .ve-caption-input, textarea');
    if (ed) ed.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ main render loop

  let cachedBib = [];

  async function renderFromModel() {
    const host = $('visual-editor');
    if (!host || !isActive() || !editor || !editor.getModel()) return;
    const src = editor.getModel().getValue();
    if (st.renderedFile !== currentFileId) {
      // a file switch: the file just left is part of the article now, with the text it had here
      for (const p of [...st.texts.keys()]) st.texts.delete(p);
      if (st.renderedFile && typeof st.lastOwnText === 'string') st.texts.set(st.renderedFile, st.lastOwnText);
      st.renderedFile = currentFileId;
      st.activeId = null;
      st.rawOpen.clear();
      if (st.pendingFocus && st.pendingFocus.path !== currentFileId) st.pendingFocus = null;
    }
    st.lastOwnText = src;
    const doc = VisualParser.parse(src);
    st.doc = doc;
    const [bib, asm] = await Promise.all([loadBibEntries(false), buildAssembly(doc).catch(() => null)]);
    cachedBib = bib;
    if (!isActive() || st.doc !== doc) return;
    st.assembly = asm;
    renderBlocks();
  }

  function renderBlockContent(b, foreign) {
    if (!foreign && st.rawOpen.has(b.id) && b.type !== 'raw') return renderRawEditor(b, b.type.toUpperCase());
    if (b.type === 'heading') return renderHeadingBlock(b, cachedBib);
    if (b.type === 'keywords') return renderKeywordsBlock(b);
    if (b.type === 'abstract') return renderAbstractBlock(b, cachedBib);
    if (b.type === 'math') return renderMathBlock(b);
    if (b.type === 'table') return renderTableBlock(b);
    if (b.type === 'figure') return renderFigureBlock(b);
    if (b.type === 'list') return renderListBlock(b, cachedBib);
    if (b.type === 'paragraph') return renderParagraphBlock(b, cachedBib);
    if (isReferencesBlock(b)) return renderReferencesBlock(b, foreign);
    return renderRawStrip(b);
  }

  function renderOwnBlock(b) {
    const el = h('div', {
      class: 've-block ve-type-' + b.type + (b.id === st.activeId ? ' active' : ''),
      'data-block-id': b.id,
      'data-type': b.type,
      'data-start-line': b.startLine,
      'data-end-line': b.endLine
    });
    el.addEventListener('mousedown', () => setActiveBlock(b.id));
    el.append(renderBlockContent(b, false));
    return el;
  }

  function renderEmptyCard() {
    return h('div', { class: 've-empty' },
      h('p', null, tr('This document has no body blocks yet.')),
      h('button', {
        type: 'button',
        class: 'btn btn-primary',
        onclick: () => insertAfterBlock(null, `\\section{${tr('Introduction')}}\n\n${tr('Start writing here.')}`, true)
      }, '+ ' + tr('Start writing'))
    );
  }

  function renderBottomAdd(last) {
    return h('div', { class: 've-bottom-add' },
      h('button', { type: 'button', class: 'btn', onclick: () => insertAfterBlock(last, tr('New paragraph.'), true) }, '+ ' + tr('Paragraph')),
      h('button', { type: 'button', class: 'btn', onclick: () => insertAfterBlock(last, `\\section{${tr('New section')}}`, true) }, '+ ' + tr('Section'))
    );
  }

  function renderBlocks() {
    const host = $('visual-editor');
    if (!host || !st.doc) return;
    const scrollTop = host.scrollTop;
    host.textContent = '';

    // the assembled article belongs to the parse it was built with; a newer parse shows the open file alone until it is rebuilt
    const asm = st.assembly && st.assembly.ownDoc === st.doc ? st.assembly : null;
    const topbar = renderTopbar(!!asm);
    const canvas = h('div', { class: 've-canvas' });

    if (asm && st.whole) {
      canvas.classList.add('ve-whole');
      const headOf = (doc, editable) => st.preambleRawOpen ? renderHeaderCard(doc) : renderFrontCard(doc, editable);
      if (asm.main === currentFileId) {
        const headerCard = headOf(st.doc, true);
        if (headerCard) canvas.append(headerCard);
      } else if (asm.mainDoc && asm.mainDoc.hasDocument) {
        const body = h('div', { class: 've-foreign-body' }, headOf(asm.mainDoc, false));
        body.inert = true;
        const el = h('div', { class: 've-foreign ve-foreign-header', 'data-file': asm.main, title: tr('From {0}. Click to edit this part.', asm.main) }, body);
        el.addEventListener('mousedown', e => {
          if (e.button !== 0) return;
          e.preventDefault();
          openArticlePart(asm.main, 0, el);
        });
        canvas.append(el);
      }
      let lastOwn = null;
      let lastOwnEl = null;
      const hidden = frontHiddenBlocks(asm.items.filter(it => it.kind === 'block').map(it => it.block));
      for (const it of asm.items) {
        if (it.kind === 'block' && hidden.has(it.block)) { if (it.own) lastOwn = it.block; continue; }
        let el;
        if (it.kind === 'file') el = renderFileMark(it.path);
        else if (it.kind === 'empty') el = renderEmptyCard();
        else if (it.own) { el = renderOwnBlock(it.block); lastOwn = it.block; }
        else el = renderForeignBlock(it.block, it.path);
        canvas.append(el);
        if (it.kind === 'empty' || it.own) lastOwnEl = el;
      }
      if (lastOwn && lastOwnEl) lastOwnEl.after(renderBottomAdd(lastOwn));
    } else {
      const headerCard = st.preambleRawOpen ? renderHeaderCard(st.doc) : renderFrontCard(st.doc, true);
      if (headerCard) canvas.append(headerCard);
      if (!st.doc.blocks.length) {
        canvas.append(renderEmptyCard());
      } else {
        const hidden = frontHiddenBlocks(st.doc.blocks);
        for (const b of st.doc.blocks) if (!hidden.has(b)) canvas.append(renderOwnBlock(b));
        canvas.append(renderBottomAdd(st.doc.blocks[st.doc.blocks.length - 1]));
      }
    }

    host.append(topbar, canvas);
    host.scrollTop = scrollTop;
    if (st.activeId) setActiveBlock(st.activeId);
    settlePendingFocus(host);
  }

  // ------------------------------------------------------------------ mode switching & navigation

  function updateVisibility() {
    const toggle = $('editor-mode-toggle');
    const codeBtn = $('mode-code-btn');
    const visBtn = $('mode-visual-btn');
    const monacoEl = $('monaco-container');
    const blameEl = $('blame-gutter');
    const visualEl = $('visual-editor');

    const tex = isTexFile();
    if (toggle) toggle.style.display = tex ? 'inline-flex' : 'none';
    const vis = isActive();
    if (codeBtn) codeBtn.classList.toggle('active', !vis);
    if (visBtn) visBtn.classList.toggle('active', vis);

    if (monacoEl) monacoEl.style.display = vis ? 'none' : '';
    if (blameEl && vis) blameEl.style.display = 'none';
    if (visualEl) visualEl.style.display = vis ? 'flex' : 'none';

    if (window.EditorToolbar && EditorToolbar.refresh) EditorToolbar.refresh();
    if (vis) renderFromModel();
    else if (typeof editor !== 'undefined' && editor) {
      closePop();
      setTimeout(() => editor.layout(), 0);
    }
  }

  function setMode(mode) {
    flushPendingCommit();
    st.mode = mode === 'visual' ? 'visual' : 'code';
    savePrefMode(st.mode);
    updateVisibility();
  }

  function revealLine(line) {
    if (!isActive() || !st.doc) return false;
    const n = Number(line) || 1;
    let hit = st.doc.blocks.find(b => n >= b.startLine && n <= b.endLine);
    if (!hit) {
      // pick nearest block before or after line
      hit = st.doc.blocks.reduce((best, b) => {
        const d = Math.min(Math.abs(n - b.startLine), Math.abs(n - b.endLine));
        return !best || d < best.d ? { b, d } : best;
      }, null);
      hit = hit ? hit.b : null;
    }
    if (!hit) return false;
    const host = $('visual-editor');
    const el = host && host.querySelector(`.ve-block[data-block-id="${hit.id}"]`);
    if (!el) return false;
    setActiveBlock(hit.id);
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('ve-flash');
    void el.offsetWidth;
    el.classList.add('ve-flash');
    setTimeout(() => el.classList.remove('ve-flash'), 1700);
    return true;
  }

  function scheduleRender() {
    clearTimeout(st.renderTimer);
    st.renderTimer = setTimeout(() => { if (isActive()) renderFromModel(); }, 140);
  }

  function init() {
    st.mode = loadPrefMode();
    st.whole = loadPrefWhole();
    if (typeof editor === 'undefined' || !editor) return;

    editor.onDidChangeModelContent(() => {
      if (st.applyingFromVisual) return;
      if (isActive()) scheduleRender();
    });
    editor.onDidChangeModelLanguage(() => {
      st.activeId = null;
      st.rawOpen.clear();
      updateVisibility();
    });
    editor.onDidChangeModel(() => {
      st.activeId = null;
      st.rawOpen.clear();
      updateVisibility();
    });

    window.addEventListener('collab-synced', () => { if (isActive()) scheduleRender(); });
    window.addEventListener('tree-refreshed', () => {
      clearImageCache();
      st.bibCache = null;
      for (const p of [...st.texts.keys()]) if (p !== st.renderedFile) st.texts.delete(p);
      if (isActive()) scheduleRender();
    });
    window.addEventListener('ld-lang-change', () => { if (isActive()) renderBlocks(); });

    document.addEventListener('mousedown', e => {
      if (st.pop && !st.pop.contains(e.target) && !e.target.closest('.ve-fbtn') && !e.target.closest('.ve-tbtn') && !e.target.closest('.ve-tok')) {
        closePop();
      }
    }, true);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closePop();
    });

    updateVisibility();
  }

  if (typeof editor !== 'undefined' && editor) init();
  else window.addEventListener('editor-ready', init, { once: true });

  window.VisualEditor = {
    setMode,
    getMode: () => st.mode,
    isActive,
    revealLine,
    refresh: renderFromModel,
    flush: flushPendingCommit
  };
})();
