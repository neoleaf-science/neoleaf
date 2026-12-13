import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { editorValue, newSession, openInTree, openProject, poll, type Session } from '../helpers';

const SAMPLE_TEX = `\\documentclass{article}
\\title{Sample Paper}
\\author{Ana Souza}
\\date{2026}
\\begin{document}
\\maketitle

\\begin{abstract}
Short summary with \\textbf{bold} and $E=mc^2$.
\\end{abstract}

\\keywords{energy, forecasting}

\\section{Introduction}\\label{sec:intro}

First paragraph citing \\cite{einstein1905} and referencing Table~\\ref{tab:results} with 50\\% gain.

\\begin{table}[htbp]
\t\\centering
\t\\caption{Test errors}
\t\\label{tab:results}
\t\\begin{tabular}{lcc}
\t\t\\hline
\t\tModel & MAE & RMSE \\\\
\t\t\\hline
\t\tPersistence & 112.1 & 140.8 \\\\
\t\tLinear & 59.4 & 70.2 \\\\
\t\t\\hline
\t\\end{tabular}
\\end{table}

\\begin{itemize}
\t\\item First item
\t\\item Second item
\\end{itemize}

\\begin{equation}
y = ax + b
\\end{equation}

\\begin{tikzpicture}
\\draw (0,0) -- (1,1);
\\end{tikzpicture}

\\end{document}
`;

