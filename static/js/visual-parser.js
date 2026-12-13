// Pure LaTeX <-> Visual block AST parser and serializer for the Visual Editor.
// Classic script: exposes window.VisualParser (used by visual-editor.js and tests).
(function () {
  'use strict';

  const MATH_ENVS = new Set([
    'equation', 'equation*', 'align', 'align*', 'alignat', 'alignat*',
    'flalign', 'flalign*', 'gather', 'gather*', 'multline', 'multline*',
    'eqnarray', 'eqnarray*', 'displaymath'
  ]);
  const TABLE_ENVS = new Set(['table', 'table*', 'tabular', 'tabular*', 'tabularx', 'longtable']);
  const FIGURE_ENVS = new Set(['figure', 'figure*']);
  const LIST_ENVS = new Set(['itemize', 'enumerate']);
  const ABSTRACT_ENVS = new Set(['abstract', 'resumo', 'resumen']);
  const HEADING_LEVELS = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5 };
  const STANDALONE_CMDS = new Set([
    'maketitle', 'tableofcontents', 'listoffigures', 'listoftables',
    'newpage', 'clearpage', 'cleardoublepage', 'pagebreak', 'appendix',
    'bibliographystyle', 'bibliography', 'addbibresource', 'printbibliography',
    'input', 'include', 'subfile', 'vspace', 'hspace', 'bigskip', 'medskip', 'smallskip'
  ]);
  const CITE_CMDS = new Set([
    'cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'nocite',
    'parencite', 'textcite', 'autocite', 'footcite'
  ]);
  const REF_CMDS = new Set(['ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'nameref', 'vref']);
  // Commands that only change the font of their text: Visual shows the words, styled, instead of a chip.
  const STYLE_WRAP_CMDS = new Set(['textsf', 'textrm', 'textsl', 'textup', 'textmd', 'textnormal', 'textsuperscript', 'textsubscript', 'mbox', 'hbox']);

  // ------------------------------------------------------------------ offset & line helpers

  function lineStarts(src) {
    const starts = [0];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '\n') starts.push(i + 1);
    }
    return starts;
  }

  function lineOf(starts, offset) {
    let lo = 0, hi = starts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  }

  function isEscaped(src, idx) {
    let k = 0;
    while (idx - 1 - k >= 0 && src[idx - 1 - k] === '\\') k++;
    return k % 2 === 1;
  }

  function skipWs(src, i, limit) {
    const end = limit !== undefined ? limit : src.length;
    while (i < end && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) i++;
    return i;
  }

  function skipLineComment(src, i) {
    const nl = src.indexOf('\n', i);
    return nl < 0 ? src.length : nl + 1;
  }

  /** Reads a balanced `{...}` or `[...]` group starting at or after `i`. */
  function readBalanced(src, i, open, close, skipWhitespace) {
    const op = open || '{';
    const cl = close || '}';
    let pos = skipWhitespace === false ? i : skipWs(src, i);
    if (src[pos] !== op) return null;
    let depth = 0;
    for (let j = pos; j < src.length; j++) {
      const c = src[j];
      if (c === '\\') { j++; continue; }
      if (c === '%' && op === '{') {
        const nl = src.indexOf('\n', j);
        j = nl < 0 ? src.length : nl;
        continue;
      }
      if (c === op) depth++;
      else if (c === cl) {
        depth--;
        if (depth === 0) {
          return { start: pos, end: j + 1, innerStart: pos + 1, innerEnd: j, inner: src.slice(pos + 1, j) };
        }
      }
    }
    return null;
  }

  /** Finds the matching `\end{envName}` starting after `\begin{envName}`. */
  function findEnvEnd(src, from, envName, limit) {
    const max = limit !== undefined ? limit : src.length;
    let depth = 1;
    let i = from;
    while (i < max) {
      const c = src[i];
      if (c === '%' && !isEscaped(src, i)) {
        i = skipLineComment(src, i);
        continue;
      }
      if (c === '\\' && !isEscaped(src, i)) {
        if (src.startsWith('\\begin', i)) {
          const rest = src.slice(i + 6);
          const m = /^\s*\{([^{}]+)\}/.exec(rest);
          if (m && m[1].trim() === envName) {
            depth++;
            i += 6 + m[0].length;
            continue;
          }
        } else if (src.startsWith('\\end', i)) {
          const rest = src.slice(i + 4);
          const m = /^\s*\{([^{}]+)\}/.exec(rest);
          if (m && m[1].trim() === envName) {
            depth--;
            if (depth === 0) {
              return { contentEnd: i, end: i + 4 + m[0].length };
            }
            i += 4 + m[0].length;
            continue;
          }
        }
        i += 2;
        continue;
      }
      i++;
    }
    return null;
  }

  function findUncommentedToken(src, token, from, limit) {
    const max = limit !== undefined ? limit : src.length;
    let i = from || 0;
    while (i < max) {
      if (src[i] === '%' && !isEscaped(src, i)) {
        i = skipLineComment(src, i);
        continue;
      }
      if (src.startsWith(token, i) && !isEscaped(src, i)) return i;
      i++;
    }
    return -1;
  }

  /** Finds a command like `\title[opt]{val}` inside a slice `[from, to)`. */
  function findCommandArg(src, cmd, from, to) {
    let i = from;
    const pat = '\\' + cmd;
    while (i < to) {
      if (src[i] === '%' && !isEscaped(src, i)) {
        i = skipLineComment(src, i);
        continue;
      }
      if (src.startsWith(pat, i) && !isEscaped(src, i)) {
        const next = src[i + pat.length] || '';
        if (!/[A-Za-z*]/.test(next)) {
          let p = i + pat.length;
          if (src[p] === '*') p++;
          const opt = readBalanced(src, p, '[', ']', true);
          if (opt) p = opt.end;
          const arg = readBalanced(src, p, '{', '}', true);
          if (arg && arg.end <= to) {
            return {
              cmd,
              start: i,
              end: arg.end,
              innerStart: arg.innerStart,
              innerEnd: arg.innerEnd,
              value: arg.inner,
              opt: opt ? opt.inner : null
            };
          }
        }
      }
      i++;
    }
    return null;
  }

  // ------------------------------------------------------------------ specialized block parsers

  function splitByTopLevel(str, sep) {
    const parts = [];
    let brace = 0;
    let math = false;
    let last = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (c === '%' && !isEscaped(str, i)) {
        i = skipLineComment(str, i) - 1;
        continue;
      }
      if (c === '\\') {
        if (sep === '\\\\' && brace === 0 && !math && str[i + 1] === '\\') {
          parts.push(str.slice(last, i));
          i++;
          // skip optional [length] after \\
          const opt = readBalanced(str, i + 1, '[', ']', true);
          if (opt) i = opt.end - 1;
          last = i + 1;
          continue;
        }
        i++;
        continue;
      }
      if (c === '{') brace++;
      else if (c === '}' && brace > 0) brace--;
      else if (c === '$' && brace === 0) math = !math;
      else if (sep === '&' && c === '&' && brace === 0 && !math) {
        parts.push(str.slice(last, i));
        last = i + 1;
      }
    }
    parts.push(str.slice(last));
    return parts;
  }

  function stripCommentLines(str) {
    return str.split('\n').filter(l => !/^\s*%/.test(l)).join('\n');
  }

  function parseTable(raw, outerOrTabular) {
    const isOuter = outerOrTabular === 'table' || outerOrTabular === 'table*';
    let placement = 'htbp';
    let centered = true;
    let caption = '';
    let label = '';
    let captionBefore = true;
    let tabularBody = '';
    let tabularEnv = 'tabular';
    let tabularExtra = '';
    let colSpec = '';
    let complex = false;

    if (isOuter) {
      const mOpen = new RegExp('^\\\\begin\\{' + outerOrTabular.replace('*', '\\*') + '\\}\\s*(?:\\[([^\\]]*)\\])?').exec(raw);
      if (mOpen && mOpen[1] !== undefined) placement = mOpen[1];
      centered = /\\centering\b|\\begin\{center\}/.test(raw);
      const cap = findCommandArg(raw, 'caption', 0, raw.length);
      if (cap) caption = cap.value.trim();
      const lbl = findCommandArg(raw, 'label', 0, raw.length);
      if (lbl) label = lbl.value.trim();
      const tabMatch = /\\begin\{(tabular\*?|tabularx|longtable)\}/.exec(raw);
      if (!tabMatch) {
        return { outerEnv: outerOrTabular, placement, centered, caption, label, complex: true, raw };
      }
      tabularEnv = tabMatch[1];
      const tabIdx = tabMatch.index;
      if (cap && cap.start > tabIdx) captionBefore = false;
      const afterTab = tabIdx + tabMatch[0].length;
      let p = afterTab;
      if (tabularEnv === 'tabular*' || tabularEnv === 'tabularx') {
        const w = readBalanced(raw, p, '{', '}', true);
        if (w) { tabularExtra = w.inner; p = w.end; }
      }
      const spec = readBalanced(raw, p, '{', '}', true);
      if (!spec) return { outerEnv: outerOrTabular, placement, centered, caption, label, complex: true, raw };
      colSpec = spec.inner;
      const endHit = findEnvEnd(raw, spec.end, tabularEnv);
      if (!endHit) return { outerEnv: outerOrTabular, placement, centered, caption, label, complex: true, raw };
      tabularBody = raw.slice(spec.end, endHit.contentEnd);
    } else {
      tabularEnv = outerOrTabular;
      const mOpen = new RegExp('^\\\\begin\\{' + tabularEnv.replace('*', '\\*') + '\\}').exec(raw);
      let p = mOpen ? mOpen[0].length : 0;
      if (tabularEnv === 'tabular*' || tabularEnv === 'tabularx') {
        const w = readBalanced(raw, p, '{', '}', true);
        if (w) { tabularExtra = w.inner; p = w.end; }
      }
      const spec = readBalanced(raw, p, '{', '}', true);
      if (!spec) return { outerEnv: null, placement, centered: false, caption: '', label: '', complex: true, raw };
      colSpec = spec.inner;
      const endHit = findEnvEnd(raw, spec.end, tabularEnv);
      if (!endHit) return { outerEnv: null, placement, centered: false, caption: '', label: '', complex: true, raw };
      tabularBody = raw.slice(spec.end, endHit.contentEnd);
    }

    if (/\\(multicolumn|multirow|cline|cmidrule|begin\{tabular)/.test(tabularBody)) {
      complex = true;
    }

    let ruleStyle = 'none';
    if (/\\(?:toprule|midrule|bottomrule)\b/.test(tabularBody)) ruleStyle = 'booktabs';
    else if (/\\hline\b/.test(tabularBody)) ruleStyle = 'hline';

    // Strip rule commands and parse rows
    const cleanBody = stripCommentLines(tabularBody);
    const rawRows = splitByTopLevel(cleanBody, '\\\\');
    const rows = [];
    let hasHeaderRule = false;

    for (let idx = 0; idx < rawRows.length; idx++) {
      let r = rawRows[idx].trim();
      if (!r) continue;
      const hadMid = /\\(?:midrule|hline)\b/.test(r);
      r = r.replace(/\\(?:toprule|midrule|bottomrule|hline)\b\s*/g, '').trim();
      if (!r) continue;
      if (hadMid && rows.length === 1) hasHeaderRule = true;
      const cells = splitByTopLevel(r, '&').map(c => c.trim());
      rows.push(cells);
    }

    // Check if trailing chunk after last \\ had midrule/hline separating header
    const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    if (rows.length === 0 || maxCols === 0) complex = true;
    const normalized = rows.map(r => {
      const copy = r.slice();
      while (copy.length < maxCols) copy.push('');
      return copy;
    });

    return {
      outerEnv: isOuter ? outerOrTabular : null,
      placement,
      centered,
      caption,
      captionBefore,
      label,
      tabularEnv,
      tabularExtra,
      colSpec,
      ruleStyle,
      hasHeaderRule: hasHeaderRule || (ruleStyle === 'booktabs' && normalized.length > 1),
      rows: normalized,
      complex
    };
  }

  function serializeTable(tbl) {
    if (tbl.complex && tbl.raw) return tbl.raw;
    const cols = tbl.rows[0] ? tbl.rows[0].length : 1;
    let spec = (tbl.colSpec || '').trim();
    if (!spec) spec = 'l' + 'c'.repeat(Math.max(0, cols - 1));
    const lines = [];
    const indent = tbl.outerEnv ? '\t' : '';
    const tIndent = indent + '\t';

    if (tbl.outerEnv) {
      lines.push(`\\begin{${tbl.outerEnv}}[${tbl.placement || 'htbp'}]`);
      if (tbl.centered !== false) lines.push(`${indent}\\centering`);
      if (tbl.captionBefore !== false && (tbl.caption || tbl.label)) {
        if (tbl.caption) lines.push(`${indent}\\caption{${tbl.caption}}`);
        if (tbl.label) lines.push(`${indent}\\label{${tbl.label}}`);
      }
    }

    const extra = tbl.tabularExtra ? `{${tbl.tabularExtra}}` : '';
    lines.push(`${indent}\\begin{${tbl.tabularEnv || 'tabular'}}${extra}{${spec}}`);
    if (tbl.ruleStyle === 'booktabs') lines.push(`${tIndent}\\toprule`);
    else if (tbl.ruleStyle === 'hline') lines.push(`${tIndent}\\hline`);

    tbl.rows.forEach((row, idx) => {
      lines.push(`${tIndent}${row.join(' & ')} \\\\`);
      if (idx === 0 && tbl.hasHeaderRule && tbl.rows.length > 1) {
        if (tbl.ruleStyle === 'booktabs') lines.push(`${tIndent}\\midrule`);
        else if (tbl.ruleStyle === 'hline') lines.push(`${tIndent}\\hline`);
      }
    });

    if (tbl.ruleStyle === 'booktabs') lines.push(`${tIndent}\\bottomrule`);
    else if (tbl.ruleStyle === 'hline') lines.push(`${tIndent}\\hline`);
    lines.push(`${indent}\\end{${tbl.tabularEnv || 'tabular'}}`);

    if (tbl.outerEnv) {
      if (tbl.captionBefore === false && (tbl.caption || tbl.label)) {
        if (tbl.caption) lines.push(`${indent}\\caption{${tbl.caption}}`);
        if (tbl.label) lines.push(`${indent}\\label{${tbl.label}}`);
      }
      lines.push(`\\end{${tbl.outerEnv}}`);
    }
    return lines.join('\n');
  }

  function parseFigure(raw, outerEnv) {
    const isOuter = outerEnv === 'figure' || outerEnv === 'figure*';
    let placement = 'htbp';
    let centered = true;
    let caption = '';
    let label = '';
    let opts = 'width=0.8\\linewidth';
    let path = '';
    let complex = false;

    if (isOuter) {
      const mOpen = new RegExp('^\\\\begin\\{' + outerEnv.replace('*', '\\*') + '\\}\\s*(?:\\[([^\\]]*)\\])?').exec(raw);
      if (mOpen && mOpen[1] !== undefined) placement = mOpen[1];
      centered = /\\centering\b|\\begin\{center\}/.test(raw);
      const cap = findCommandArg(raw, 'caption', 0, raw.length);
      if (cap) caption = cap.value.trim();
      const lbl = findCommandArg(raw, 'label', 0, raw.length);
      if (lbl) label = lbl.value.trim();
    }

    const imgs = [...raw.matchAll(/\\includegraphics\b/g)];
    if (imgs.length !== 1 || /\\begin\{(subfigure|minipage|wrapfigure|tikz)/.test(raw)) {
      complex = true;
    }
    const imgHit = findCommandArg(raw, 'includegraphics', 0, raw.length);
    if (imgHit) {
      path = imgHit.value.trim();
      opts = imgHit.opt !== null ? imgHit.opt.trim() : '';
    } else {
      complex = true;
    }

    return {
      outerEnv: isOuter ? outerEnv : null,
      placement,
      centered,
      opts,
      path,
      caption,
      label,
      complex
    };
  }

  function serializeFigure(fig) {
    if (fig.complex && fig.raw) return fig.raw;
    const optStr = fig.opts ? `[${fig.opts}]` : '';
    const inc = `\\includegraphics${optStr}{${fig.path}}`;
    if (!fig.outerEnv) return inc;
    const lines = [`\\begin{${fig.outerEnv}}[${fig.placement || 'htbp'}]`];
    if (fig.centered !== false) lines.push('\t\\centering');
    lines.push('\t' + inc);
    if (fig.caption) lines.push(`\t\\caption{${fig.caption}}`);
    if (fig.label) lines.push(`\t\\label{${fig.label}}`);
    lines.push(`\\end{${fig.outerEnv}}`);
    return lines.join('\n');
  }

  function parseList(raw, envName) {
    const mOpen = new RegExp('^\\\\begin\\{' + envName + '\\}\\s*(?:\\[([^\\]]*)\\])?').exec(raw);
    const opt = mOpen && mOpen[1] !== undefined ? mOpen[1] : null;
    const start = mOpen ? mOpen[0].length : 0;
    const endHit = findEnvEnd(raw, start, envName);
    const body = endHit ? raw.slice(start, endHit.contentEnd) : '';

    if (new RegExp('\\\\begin\\{(itemize|enumerate|description)\\}').test(body)) {
      return { env: envName, opt, items: [], complex: true, raw };
    }

    const items = [];
    let brace = 0;
    let curStart = -1;
    let curOpt = null;
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c === '%' && !isEscaped(body, i)) { i = skipLineComment(body, i) - 1; continue; }
      if (c === '{') { brace++; continue; }
      if (c === '}' && brace > 0) { brace--; continue; }
      if (c === '\\' && brace === 0 && body.startsWith('\\item', i) && !/[A-Za-z]/.test(body[i + 5] || '')) {
        if (curStart >= 0) {
          items.push({ opt: curOpt, text: body.slice(curStart, i).trim() });
        }
        let p = i + 5;
        const o = readBalanced(body, p, '[', ']', true);
        curOpt = o ? o.inner : null;
        p = o ? o.end : p;
        curStart = p;
        i = p - 1;
        continue;
      }
      if (c === '\\') i++;
    }
    if (curStart >= 0) {
      items.push({ opt: curOpt, text: body.slice(curStart).trim() });
    }
    return { env: envName, opt, items, complex: items.length === 0 };
  }

  function serializeList(list) {
    if (list.complex && list.raw) return list.raw;
    const opt = list.opt !== null && list.opt !== undefined ? `[${list.opt}]` : '';
    const lines = [`\\begin{${list.env}}${opt}`];
    for (const it of list.items) {
      const iOpt = it.opt !== null && it.opt !== undefined ? `[${it.opt}]` : '';
      lines.push(`\t\\item${iOpt} ${it.text}`);
    }
    lines.push(`\\end{${list.env}}`);
    return lines.join('\n');
  }

  // ------------------------------------------------------------------ top-level document parser

  function isLineBlockBoundary(src, lineStart, bodyEnd) {
    const nl = src.indexOf('\n', lineStart);
    const lineEnd = nl >= 0 && nl < bodyEnd ? nl : bodyEnd;
    const line = src.slice(lineStart, lineEnd);
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (trimmed.startsWith('%')) return true;
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) return true;
    if (/^\\begin\s*\{/.test(trimmed)) return true;
    if (/^\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(\[|\{)/.test(trimmed)) return true;
    if (/^\\keywords\s*\{/.test(trimmed)) return true;
    const cmdM = /^\\([A-Za-z]+)\b/.exec(trimmed);
    if (cmdM && STANDALONE_CMDS.has(cmdM[1])) return true;
    return false;
  }

  function parseBlocks(src, bodyStart, bodyEnd, starts) {
    const blocks = [];
    let i = bodyStart;
    let seq = 0;

    const push = (b) => {
      b.id = 'vb-' + (++seq);
      b.startLine = lineOf(starts, b.startOffset);
      b.endLine = lineOf(starts, Math.max(b.startOffset, b.endOffset - 1));
      b.raw = src.slice(b.startOffset, b.endOffset);
      blocks.push(b);
    };

    while (i < bodyEnd) {
      i = skipWs(src, i, bodyEnd);
      if (i >= bodyEnd) break;

      // 1. Contiguous comment lines
      if (src[i] === '%' && !isEscaped(src, i)) {
        const start = i;
        while (i < bodyEnd) {
          const lineStart = i;
          i = skipLineComment(src, i);
          let next = i;
          while (next < bodyEnd && (src[next] === ' ' || src[next] === '\t')) next++;
          if (next >= bodyEnd || src[next] !== '%') break;
          i = next;
        }
        const end = Math.min(bodyEnd, i > start && src[i - 1] === '\n' ? i - 1 : i);
        push({ type: 'raw', subtype: 'comment', startOffset: start, endOffset: end });
        continue;
      }

      // 2. Display math \[...\] or $$...$$
      if (src.startsWith('\\[', i) && !isEscaped(src, i)) {
        const close = findUncommentedToken(src, '\\]', i + 2, bodyEnd);
        if (close >= 0) {
          push({ type: 'math', env: '\\[', latex: src.slice(i + 2, close).trim(), startOffset: i, endOffset: close + 2 });
          i = close + 2;
          continue;
        }
      }
      if (src.startsWith('$$', i) && !isEscaped(src, i)) {
        const close = findUncommentedToken(src, '$$', i + 2, bodyEnd);
        if (close >= 0) {
          push({ type: 'math', env: '$$', latex: src.slice(i + 2, close).trim(), startOffset: i, endOffset: close + 2 });
          i = close + 2;
          continue;
        }
      }

      // 3. Environments \begin{...}
      if (src.startsWith('\\begin', i) && !isEscaped(src, i)) {
        const m = /^\\begin\s*\{([^{}]+)\}/.exec(src.slice(i, Math.min(bodyEnd, i + 80)));
        if (m) {
          const envName = m[1].trim();
          const afterOpen = i + m[0].length;
          const endHit = findEnvEnd(src, afterOpen, envName, bodyEnd);
          if (endHit) {
            const raw = src.slice(i, endHit.end);
            const inner = src.slice(afterOpen, endHit.contentEnd);
            if (MATH_ENVS.has(envName)) {
              push({ type: 'math', env: envName, latex: inner.trim(), startOffset: i, endOffset: endHit.end });
            } else if (ABSTRACT_ENVS.has(envName)) {
              // abntex2 takes the heading as an optional argument: \begin{resumo}[Abstract]
              const opt = /^\s*\[/.test(inner) ? readBalanced(inner, inner.indexOf('['), '[', ']', false) : null;
              const body = opt ? inner.slice(opt.end) : inner;
              push({ type: 'abstract', env: envName, opt: opt ? opt.inner : null, content: body.trim(), startOffset: i, endOffset: endHit.end });
            } else if (envName === 'keywords' || envName === 'IEEEkeywords') {
              push({ type: 'keywords', env: envName, content: inner.trim(), startOffset: i, endOffset: endHit.end });
            } else if (TABLE_ENVS.has(envName)) {
              const tbl = parseTable(raw, envName);
              tbl.raw = raw;
              push({ type: 'table', table: tbl, startOffset: i, endOffset: endHit.end });
            } else if (FIGURE_ENVS.has(envName)) {
              const fig = parseFigure(raw, envName);
              fig.raw = raw;
              push({ type: 'figure', figure: fig, startOffset: i, endOffset: endHit.end });
            } else if (LIST_ENVS.has(envName)) {
              const lst = parseList(raw, envName);
              lst.raw = raw;
              push({ type: 'list', list: lst, startOffset: i, endOffset: endHit.end });
            } else {
              push({ type: 'raw', subtype: 'env', env: envName, startOffset: i, endOffset: endHit.end });
            }
            i = endHit.end;
            continue;
          }
        }
      }

      // 4. Headings: \section{...}\label{...}
      if (src[i] === '\\' && !isEscaped(src, i)) {
        const hm = /^\\(part|chapter|section|subsection|subsubsection|paragraph)(\*)?(?![A-Za-z])/.exec(src.slice(i, Math.min(bodyEnd, i + 40)));
        if (hm) {
          const cmd = hm[1];
          const starred = !!hm[2];
          let p = i + hm[0].length;
          const opt = readBalanced(src, p, '[', ']', true);
          if (opt) p = opt.end;
          const titleArg = readBalanced(src, p, '{', '}', true);
          if (titleArg && titleArg.end <= bodyEnd) {
            p = titleArg.end;
            let label = null;
            // capture immediately following \label{...} on same or next line (no blank line)
            const gapEnd = skipWs(src, p, bodyEnd);
            if (gapEnd < bodyEnd && !/\n[ \t]*\n/.test(src.slice(p, gapEnd))) {
              if (src.startsWith('\\label', gapEnd)) {
                const lblArg = readBalanced(src, gapEnd + 6, '{', '}', true);
                if (lblArg && lblArg.end <= bodyEnd) {
                  label = lblArg.inner.trim();
                  p = lblArg.end;
                }
              }
            }
            push({
              type: 'heading',
              cmd,
              starred,
              short: opt ? opt.inner : null,
              level: HEADING_LEVELS[cmd],
              title: titleArg.inner.trim(),
              label,
              startOffset: i,
              endOffset: p
            });
            i = p;
            continue;
          }
        }

        // \keywords{...}
        if (src.startsWith('\\keywords', i) && !/[A-Za-z]/.test(src[i + 9] || '')) {
          const kwArg = readBalanced(src, i + 9, '{', '}', true);
          if (kwArg && kwArg.end <= bodyEnd) {
            push({ type: 'keywords', env: null, content: kwArg.inner.trim(), startOffset: i, endOffset: kwArg.end });
            i = kwArg.end;
            continue;
          }
        }

        // Standalone \includegraphics[...]{...}
        if (src.startsWith('\\includegraphics', i) && !/[A-Za-z]/.test(src[i + 16] || '')) {
          let p = i + 16;
          const opt = readBalanced(src, p, '[', ']', true);
          if (opt) p = opt.end;
          const pathArg = readBalanced(src, p, '{', '}', true);
          if (pathArg && pathArg.end <= bodyEnd) {
            const raw = src.slice(i, pathArg.end);
            const fig = parseFigure(raw, null);
            fig.raw = raw;
            push({ type: 'figure', figure: fig, startOffset: i, endOffset: pathArg.end });
            i = pathArg.end;
            continue;
          }
        }

        // Standalone single-line commands (\maketitle, \bibliography{...}, \input{...}, \newpage...)
        const cm = /^\\([A-Za-z]+)(?![A-Za-z])/.exec(src.slice(i, Math.min(bodyEnd, i + 40)));
        if (cm && STANDALONE_CMDS.has(cm[1])) {
          let p = i + cm[0].length;
          if (src[p] === '*') p++;
          while (p < bodyEnd) {
            const next = skipWs(src, p, bodyEnd);
            if (/\n/.test(src.slice(p, next))) break;
            if (src[next] === '[') { const o = readBalanced(src, next, '[', ']', false); if (o) { p = o.end; continue; } }
            if (src[next] === '{') { const a = readBalanced(src, next, '{', '}', false); if (a) { p = a.end; continue; } }
            break;
          }
          // only treat as standalone block if rest of line is empty or comment
          const nl = src.indexOf('\n', p);
          const rest = src.slice(p, nl >= 0 && nl < bodyEnd ? nl : bodyEnd).trim();
          if (!rest || rest.startsWith('%')) {
            push({ type: 'raw', subtype: 'cmd', cmd: cm[1], startOffset: i, endOffset: p });
            i = p;
            continue;
          }
        }
      }

      // 5. Paragraph: accumulate prose lines until blank line or block boundary
      const pStart = i;
      let pEnd = i;
      while (i < bodyEnd) {
        const nl = src.indexOf('\n', i);
        const lineEnd = nl >= 0 && nl < bodyEnd ? nl : bodyEnd;
        pEnd = lineEnd;
        if (lineEnd >= bodyEnd) { i = bodyEnd; break; }
        const nextLine = lineEnd + 1;
        if (nextLine >= bodyEnd) { i = bodyEnd; break; }
        if (isLineBlockBoundary(src, nextLine, bodyEnd)) {
          i = nextLine;
          break;
        }
        i = nextLine;
      }
      // Trim trailing whitespace on paragraph
      while (pEnd > pStart && (src[pEnd - 1] === ' ' || src[pEnd - 1] === '\t' || src[pEnd - 1] === '\r')) pEnd--;
      if (pEnd > pStart) {
        push({ type: 'paragraph', text: src.slice(pStart, pEnd), startOffset: pStart, endOffset: pEnd });
      }
    }

    return blocks;
  }

  const META_FIELDS = [
    ['title', ['title', 'titulo']],
    ['author', ['author', 'autor']],
    ['address', ['address', 'institute', 'affiliation', 'affil', 'instituicao']],
    ['advisor', ['orientador']],
    ['coadvisor', ['coorientador']],
    ['place', ['local']],
    ['date', ['date', 'data']]
  ];
  const ABNT_META = new Set(['titulo', 'autor', 'instituicao', 'orientador', 'coorientador', 'local', 'data']);

  function parse(src) {
    const text = String(src || '');
    const starts = lineStarts(text);
    const beginIdx = findUncommentedToken(text, '\\begin{document}', 0, text.length);
    let hasDocument = false;
    let bodyStart = 0;
    let bodyEnd = text.length;
    let preambleEnd = 0;

    if (beginIdx >= 0) {
      hasDocument = true;
      preambleEnd = beginIdx + '\\begin{document}'.length;
      bodyStart = preambleEnd;
      const endIdx = findUncommentedToken(text, '\\end{document}', bodyStart, text.length);
      if (endIdx >= 0) bodyEnd = endIdx;
    }

    const meta = {};
    const searchLimit = hasDocument ? bodyEnd : Math.min(text.length, 4000);
    // Cover fields, in the order of the commands that set them (article classes first, then abntex2).
    for (const [field, cmds] of META_FIELDS) {
      for (const cmd of cmds) {
        // abntex2 names (\titulo, \local, \data...) count only in the preamble, where that class sets them
        const limit = hasDocument && ABNT_META.has(cmd) ? preambleEnd : searchLimit;
        const hit = findCommandArg(text, cmd, 0, limit);
        if (hit) { meta[field] = hit; break; }
      }
    }

    const blocks = parseBlocks(text, bodyStart, bodyEnd, starts);
    return {
      hasDocument,
      preambleEnd,
      bodyStart,
      bodyEnd,
      preamble: hasDocument ? text.slice(0, preambleEnd) : '',
      postamble: hasDocument && bodyEnd < text.length ? text.slice(bodyEnd) : '',
      meta,
      blocks,
      starts
    };
  }

  // ------------------------------------------------------------------ inline parser & serializer

  const INLINE_UNESCAPED = { '%': '%', '&': '&', '#': '#', '_': '_', '$': '$', '{': '{', '}': '}' };

  function parseInline(src) {
    const s = String(src || '');
    const nodes = [];
    let buf = '';
    const flush = () => { if (buf) { nodes.push({ type: 'text', text: buf }); buf = ''; } };

    let i = 0;
    while (i < s.length) {
      const c = s[i];
      // LaTeX comments inside paragraph
      if (c === '%') {
        const nl = s.indexOf('\n', i);
        const end = nl < 0 ? s.length : nl + 1;
        flush();
        nodes.push({ type: 'rawtex', tex: s.slice(i, end), label: '%...' });
        i = end;
        continue;
      }

      // Inline math $...$ (skip $$ which shouldn't be inline, or treat safely)
      if (c === '$') {
        if (s[i + 1] === '$') {
          const close = s.indexOf('$$', i + 2);
          if (close >= 0) {
            flush();
            nodes.push({ type: 'math', delim: '$$', tex: s.slice(i + 2, close) });
            i = close + 2;
            continue;
          }
        } else {
          let j = i + 1;
          let found = -1;
          while (j < s.length) {
            if (s[j] === '\\') { j += 2; continue; }
            if (s[j] === '$') { found = j; break; }
            j++;
          }
          if (found > i) {
            flush();
            nodes.push({ type: 'math', delim: '$', tex: s.slice(i + 1, found) });
            i = found + 1;
            continue;
          }
        }
        buf += '$';
        i++;
        continue;
      }

      if (c === '\\') {
        const nx = s[i + 1];
        if (!nx) { buf += '\\'; i++; continue; }

        // Escaped special chars
        if (INLINE_UNESCAPED[nx]) {
          buf += INLINE_UNESCAPED[nx];
          i += 2;
          continue;
        }

        // Inline math \( ... \)
        if (nx === '(') {
          const close = s.indexOf('\\)', i + 2);
          if (close >= 0) {
            flush();
            nodes.push({ type: 'math', delim: '\\(', tex: s.slice(i + 2, close) });
            i = close + 2;
            continue;
          }
        }

        // Line break \\
        if (nx === '\\') {
          flush();
          nodes.push({ type: 'rawtex', tex: '\\\\', label: '↵' });
          i += 2;
          continue;
        }

        // Command \cmd
        const cm = /^\\([A-Za-z@]+)(\*?)/.exec(s.slice(i));
        if (cm) {
          const cmd = cm[1];
          const starred = cm[2] || '';
          let p = i + cm[0].length;

          // Inline formatting commands
          if (cmd === 'textbf' || cmd === 'textit' || cmd === 'emph' || cmd === 'underline' || cmd === 'texttt' || cmd === 'textsc') {
            const arg = readBalanced(s, p, '{', '}', false);
            if (arg) {
              flush();
              const kind = cmd === 'textbf' ? 'bold' : (cmd === 'underline' ? 'underline' : (cmd === 'texttt' ? 'code' : (cmd === 'textsc' ? 'smallcaps' : 'italic')));
              nodes.push({ type: kind, cmd, children: parseInline(arg.inner) });
              i = arg.end;
              continue;
            }
          }

          // Font-style wrappers (\textsf{X}, \mbox{X}...): show their words, keep the command
          if (STYLE_WRAP_CMDS.has(cmd)) {
            const arg = readBalanced(s, p, '{', '}', false);
            if (arg) {
              flush();
              nodes.push({ type: 'styled', cmd, children: parseInline(arg.inner) });
              i = arg.end;
              continue;
            }
          }

          // Citations
          if (CITE_CMDS.has(cmd)) {
            const opts = [];
            let scan = p;
            while (scan < s.length && (s[scan] === ' ' || s[scan] === '\t')) scan++;
            while (s[scan] === '[') {
              const o = readBalanced(s, scan, '[', ']', false);
              if (!o) break;
              opts.push(o.inner);
              scan = o.end;
              while (scan < s.length && (s[scan] === ' ' || s[scan] === '\t')) scan++;
            }
            const arg = readBalanced(s, scan, '{', '}', false);
            if (arg) {
              flush();
              const keys = arg.inner.split(',').map(k => k.trim()).filter(Boolean);
              nodes.push({ type: 'cite', cmd: cmd + starred, opts, keys });
              i = arg.end;
              continue;
            }
          }

          // Cross-references
          if (REF_CMDS.has(cmd)) {
            const arg = readBalanced(s, p, '{', '}', true);
            if (arg) {
              flush();
              const keys = arg.inner.split(',').map(k => k.trim()).filter(Boolean);
              nodes.push({ type: 'ref', cmd: cmd + starred, keys });
              i = arg.end;
              continue;
            }
          }

          // Special text commands
          if (cmd === 'textbackslash') {
            const br = readBalanced(s, p, '{', '}', false);
            buf += '\\';
            i = br ? br.end : (s[p] === ' ' ? p + 1 : p);
            continue;
          }

          // Generic inline command with optional [...] and {...} args preserved as rawtex chip
          let endPos = p;
          while (endPos < s.length && s[endPos] === '[') {
            const o = readBalanced(s, endPos, '[', ']', false);
            if (!o) break;
            endPos = o.end;
          }
          while (endPos < s.length && s[endPos] === '{') {
            const a = readBalanced(s, endPos, '{', '}', false);
            if (!a) break;
            endPos = a.end;
          }
          flush();
          const full = s.slice(i, endPos);
          nodes.push({ type: 'rawtex', tex: full, label: '\\' + cmd });
          i = endPos;
          continue;
        }
      }

      // Collapsing newlines in source paragraph into spaces for natural reading
      if (c === '\n' || c === '\r') {
        if (c === '\r' && s[i + 1] === '\n') i++;
        if (buf && !/\s$/.test(buf)) buf += ' ';
        i++;
        continue;
      }

      if (c === '~') {
        flush();
        nodes.push({ type: 'rawtex', tex: '~', label: '␣', spaceLike: true });
        i++;
        continue;
      }

      buf += c;
      i++;
    }
    flush();
    return nodes;
  }

  function escapePlainText(text) {
    return String(text || '')
      .replace(/\u00A0/g, ' ')
      .replace(/\\/g, '\\textbackslash{}')
      .replace(/([%&#_${}])/g, '\\$1');
  }

  function serializeInline(nodes) {
    return (nodes || []).map(n => {
      if (n.type === 'text') return escapePlainText(n.text);
      if (n.type === 'bold') return `\\textbf{${serializeInline(n.children)}}`;
      if (n.type === 'italic') return `\\${n.cmd || 'textit'}{${serializeInline(n.children)}}`;
      if (n.type === 'underline') return `\\underline{${serializeInline(n.children)}}`;
      if (n.type === 'code') return `\\texttt{${serializeInline(n.children)}}`;
      if (n.type === 'smallcaps') return `\\textsc{${serializeInline(n.children)}}`;
      if (n.type === 'styled') return `\\${n.cmd}{${serializeInline(n.children)}}`;
      if (n.type === 'math') return n.delim === '\\(' ? `\\(${n.tex}\\)` : (n.delim === '$$' ? `$$${n.tex}$$` : `$${n.tex}$`);
      if (n.type === 'cite') {
        const opts = (n.opts || []).map(o => `[${o}]`).join('');
        return `\\${n.cmd || 'cite'}${opts}{${(n.keys || []).join(', ')}}`;
      }
      if (n.type === 'ref') return `\\${n.cmd || 'ref'}{${(n.keys || []).join(', ')}}`;
      if (n.type === 'rawtex') return n.tex || '';
      return '';
    }).join('');
  }

  function serializeBlock(block) {
    if (block.type === 'heading') {
      const star = block.starred ? '*' : '';
      const short = block.short !== null && block.short !== undefined ? `[${block.short}]` : '';
      const lbl = block.label ? `\\label{${block.label}}` : '';
      return `\\${block.cmd}${star}${short}{${block.title}}${lbl}`;
    }
    if (block.type === 'keywords') {
      if (block.env) return `\\begin{${block.env}}\n${block.content}\n\\end{${block.env}}`;
      return `\\keywords{${block.content}}`;
    }
    if (block.type === 'abstract') {
      const env = block.env || 'abstract';
      const opt = block.opt !== null && block.opt !== undefined ? `[${block.opt}]` : '';
      return `\\begin{${env}}${opt}\n${block.content}\n\\end{${env}}`;
    }
    if (block.type === 'math') {
      if (block.env === '\\[') return `\\[\n${block.latex}\n\\]`;
      if (block.env === '$$') return `$$\n${block.latex}\n$$`;
      return `\\begin{${block.env}}\n${block.latex}\n\\end{${block.env}}`;
    }
    if (block.type === 'table') return serializeTable(block.table);
    if (block.type === 'figure') return serializeFigure(block.figure);
    if (block.type === 'list') return serializeList(block.list);
    if (block.type === 'paragraph') return block.text;
    return block.raw || '';
  }

  window.VisualParser = {
    parse,
    parseInline,
    serializeInline,
    serializeBlock,
    parseTable,
    serializeTable,
    parseFigure,
    serializeFigure,
    parseList,
    serializeList,
    escapePlainText,
    readBalanced,
    findCommandArg,
    HEADING_LEVELS,
    CITE_CMDS,
    REF_CMDS,
    STYLE_WRAP_CMDS
  };
})();
