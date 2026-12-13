// Picture previews for the Visual editor: a figure drawn with LaTeX (TikZ, or a code listing) is compiled on its own, with the
// project's preamble, by the browser's pdfLaTeX, and shown as an image. Nothing is written to the project.
// Classic script: exposes window.VisualFigurePreview. Uses at call time gatherProject, familiesFor,
// getTexliveEngine, pdfMapPrefix, outputGet (editor scripts) and PdfView.loadLib (PDF.js).
(function () {
  'use strict';

  const JOB = '__neoleaf_visual_figure';
  const SCALE = 3;           // PDF.js scale of the drawing (CSS px per PDF point); sharp on high-density screens
  const PAD = 6;             // white border kept around the cropped drawing, in canvas pixels
  const MAX_CACHE = 40;
  const MAX_INSTALL_ROUNDS = 6;
  const cache = new Map();   // key -> Promise<{ url, width } | { error }>
  let queue = Promise.resolve();

  // Packages that only XeLaTeX or LuaLaTeX load: the preview (pdfLaTeX) cannot draw with them.
  const NON_PDFTEX = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(fontspec|unicode-math|polyglossia|luacode|luatexja|xeCJK)\b/;

  // The drawing part of a figure environment: without the float, the caption and the label.
  function figureBody(raw) {
    let s = String(raw || '');
    const open = /^\s*\\begin\{(figure\*?)\}\s*(?:\[[^\]]*\])?/.exec(s);
    let wide = false;
    if (open) {
      wide = open[1] === 'figure*';
      s = s.slice(open[0].length);
      s = s.replace(new RegExp('\\\\end\\{' + open[1].replace('*', '\\*') + '\\}\\s*$'), '');
    }
    for (const cmd of ['caption', 'label']) {
      for (let guard = 0; guard < 20; guard++) {
        const hit = window.VisualParser.findCommandArg(s, cmd, 0, s.length);
        if (!hit) break;
        s = s.slice(0, hit.start) + s.slice(hit.end);
      }
    }
    return { body: s.trim(), wide };
  }

  function preambleOf(text) {
    const m = /\\begin\s*\{document\}/.exec(text || '');
    return m ? text.slice(0, m.index) : null;
  }

  // The figure is set in a box as wide as the column and shipped out as a page of its own size (no headers,
  // footers or line numbers), with room on the right for drawings wider than the column.
  function documentFor(preamble, body, wide) {
    return preamble +
      '\\begin{document}\n' +
      '\\setbox0=\\vbox{\\hsize=' + (wide ? '\\textwidth' : '\\columnwidth') + '\\linewidth=\\hsize\\parindent=0pt\n' +
      body + '\n\\par}\n' +
      '\\pdfpagewidth=\\dimexpr\\wd0+12cm\\relax\\pdfpageheight=\\dimexpr\\ht0+\\dp0+2cm\\relax\n' +
      '\\pdfhorigin=1cm\\pdfvorigin=1cm\\shipout\\box0\n' +
      '\\end{document}\n';
  }

  // A short, readable reason from the TeX log.
  function reasonFrom(log) {
    const lines = String(log || '').split(/\r?\n/);
    const i = lines.findIndex(l => l.startsWith('! '));
    if (i < 0) {
      const nf = /File `([^']+)' not found/.exec(log || '');
      return nf ? T('Missing file {0}', nf[1]) : T('LaTeX stopped without a message');
    }
    const msg = lines[i].slice(2).trim();
    const color = /Undefined color `([^']+)'/.exec(msg);
    if (color) return T('Undefined color {0}', color[1]);
    if (/^Undefined control sequence/.test(msg)) {
      const ctx = lines[i + 1] || '';
      const cmds = ctx.match(/\\[A-Za-z@]+/g);
      if (cmds && cmds.length) return T('Undefined command {0}', cmds[cmds.length - 1]);
    }
    const file = /File `([^']+)' not found/.exec(msg);
    if (file) return T('Missing file {0}', file[1]);
    return msg.replace(/^(?:Package \S+|LaTeX) Error:\s*/, '');
  }

  // Draws page 1 of the PDF and crops it to what is not white.
  async function rasterize(pdfBytes) {
    const lib = await window.PdfView.loadLib();
    const doc = await lib.getDocument({ data: pdfBytes, isEvalSupported: false }).promise;
    try {
      const page = await doc.getPage(1);
      const vp = page.getViewport({ scale: SCALE });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let x0 = width, y0 = height, x1 = -1, y1 = -1;
      for (let y = 0; y < height; y++) {
        const row = y * width * 4;
        for (let x = 0; x < width; x++) {
          const o = row + x * 4;
          if (data[o] < 250 || data[o + 1] < 250 || data[o + 2] < 250) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
      }
      if (x1 < 0) return { error: T('The figure is empty') };
      x0 = Math.max(0, x0 - PAD); y0 = Math.max(0, y0 - PAD);
      x1 = Math.min(width - 1, x1 + PAD); y1 = Math.min(height - 1, y1 + PAD);
      const out = document.createElement('canvas');
      out.width = x1 - x0 + 1;
      out.height = y1 - y0 + 1;
      out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      // shown at its printed size (1 pt = 4/3 CSS px), never wider than the card
      return { url: out.toDataURL('image/png'), width: Math.round(out.width / SCALE * 4 / 3) };
    } finally {
      try { doc.destroy(); } catch (_) {}
    }
  }

  async function compileOnce(files, preamble, body, wide) {
    const name = JOB + '.tex';
    const input = [...files.entries()].map(([path, content]) => ({ path, content }));
    input.push({ path: name, content: documentFor(preamble, body, wide) });
    const engine = await getTexliveEngine(await familiesFor(files));
    const maps = pdfMapPrefix(files);
    const args = maps ? ['-jobname=' + JOB] : [];
    return engine.compile({ mainTex: maps ? maps + '\\input{' + name + '}' : name, files: input, extraArgs: args });
  }

  // Installs (into the browser's package cache, as the main compilation does) what the log says is missing.
  // Returns true when something new was installed.
  async function installMissing(log, tried) {
    if (typeof missingFromLog !== 'function' || typeof importQuiet !== 'function') return false;
    if (typeof projectConfig !== 'undefined' && projectConfig && projectConfig.autoInstall === false) return false;
    const missing = [...missingFromLog(log).entries()].filter(([file]) => !tried.has(file));
    let installed = false;
    for (const [file, candidates] of missing.slice(0, 6)) {
      tried.add(file);
      const r = await importQuiet({ file });
      if (!r.error) { installed = true; continue; }
      for (const pkg of candidates) {
        const r2 = await importQuiet({ package: pkg });
        if (!r2.error) { installed = true; break; }
      }
    }
    return installed;
  }

  async function draw(body, wide) {
    const { files, main } = await gatherProject();
    const mainText = files.get(main);
    const preamble = preambleOf(typeof mainText === 'string' ? mainText : '');
    if (preamble === null) return { error: T('The main file has no document body') };
    if (NON_PDFTEX.test(preamble)) return { error: T('Figure previews are drawn with pdfLaTeX, and this preamble needs XeLaTeX or LuaLaTeX') };
    const key = preamble + '\u0000' + wide + '\u0000' + body;
    if (cache.has(key)) return cache.get(key);
    const job = queue.then(async () => {
      let project = files;
      const tried = new Set();
      for (let round = 0; ; round++) {
        const result = await compileOnce(project, preamble, body, wide);
        const pdf = outputGet(result && result.outputs, JOB + '.pdf');
        if (pdf && pdf.length) return rasterize(pdf);
        const log = (result && (result.log || '')) + (result && result.stdout ? '\n' + result.stdout : '');
        // a package the browser does not have yet: install it like the main compilation does, then try again
        if (round < MAX_INSTALL_ROUNDS && await installMissing(log, tried)) {
          project = (await gatherProject()).files;
          continue;
        }
        return { error: reasonFrom(log) };
      }
    }).catch(err => ({ error: (err && err.message) || String(err), transient: true }));
    queue = job;
    cache.set(key, job);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
    // a failure of the engine (not of the figure) is not kept: the next try may work
    job.then(r => { if (r && r.transient && cache.get(key) === job) cache.delete(key); });
    return job;
  }

  // Fills `host` with the drawing of the figure whose LaTeX is `raw`, when the host is on the screen.
  // `opts.listingsBefore`: how many listings are numbered before this figure, so that \thelstlisting
  // inside it shows the number of the PDF.
  function render(host, raw, opts) {
    const fb = figureBody(raw);
    const wide = fb.wide;
    const before = Math.max(0, Math.floor(Number(opts && opts.listingsBefore) || 0));
    if (before) host.dataset.listingsBefore = String(before);
    const body = (before ? '\\ifcsname c@lstlisting\\endcsname\\setcounter{lstlisting}{' + before + '}\\fi\n' : '') + fb.body;
    const start = () => {
      draw(body, wide).catch(err => ({ error: (err && err.message) || String(err) })).then(res => {
        if (!host.isConnected) return;
        host.classList.remove('ve-fig-drawing');
        host.textContent = '';
        if (res && res.url) {
          const img = document.createElement('img');
          img.className = 've-fig-img ve-fig-drawn';
          img.src = res.url;
          img.alt = T('Figure drawn with LaTeX');
          img.style.width = res.width + 'px';
          host.append(img);
        } else {
          const err = document.createElement('div');
          err.className = 've-fig-badge missing ve-fig-error';
          err.textContent = T('The figure could not be drawn: {0}', (res && res.error) || '?');
          host.append(err);
        }
      });
    };
    if (typeof IntersectionObserver === 'function') {
      const io = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) { io.disconnect(); start(); }
      }, { rootMargin: '400px' });
      io.observe(host);
    } else {
      start();
    }
  }

  window.VisualFigurePreview = { render, figureBody, reasonFrom };
})();