describe('visual latex editor', () => {
  let s: Session;
  beforeAll(async () => {
    s = await newSession();
    await openProject(s.page);
  });
  afterAll(async () => { await s.context.close(); });

  test('VisualParser parses blocks, inline tokens and round-trips safely', async () => {
    const res = await s.page.evaluate((src) => {
      const VP = (window as any).VisualParser;
      const doc = VP.parse(src);
      const types = doc.blocks.map((b: any) => b.type);
      const para = doc.blocks.find((b: any) => b.type === 'paragraph');
      const inlineTypes = VP.parseInline(para.text).map((n: any) => n.type);
      const tbl = doc.blocks.find((b: any) => b.type === 'table');
      const serTbl = VP.serializeTable(tbl.table);
      const escaped = VP.escapePlainText('50% & $10 #1_a');
      const complexTbl = VP.parseTable('\\begin{tabular}{cc}\\multicolumn{2}{c}{A}\\\\\\end{tabular}', 'tabular');
      return {
        hasDoc: doc.hasDocument,
        title: doc.meta.title?.value,
        types,
        inlineTypes,
        rows: tbl.table.rows,
        serTbl,
        escaped,
        complexFlag: complexTbl.complex
      };
    }, SAMPLE_TEX);

    expect(res.hasDoc).toBe(true);
    expect(res.title).toBe('Sample Paper');
    expect(res.types).toEqual(['raw', 'abstract', 'keywords', 'heading', 'paragraph', 'table', 'list', 'math', 'raw']);
    expect(res.inlineTypes).toContain('cite');
    expect(res.inlineTypes).toContain('ref');
    expect(res.rows[0]).toEqual(['Model', 'MAE', 'RMSE']);
    expect(res.rows[2]).toEqual(['Linear', '59.4', '70.2']);
    expect(res.serTbl).toContain('\\caption{Test errors}');
    expect(res.escaped).toBe('50\\% \\& \\$10 \\#1\\_a');
    expect(res.complexFlag).toBe(true);
  }, 60000);

  test('toggles between Code and Visual on .tex files and hides toggle on .bib', async () => {
    await s.page.evaluate((t) => { (globalThis as any).eval('editor').setValue(t); }, SAMPLE_TEX);
    expect(await s.page.locator('#editor-mode-toggle').isVisible()).toBe(true);

    await openInTree(s.page, 'references.bib');
    await poll(() => s.page.locator('#editor-mode-toggle').isVisible(), v => v === false, 5000);
    expect(await s.page.locator('#editor-mode-toggle').isVisible()).toBe(false);

    await openInTree(s.page, 'main.tex');
    await poll(() => s.page.locator('#editor-mode-toggle').isVisible(), v => v === true, 5000);
    await s.page.evaluate((t) => { (globalThis as any).eval('editor').setValue(t); }, SAMPLE_TEX);

    await s.page.click('#mode-visual-btn');
    await s.page.locator('#visual-editor .ve-heading-text').first().waitFor({ state: 'visible', timeout: 10000 });
    expect(await s.page.locator('#visual-editor').isVisible()).toBe(true);
    expect(await s.page.locator('#monaco-container').isVisible()).toBe(false);
    expect(await s.page.locator('#visual-editor .ve-heading-text').first().textContent()).toContain('Introduction');
    expect(await s.page.locator('#visual-editor .ve-tok-cite').first().isVisible()).toBe(true);
    expect(await s.page.locator('#visual-editor .ve-tok-ref').first().isVisible()).toBe(true);
  }, 60000);

  test('component lines and controls stay hidden until the mouse is over the block', async () => {
    const block = s.page.locator('#visual-editor .ve-type-table').first();
    const look = () => block.evaluate((el) => {
      const cs = (q: string) => getComputedStyle(el.querySelector(q) as Element);
      return {
        blockBorder: getComputedStyle(el).borderTopColor,
        actions: cs('.ve-card-actions').opacity,
        foot: cs('.ve-tbl-foot').opacity,
        cellSide: cs('.ve-tbl-head-row td, .ve-tbl-head-row th').borderLeftColor,
        caption: cs('.ve-caption-input').borderTopColor,
        bar: getComputedStyle(el, '::before').opacity,
      };
    });
    const hidden = (c: string) => c === 'transparent' || /rgba\(.*,\s*0\)$/.test(c);

    await s.page.mouse.move(1, 1);
    const rest = await poll(look, v => v.actions === '0' && v.bar === '0', 5000);
    expect(hidden(rest.blockBorder)).toBe(true);
    expect(rest.foot).toBe('0');
    expect(hidden(rest.cellSide)).toBe(true);
    expect(hidden(rest.caption)).toBe(true);

    await block.hover();
    const over = await poll(look, v => v.actions === '1' && v.bar === '1', 5000);
    expect(hidden(over.blockBorder)).toBe(false);
    expect(over.foot).toBe('1');
    expect(hidden(over.cellSide)).toBe(false);
    expect(hidden(over.caption)).toBe(false);

    await s.page.mouse.move(1, 1);
    await poll(look, v => v.actions === '0', 5000);
  }, 60000);

  test('citations and references read as bold text and only take their color under the mouse', async () => {
    const hidden = (c: string) => c === 'transparent' || /rgba\(.*,\s*0\)$/.test(c);
    for (const kind of ['cite', 'ref']) {
      const tok = s.page.locator(`#visual-editor .ve-tok-${kind}`).first();
      const look = () => tok.evaluate((el) => {
        const cs = getComputedStyle(el);
        const host = getComputedStyle(el.closest('.ve-editable') as Element);
        return {
          weight: Number(cs.fontWeight),
          sameColor: cs.color === host.color,
          bg: cs.backgroundColor,
          border: cs.borderTopColor,
        };
      });

      await s.page.mouse.move(1, 1);
      const rest = await poll(look, v => v.sameColor && hidden(v.bg), 5000);
      expect(rest.weight).toBeGreaterThanOrEqual(700);
      expect(hidden(rest.border)).toBe(true);

      await tok.hover();
      const over = await poll(look, v => !v.sameColor && !hidden(v.bg), 5000);
      expect(over.weight).toBeGreaterThanOrEqual(700);
      expect(hidden(over.border)).toBe(false);

      await s.page.mouse.move(1, 1);
      await poll(look, v => v.sameColor && hidden(v.bg), 5000);
    }
  }, 60000);

  test('edits paragraph text and escapes special chars into Monaco, and Undo reverts it', async () => {
    const para = s.page.locator('#visual-editor .ve-type-paragraph .ve-editable').first();
    await para.click();
    await para.evaluate((el) => {
      el.append(document.createTextNode(' Added 100% note.'));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await s.page.evaluate(() => (window as any).VisualEditor.flush());

    const afterEdit = await editorValue(s.page);
    expect(afterEdit).toContain('Added 100\\% note.');

    await s.page.click('#ve-tb-undo');
    await poll(() => editorValue(s.page), v => !v.includes('Added 100\\% note.'), 5000);
  }, 60000);

  test('edits table cell and supports Excel TSV paste into grid', async () => {
    const cell = s.page.locator('#visual-editor .ve-cell-input').first();
    await cell.fill('Method');
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    expect(await editorValue(s.page)).toContain('Method & MAE & RMSE');

    // Paste 2x2 TSV matrix starting at row 1 col 0
    const row1Col0 = s.page.locator('#visual-editor .ve-cell-input[data-r="1"][data-c="0"]');
    await row1Col0.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'Baseline\t99.9\nTree\t42.0');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await poll(() => editorValue(s.page), v => v.includes('Baseline & 99.9') && v.includes('Tree & 42.0'), 5000);
  }, 60000);

  test('citation picker inserts \\cite{...} from bibliography', async () => {
    const para = s.page.locator('#visual-editor .ve-type-paragraph .ve-editable').first();
    await para.click();
    await s.page.click('#ve-tb-cite');
    const pop = s.page.locator('.ve-pop');
    await pop.waitFor({ state: 'visible', timeout: 5000 });
    await pop.locator('.ve-pop-row').first().waitFor({ state: 'visible', timeout: 5000 });
    await pop.locator('.ve-pop-row').first().click();
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    const tex = await editorValue(s.page);
    expect((tex.match(/\\cite\{/g) || []).length).toBeGreaterThanOrEqual(2);
  }, 60000);

  test('per-block LaTeX toggle, Outline navigation and switching back to Code work', async () => {
    // Outline click highlights block in Visual mode
    await s.page.locator('#outline-list .outline-item').first().click();
    await poll(() => s.page.locator('#visual-editor .ve-block.active').getAttribute('data-type'), v => v === 'heading', 5000);

    // Toggle block raw LaTeX
    await s.page.locator('#visual-editor .ve-float-bar [data-action="latex"]').click();
    await s.page.locator('#visual-editor .ve-block.active .ve-raw-ta').waitFor({ state: 'visible', timeout: 5000 });
    await s.page.locator('#visual-editor .ve-block.active .ve-card-btn', { hasText: 'Visual' }).click();
    await s.page.locator('#visual-editor .ve-block.active .ve-heading-text').waitFor({ state: 'visible', timeout: 5000 });

    // Switch back to Code mode
    await s.page.click('#mode-code-btn');
    await s.page.locator('#monaco-container').waitFor({ state: 'visible', timeout: 5000 });
    expect(await s.page.locator('#visual-editor').isVisible()).toBe(false);
  }, 60000);

  test('Visual shows the whole article, assembled from the main file and its \\input/\\include files', async () => {
    await s.page.evaluate(async () => {
      const w = window as any;
      await w.BrowserGit.writeFile('sections/intro.tex', '\\section{Background}\n\nText that lives in the intro file.\n');
      await w.BrowserGit.writeFile('sections/method.tex', '\\section{Method}\n\nText that lives in the method file.\n\n\\input{sections/details}\n');
      await w.BrowserGit.writeFile('sections/details.tex', 'Nested details paragraph.\n');
      await w.FT.refresh();
    });
    await openInTree(s.page, 'main.tex');
    await s.page.evaluate(() => {
      (globalThis as any).eval('editor').setValue([
        '\\documentclass{article}', '\\title{Whole Paper}', '\\begin{document}', '\\maketitle', '',
        'Opening paragraph of the main file.', '', '\\input{sections/intro}', '', '\\include{sections/method}', '',
        'Closing paragraph of the main file.', '', '\\end{document}', '',
      ].join('\n'));
    });
    await s.page.click('#mode-visual-btn');

    const order = ['Opening paragraph of the main file.', 'Text that lives in the intro file.', 'Text that lives in the method file.', 'Nested details paragraph.', 'Closing paragraph of the main file.'];
    const text = await poll(() => s.page.locator('#visual-editor .ve-canvas').innerText(), t => order.every(o => t.includes(o)), 10000);
    const pos = order.map(o => text.indexOf(o));
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(text).toContain('Background');
    expect(text).toContain('Method');

    // the main file stays editable; the parts of other files are shown in place and say where they come from
    const own = s.page.locator('#visual-editor .ve-block[data-block-id]', { hasText: 'Opening paragraph' }).locator('.ve-editable');
    expect(await own.getAttribute('contenteditable')).toBe('true');
    const intro = s.page.locator('#visual-editor .ve-block.ve-foreign', { hasText: 'Text that lives in the intro file.' });
    expect(await intro.getAttribute('data-file')).toBe('sections/intro.tex');
    expect(await intro.evaluate(el => (el.firstElementChild as HTMLElement).inert)).toBe(true);
    expect(await s.page.locator('#visual-editor .ve-block.ve-foreign', { hasText: 'Nested details' }).getAttribute('data-file')).toBe('sections/details.tex');
    // the \input lines turned into the text they bring in
    expect(text).not.toContain('\\input{sections/intro}');
  }, 60000);

  test('clicking a part of another file opens that file and keeps the whole article on screen', async () => {
    await s.page.locator('#visual-editor .ve-block.ve-foreign', { hasText: 'Text that lives in the intro file.' }).click();
    await s.page.waitForFunction(() => (globalThis as any).eval('currentFileId') === 'sections/intro.tex', null, { timeout: 10000 });

    const para = s.page.locator('#visual-editor .ve-block[data-block-id]', { hasText: 'Text that lives in the intro file.' }).locator('.ve-editable');
    await poll(() => para.count(), n => n === 1, 10000);
    // the rest of the article is still there, now as parts of other files
    const main = s.page.locator('#visual-editor .ve-block.ve-foreign', { hasText: 'Closing paragraph of the main file.' });
    await poll(() => main.count(), n => n === 1, 10000);
    expect(await main.getAttribute('data-file')).toBe('main.tex');

    await para.evaluate((el) => {
      el.append(document.createTextNode(' Edited in place.'));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    expect(await editorValue(s.page)).toContain('Text that lives in the intro file. Edited in place.');

    // the toolbar switch shows only the open file, and back
    await s.page.click('#ve-tb-whole');
    await poll(() => s.page.locator('#visual-editor .ve-canvas').innerText(), t => !t.includes('Closing paragraph of the main file.'), 5000);
    await s.page.click('#ve-tb-whole');
    await poll(() => s.page.locator('#visual-editor .ve-canvas').innerText(), t => t.includes('Closing paragraph of the main file.'), 5000);
    await s.page.click('#mode-code-btn');
  }, 60000);

  test('before the first section only the title, the authors and the abstract show; the LaTeX tags come back on request', async () => {
    await openInTree(s.page, 'main.tex');
    const src = [
      '\\documentclass[12pt]{article}', '\\usepackage{sbc-template}', '\\sloppy',
      '\\title{Response Time in Court Units}', '\\author{Ana Souza\\inst{1}, Bruno Lima\\inst{1,2}}',
      '\\address{Institute of Computing -- UFBA\\\\', '  Salvador \\email{ana@example.org}', '\\nextinstitute', '  Court of Justice}', '\\date{March 2026}', '\\begin{document}', '', '\\maketitle', '\\thispagestyle{empty}', '',
      '% the English abstract is required', '\\begin{abstract}', 'We compare simple models.', '\\end{abstract}', '',
      '\\begin{resumo}', 'Comparamos modelos simples.', '\\end{resumo}', '', '\\vspace{2mm}', '',
      '\\section{Introduction}', '', 'Body text.', '', '\\newpage', '', '\\end{document}', '',
    ].join('\n');
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, src);
    await s.page.click('#mode-visual-btn');
    const canvas = s.page.locator('#visual-editor .ve-canvas');
    const text = await poll(() => canvas.innerText(), t => t.includes('Body text.'), 10000);
    const front = text.slice(0, text.indexOf('Introduction'));
    for (const tag of ['maketitle', 'thispagestyle', 'begin{resumo}', 'vspace', 'English abstract is required', 'Preamble']) expect(front).not.toContain(tag);
    expect(await s.page.locator('#visual-editor .ve-front-title').innerText()).toBe('Response Time in Court Units');
    const authors = await s.page.locator('#visual-editor .ve-front-authors').innerText();
    expect(authors).toContain('Ana Souza');
    expect(authors).toContain('Bruno Lima');
    expect(authors).not.toContain('inst');
    // the rest of the cover, simplified: the address keeps its lines, without the e-mail
    expect(await s.page.locator('#visual-editor .ve-front-address').innerText()).toBe('Institute of Computing \u2013 UFBA\nSalvador\nCourt of Justice');
    expect(await s.page.locator('#visual-editor .ve-front-date').innerText()).toBe('March 2026');
    // both abstracts (abstract and the Portuguese resumo) are shown as text
    expect(await s.page.locator('#visual-editor .ve-block.ve-type-abstract').count()).toBe(2);
    expect(front).toContain('We compare simple models.');
    expect(front).toContain('Comparamos modelos simples.');
    expect(front.toUpperCase()).toContain('RESUMO');
    // after the first section, the tags show as before
    expect(text.slice(text.indexOf('Introduction'))).toContain('newpage');
    // no stray text in the toolbar of a single-file article
    expect(await s.page.locator('#visual-editor .ve-topbar').innerText()).not.toContain('null');

    // the title is edited in place
    await s.page.locator('#visual-editor .ve-front-title').click();
    const inp = s.page.locator('#visual-editor .ve-front input.ve-meta-input').first();
    await inp.fill('Response Time in Courts');
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    expect(await editorValue(s.page)).toContain('\\title{Response Time in Courts}');

    // "Edit preamble" brings the hidden LaTeX back, "Hide LaTeX" hides it again
    await s.page.locator('#visual-editor .ve-front').hover();
    await s.page.locator('#visual-editor .ve-front-latex').click();
    await poll(() => canvas.innerText(), t => t.includes('\\maketitle') && t.includes('vspace'), 5000);
    await s.page.locator('#visual-editor .ve-header-card').hover();
    await s.page.getByRole('button', { name: 'Hide LaTeX' }).click();
    await poll(() => canvas.innerText(), t => !t.includes('\\maketitle'), 5000);
    await s.page.click('#mode-code-btn');
  }, 60000);

  test('a thesis cover (abntex2) shows title, author, institution, advisor, place and date; a field with lines is edited as text', async () => {
    await openInTree(s.page, 'main.tex');
    const src = [
      '\\documentclass{abntex2}', '\\titulo{Previsão de Demanda}', '\\autor{Ana Souza}',
      '\\instituicao{Universidade Federal da Bahia\\\\', '  Instituto de Computação}', '\\orientador{Prof. Dr. João Lima}',
      '\\local{Salvador}', '\\data{2026}', '\\begin{document}', '\\imprimircapa', '\\chapter{Introdução}', 'Texto.', '\\end{document}', '',
    ].join('\n');
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, src);
    await s.page.click('#mode-visual-btn');
    const canvas = s.page.locator('#visual-editor .ve-canvas');
    const text = await poll(() => canvas.innerText(), t => t.includes('Texto.'), 10000);
    expect(text.slice(0, text.indexOf('Introdução'))).not.toContain('imprimircapa');
    const front = s.page.locator('#visual-editor .ve-front');
    expect(await front.locator('.ve-front-title').innerText()).toBe('Previsão de Demanda');
    expect(await front.locator('.ve-front-authors').innerText()).toBe('Ana Souza');
    expect(await front.locator('.ve-front-address').innerText()).toBe('Universidade Federal da Bahia\nInstituto de Computação');
    expect(await front.locator('.ve-front-advisor').innerText()).toBe('Orientador: Prof. Dr. João Lima');
    expect(await front.locator('.ve-front-when').innerText()).toBe('Salvador, 2026');

    // the institution spans two lines, so it is edited in a textarea that keeps them
    await front.locator('.ve-front-address').click();
    const ta = front.locator('textarea.ve-meta-input');
    expect(await ta.inputValue()).toBe('Universidade Federal da Bahia\\\\\n  Instituto de Computação');
    await ta.fill('Universidade Federal da Bahia\\\\\n  Instituto de Matemática');
    await ta.blur();
    expect(await editorValue(s.page)).toContain('\\instituicao{Universidade Federal da Bahia\\\\\n  Instituto de Matemática}');
    expect(await front.locator('.ve-front-address').innerText()).toBe('Universidade Federal da Bahia\nInstituto de Matemática');
    await s.page.click('#mode-code-btn');
  }, 60000);

  test('\\textsc and font commands (\\textsf, \\mbox) show their words, not a LaTeX chip, and keep the command on edit', async () => {
    await openInTree(s.page, 'main.tex');
    const src = [
      '\\documentclass{article}', '\\begin{document}', '\\section{Intro}',
      'Proposed by \\textsc{Silva} and \\textsc{NASA Lab} in 2020.', '',
      'Tools such as \\textsf{Maven} and \\mbox{Gradle 8} are common.', '\\end{document}', '',
    ].join('\n');
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, src);
    await s.page.click('#mode-visual-btn');
    const para = s.page.locator('#visual-editor .ve-type-paragraph .ve-editable').first();
    await poll(() => para.innerText(), t => t.includes('Proposed by'), 10000);

    const sc = para.locator('.ve-sc');
    expect(await sc.count()).toBe(2);
    expect(await sc.first().innerText()).toBe('Silva');
    expect(await sc.first().evaluate(el => getComputedStyle(el).fontVariantCaps)).toBe('small-caps');
    expect(await para.locator('[data-tok="rawtex"]').count()).toBe(0);

    // typing inside the small caps keeps \textsc around the new text
    await sc.first().evaluate((el) => {
      el.textContent = 'Silva Santos';
      el.closest('.ve-editable')!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    const out = await editorValue(s.page);
    expect(out).toContain('Proposed by \\textsc{Silva Santos} and \\textsc{NASA Lab} in 2020.');

    // other font-only commands also show their words, styled, and survive an edit of the paragraph
    const para2 = s.page.locator('#visual-editor .ve-type-paragraph .ve-editable').nth(1);
    expect(await para2.innerText()).toBe('Tools such as Maven and Gradle 8 are common.');
    expect(await para2.locator('[data-tok="rawtex"]').count()).toBe(0);
    expect(await para2.locator('[data-cmd="textsf"]').innerText()).toBe('Maven');
    await para2.evaluate((el) => {
      el.append(document.createTextNode(' Really.'));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    expect(await editorValue(s.page)).toContain('Tools such as \\textsf{Maven} and \\mbox{Gradle 8} are common. Really.');
    await s.page.click('#mode-code-btn');
  }, 60000);

  test('a TikZ figure is drawn as an image with its caption below; a click opens its LaTeX; missing definitions show a short error', async () => {
    await openInTree(s.page, 'main.tex');
    const fig = String.raw`\begin{figure}[t]
\centering
\begin{tikzpicture}[
  font=\scriptsize,
  box/.style={draw, rounded corners=2pt, align=center, minimum height=8.5mm,
    text width=2.25cm, inner sep=2pt},
  asm/.style={box, fill=gray!10},
  eco/.style={box, fill=blue!7},
  check/.style={box, fill=red!10, draw=alertred, text width=1.95cm,
    font=\scriptsize\bfseries},
  arr/.style={-{Stealth[length=1.6mm]}, thick, color=gray!70!black},
  hdr/.style={font=\scriptsize\itshape, text=gray!60!black}
]
\node[hdr] (h1) at (0,0) {Input};
\node[hdr] (h2) at (2.85,0) {Check};
\node[hdr] (h3) at (5.7,0) {Output};

\node[asm,   below=2.5mm of h1] (a1) {Raw file:\\lines of text};
\node[check, below=2.5mm of h2] (s1) {format check};
\node[eco,   below=2.5mm of h3] (e1) {Clean table,\\one row per line};

\node[asm,   below=2.5mm of a1] (a2) {Numbers:\\$x \Rightarrow 2x$};
\node[check, below=2.5mm of s1] (s2) {range check};
\node[eco,   below=2.5mm of e1] (e2) {Scaled values,\\no negatives};

\node[asm,   below=2.5mm of a2] (a3) {Names:\\\code{parse} each one};
\node[check, below=2.5mm of s2] (s3) {spelling check};
\node[eco,   below=2.5mm of e2] (e3) {Sorted names,\\no duplicates};

\foreach \i in {1,2,3} {
  \draw[arr] (a\i) -- (s\i);
  \draw[arr] (e\i) -- (s\i);
}
\end{tikzpicture}
\caption{The pipeline: every input passes one check
before it becomes an output.}
\label{fig:pipeline}
\end{figure}`;
    const preamble = (color: boolean, code: boolean) => [
      '\\documentclass{article}', '\\usepackage{xcolor}', '\\usepackage{tikz}', '\\usetikzlibrary{positioning,arrows.meta}',
      color ? '\\definecolor{alertred}{RGB}{190,40,40}' : '', code ? '\\newcommand{\\code}[1]{\\texttt{#1}}' : '',
    ].join('\n');
    const docOf = (color: boolean, code: boolean) => preamble(color, code) + '\n\\begin{document}\n\\section{The pipeline}\nSee Figure~\\ref{fig:pipeline}.\n\n' + fig + '\n\\end{document}\n';
    const src = docOf(true, true);
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, src);
    await s.page.click('#mode-visual-btn');
    const card = s.page.locator('#visual-editor .ve-type-figure').first();
    await card.waitFor({ state: 'visible', timeout: 15000 });
    expect(await card.locator('.ve-raw-ta').count()).toBe(0);   // not the raw code any more
    const img = card.locator('img.ve-fig-drawn');
    await img.waitFor({ state: 'visible', timeout: 150000 });
    const size = await img.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight, shown: el.getBoundingClientRect().width }));
    expect(size.w).toBeGreaterThan(300);
    expect(size.h).toBeGreaterThan(100);
    expect(size.shown).toBeGreaterThan(150);

    // the caption is below the drawing and the source did not change
    const cap = card.locator('.ve-caption-input');
    expect(await cap.inputValue()).toContain('The pipeline: every input passes one check');
    const imgBox = (await img.boundingBox())!;
    const capBox = (await cap.boundingBox())!;
    expect(capBox.y).toBeGreaterThan(imgBox.y + imgBox.height - 1);
    expect(await card.locator('.ve-label-pill').innerText()).toBe('#fig:pipeline');
    expect(await editorValue(s.page)).toBe(src);

    // editing the caption changes only the caption
    await cap.fill('The pipeline, renamed.');
    await s.page.evaluate(() => (window as any).VisualEditor.flush());
    expect(await editorValue(s.page)).toBe(src.replace(/\\caption\{[^}]*\}/, '\\caption{The pipeline, renamed.}'));

    // a click on the drawing opens its LaTeX
    await img.click();
    const ta = s.page.locator('#visual-editor .ve-type-figure .ve-raw-ta').first();
    await ta.waitFor({ state: 'visible', timeout: 5000 });
    expect(await ta.inputValue()).toContain('\\begin{tikzpicture}');
    await s.page.locator('#visual-editor .ve-type-figure .ve-card-btn', { hasText: 'Visual' }).first().click();
    await s.page.locator('#visual-editor .ve-type-figure img.ve-fig-drawn').waitFor({ state: 'visible', timeout: 30000 });

    // without the color or the command of the preamble: a short error, not a blank card
    const showsError = async (doc: string, text: string) => {
      await s.page.click('#mode-code-btn');
      await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, doc);
      await s.page.click('#mode-visual-btn');
      const err = s.page.locator('#visual-editor .ve-type-figure .ve-fig-error', { hasText: text });
      await err.waitFor({ state: 'visible', timeout: 120000 });
      expect(await err.innerText()).toBe('The figure could not be drawn: ' + text);
    };
    await showsError(docOf(false, true), 'Undefined color alertred');
    await showsError(docOf(true, false), 'Undefined command \\code');
    await s.page.click('#mode-code-btn');
  }, 240000);

  test('a figure holding a code listing is drawn like the PDF (numbered title, red escapes); a click opens its LaTeX; a missing color shows a short error', async () => {
    await openInTree(s.page, 'main.tex');
    const fig = String.raw`\begin{figure}[t]
\refstepcounter{lstlisting}\label{lst:sums}%
\centering{\footnotesize Listing~\thelstlisting.~~Two small functions on a list of numbers.}\par
\vspace{3pt}
\begin{lstlisting}[aboveskip=2pt]
// (a) the sum of a list
int total(List<int> xs) {
  return xs.fold(0, (a, b) => a + b);
} // (*\color{alertred}\texttt{returns 0 for an empty list}*)

// (b) the average, built on the sum
double mean(List<int> xs) {
  final n = xs.length; // read once
  return total(xs) / n; } // (*\color{alertred}\texttt{fails for an empty list}*)
\end{lstlisting}
\end{figure}`;
    const docOf = (color: boolean) => [
      '\\documentclass{article}', '\\usepackage{xcolor}', '\\usepackage{listings}',
      color ? '\\definecolor{alertred}{RGB}{190,40,40}' : '',
      '\\lstset{basicstyle=\\ttfamily\\footnotesize, columns=fullflexible, keepspaces=true, escapeinside={(*}{*)}}',
      '\\begin{document}', '\\section{Sums}',
      // one numbered listing before the figure: the figure's own is Listing 2
      '\\begin{lstlisting}[caption={Setup}]', 'void main() {}', '\\end{lstlisting}',
      '% \\refstepcounter{lstlisting} in a comment does not count', '',
      'Listing~\\ref{lst:sums} shows the functions.', '', fig, '\\end{document}', '',
    ].join('\n');
    const src = docOf(true);
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, src);
    await s.page.click('#mode-visual-btn');
    const card = s.page.locator('#visual-editor .ve-type-figure').first();
    await card.waitFor({ state: 'visible', timeout: 15000 });
    expect(await card.locator('.ve-raw-ta').count()).toBe(0);   // not the raw code any more
    expect(await card.locator('.ve-card-kind').innerText()).toContain('Code');
    const img = card.locator('img.ve-fig-drawn');
    await img.waitFor({ state: 'visible', timeout: 150000 });
    const size = await img.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }));
    expect(size.w).toBeGreaterThan(300);
    expect(size.h).toBeGreaterThan(100);
    // the counter starts after the listing above, so \thelstlisting is 2 as in the PDF
    expect(await card.locator('.ve-fig-preview').getAttribute('data-listings-before')).toBe('1');
    // red escapes: the drawing has red pixels (alertred), not only black and grey
    const red = await img.evaluate((el: HTMLImageElement) => {
      const c = document.createElement('canvas'); c.width = el.naturalWidth; c.height = el.naturalHeight;
      const x = c.getContext('2d')!; x.drawImage(el, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] < 90 && d[i + 2] < 90) n++;
      return n;
    });
    expect(red).toBeGreaterThan(200);
    expect(await card.locator('.ve-label-pill').innerText()).toBe('#lst:sums');
    expect(await editorValue(s.page)).toBe(src);

    // a click on the drawing opens its LaTeX, and "Visual" goes back to the drawing
    await img.click();
    const ta = s.page.locator('#visual-editor .ve-type-figure .ve-raw-ta').first();
    await ta.waitFor({ state: 'visible', timeout: 5000 });
    expect(await ta.inputValue()).toContain('\\begin{lstlisting}[aboveskip=2pt]');
    await s.page.locator('#visual-editor .ve-type-figure .ve-card-btn', { hasText: 'Visual' }).first().click();
    await s.page.locator('#visual-editor .ve-type-figure img.ve-fig-drawn').waitFor({ state: 'visible', timeout: 30000 });
    expect(await editorValue(s.page)).toBe(src);

    // without the color in the preamble: a short error, not a blank card
    await s.page.click('#mode-code-btn');
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, docOf(false));
    await s.page.click('#mode-visual-btn');
    const err = s.page.locator('#visual-editor .ve-type-figure .ve-fig-error', { hasText: 'alertred' });
    await err.waitFor({ state: 'visible', timeout: 120000 });
    expect(await err.innerText()).toBe('The figure could not be drawn: Undefined color alertred');
    await s.page.click('#mode-code-btn');
  }, 240000);

  test('the references show every .bib entry (uncited ones marked); a click opens the entry, and saving writes the .bib', async () => {
    const bib = [
      '@article{lima2021,', '  author = {Lima, Carla and Souza, Ana},', '  title = {Forecasting solar power},', '  journal = {Energy Reports},', '  year = {2021}', '}', '',
      '% a comment between entries stays', '@inproceedings{costa2019,', '  author = {Costa, Diego},', '  title = {Testing {Android} apps},', '  booktitle = {Proceedings of MSR},', '  year = {2019}', '}', '',
      '@book{knuth1984,', '  author = {Knuth, Donald E.},', '  title = {The {\\TeX}book},', '  publisher = {Addison-Wesley},', '  year = {1984}', '}', '',
    ].join('\n');
    await s.page.evaluate(async b => {
      const w = window as any;
      await w.BrowserGit.writeFile('refs.bib', b);
      await w.FT.refresh();
    }, bib);
    await openInTree(s.page, 'main.tex');
    const src = [
      '\\documentclass{article}', '\\begin{document}', '\\section{Introduction}',
      'Solar forecasting \\citep{lima2021} and app testing \\cite[p.~2]{costa2019}.', '% \\cite{knuth1984} in a comment does not count', '',
      '\\bibliographystyle{plain}', '\\bibliography{refs}', '\\end{document}', '',
    ].join('\n');
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, src);
    await s.page.click('#mode-visual-btn');

    const card = s.page.locator('#visual-editor .ve-refs');
    await card.waitFor({ state: 'visible', timeout: 15000 });
    const items = card.locator('.ve-ref-item');
    await poll(() => items.count(), n => n === 3, 10000);
    // every entry, sorted by first author as plain prints them, the uncited one marked
    expect(await items.evaluateAll(els => els.map(e => e.getAttribute('data-key')))).toEqual(['costa2019', 'knuth1984', 'lima2021']);
    expect(await card.locator('.ve-ref-count').innerText()).toBe('3 entries, 2 cited');
    expect(await card.locator('.ve-ref-uncited').getAttribute('data-key')).toBe('knuth1984');
    expect(await items.nth(0).locator('.ve-ref-text').innerText()).toBe('Diego Costa. Testing Android apps. Proceedings of MSR, 2019.');
    expect(await items.nth(1).innerText()).toContain('The TeXbook.');
    expect(await editorValue(s.page)).toBe(src);

    // a click opens the entry's BibTeX; Escape closes it; a broken entry is refused
    await items.nth(0).click();
    const ta = card.locator('.ve-ref-ta');
    await ta.waitFor({ state: 'visible', timeout: 5000 });
    expect(await ta.inputValue()).toBe(bib.slice(bib.indexOf('@inproceedings'), bib.indexOf('}\n\n@book') + 1));
    await ta.press('Escape');
    await poll(() => ta.count(), n => n === 0, 5000);
    await items.nth(0).click();
    await ta.waitFor({ state: 'visible', timeout: 5000 });
    await ta.fill('@inproceedings{costa2019,\n  title = {Unclosed');
    await card.locator('.ve-ref-save').click();
    await card.locator('.ve-ref-error', { hasText: 'This is not a BibTeX entry.' }).waitFor({ state: 'visible', timeout: 5000 });

    // saving replaces only that entry in the .bib and comes back to the article in Visual
    const edited = '@inproceedings{costa2019,\n  author = {Costa, Diego},\n  title = {Smells in mobile apps},\n  booktitle = {Proceedings of MSR},\n  year = {2020}\n}';
    await ta.fill(edited);
    await card.locator('.ve-ref-save').click();
    const saved = await poll(() => s.page.evaluate(async () => {
      const t = await (window as any).BrowserGit.readFile('refs.bib');
      return typeof t === 'string' ? t : new TextDecoder().decode(t);
    }), t => t.includes('Smells in mobile apps'), 20000);
    expect(saved).toBe(bib.slice(0, bib.indexOf('@inproceedings')) + edited + bib.slice(bib.indexOf('}\n\n@book') + 1));
    await s.page.waitForFunction(() => (globalThis as any).eval('currentFileId') === 'main.tex', null, { timeout: 20000 });
    await poll(() => card.locator('.ve-ref-item[data-key="costa2019"] .ve-ref-text').innerText().catch(() => ''), t => t.includes('Smells in mobile apps. Proceedings of MSR, 2020.'), 15000);
    expect(await card.locator('.ve-ref-ta').count()).toBe(0);
    expect(await editorValue(s.page)).toBe(src);

    // the block's own LaTeX is one click away, and "Visual" goes back
    await card.locator('.ve-card-btn', { hasText: 'LaTeX' }).click();
    const raw = s.page.locator('#visual-editor .ve-type-raw .ve-raw-ta', { hasText: '' }).last();
    await poll(() => raw.inputValue().catch(() => ''), v => v === '\\bibliography{refs}', 5000);
    await s.page.locator('#visual-editor .ve-type-raw .ve-card-btn', { hasText: 'Visual' }).click();
    await card.waitFor({ state: 'visible', timeout: 5000 });

    // a thebibliography lists its \bibitem entries; a click opens its LaTeX
    await s.page.click('#mode-code-btn');
    const manual = [
      '\\documentclass{article}', '\\begin{document}', 'See \\cite{a1}.', '',
      '\\begin{thebibliography}{9}', '\\bibitem{a1} A.~Author. \\emph{A first book}. Press, 2001.', '\\bibitem[B02]{b2} B. Writer. Second paper. 2002.', '\\end{thebibliography}',
      '\\end{document}', '',
    ].join('\n');
    await s.page.evaluate(t => { (globalThis as any).eval('editor').setValue(t); }, manual);
    await s.page.click('#mode-visual-btn');
    await poll(() => card.locator('.ve-ref-item').count(), n => n === 2, 10000);
    expect(await card.locator('.ve-ref-item').first().locator('.ve-ref-text').innerText()).toBe('A. Author. A first book. Press, 2001.');
    expect(await card.locator('.ve-ref-uncited').getAttribute('data-key')).toBe('b2');
    await card.locator('.ve-ref-item').first().click();
    await poll(() => s.page.locator('#visual-editor .ve-type-raw .ve-raw-ta').last().inputValue().catch(() => ''), v => v.startsWith('\\begin{thebibliography}{9}'), 5000);
    expect(await editorValue(s.page)).toBe(manual);
    await s.page.click('#mode-code-btn');
  }, 120000);

  test('no unhandled errors in the console', () => {
    expect(s.errors).toEqual([]);
  });
});
