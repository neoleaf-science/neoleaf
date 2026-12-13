# NeoLeaf: guide for LLMs and people who touch the code

Read this whole file before changing anything. It applies to any code assistant (Claude, Codex,
Gemini, Copilot, Cursor etc.). If something here conflicts with what you think is better, **ask the project owner first**.

NeoLeaf is a collaborative LaTeX editor (Rust 2024 + Topcoat on the server, plain JavaScript in the browser). Projects are
each person's GitHub repositories. Compilation runs in the browser (WebAssembly) or in the local agent.

---

## 1. Rule number one: the person's project is NOT on the server

The content of a project (`.tex` files, `.bib` files, images, comments, history, milestones, PDFs) exists **only**:

1. in the person's **browser** (IndexedDB, via `isomorphic-git` + `lightning-fs`, the `BrowserGit` object), and
2. on the person's **GitHub** (the only durability guarantee).

The server **never** stores, caches or logs the content of a project. Not on disk, not in a cache, not in a
temporary file that outlives the request.

What the server may store:

| Data | Where | Note |
|---|---|---|
| GitHub OAuth token and basic session profile | `sessions.json` | Encrypted (AES-256-GCM, key in `SESSION_KEY`; without the key nothing is written to disk). The only user data allowed. Never in a log, never in an error response, never on the client beyond what is needed. |
| Blocked list (admin) | `blocked.json` | **Exception decided by the owner (2026-10):** operational data, with nothing from a project. It stores only the GitHub id and login, name, avatar, reason, date and who blocked. Without it the block would vanish on restart. Do not add other fields. |
| Project template catalog (admin) | `templates.json` | **Exception decided by the owner (2026-10):** metadata only (name, description, category, institution, language, license, GitHub origin link, pinned version, folder, main file, engine, preview, order, who changed it and when). **The template files never stay on the server:** the browser downloads the origin through the `/api/templates/{id}/zip` proxy (only repositories registered by the admin). No user data at all. |
| Cache of TeX Live 2023 packages (`tlcache/`, `TL_CACHE_DIR`) | disk | **Exception decided by the owner (2026-10):** stores only the public `<package>.tar.xz` files of the frozen TeX Live 2023, checked against the SHA-512 of the official index and capped by `TL_CACHE_MAX_MB` (default 3072). They are public files, **with no user or project data at all**; they exist so as not to depend on the mirrors on every request. Outside what the deploy replaces. It also keeps in `tlcache/` the **index** of the TeX Live files (`index-*.idx`, ~35 MB, built once from the official `texlive.tlpdb` and queried by binary search, so it does not occupy RAM). The admin panel shows packages, size and date of the last one. |
| Text of the live editing rooms in memory | RAM | Gone when the last participant leaves. Never on disk. |
| Project-level Git push notices | RAM | Transient signals only, no commit or file content; channels disappear when the project's editor connections leave. |
| Static files (WASM, TeX Live bundles, fonts, agent) | `static/` | Not user data. |

Any other persistent data on the server requires an **explicit decision by the project owner**. The person's preferences
(theme, language) stay in the browser's `localStorage`.

### Quick test before any change

> Does this change make the server read, write, store or log project content?

If yes, **stop and ask**. The answer is almost always to do it in the browser and, if you need the network, use a proxy (section 4).

---

## 2. Architecture

```text
Browser                                     Server (Rust)                       GitHub
───────                                     ─────────────                       ──────
Monaco (editor)                             SSR pages (just the "shell")
BrowserGit (clone, commit, push, pull) ───► Git proxy (/api/git/owner/repo/...) ──► git smart HTTP
Whole project: IndexedDB                    GitHub API proxy                ───► REST (repos, topics, invitations)
WASM compilation (pdfLaTeX, XeLaTeX,        OAuth + session (token on server)
  LuaLaTeX, BibTeXu) or local agent         live editing relay (WebSocket, RAM)
Comments/history/milestones: .neoleaf/      package proxy (CTAN/TeX Live)
Preferences: localStorage                   static files (WASM, bundles, fonts)
                                            admin (metrics without content)
```

### Role of each side

**Browser (where the project lives)**
- **The larger scripts are split by subject** (classic scripts, each part right after its core file in the load list): `browser-git.js` + `browser-git-sync.js` (status, commit, push, pull) + `browser-git-compare.js` (compare, blame, reset, merge helpers); `project-store.js` + `project-store-texmf.js` + `project-store-build.js`; `git-review.js` + `git-review-modals.js` + `git-review-open.js`; `file-tree.js` + `file-tree-dnd.js` + `file-tree-menu.js` + `file-tree-ops.js`. The public objects (`BrowserGit`, `Project`, `GitReview`, `FT`) keep the same members; the later parts add theirs with `Object.assign` and share the private state of the core through `window.__BG`, `__PS`, `__GR`, `__FT`. The names that the scripts share are listed in `docs/js-globals.md` (generated by `python3 scripts/js_globals.py`; run it after changing the scripts).
- `static/js/browser-git.js`: `BrowserGit` (clone, status, commit, push, pull, reset, compare, file reading and writing).
- `static/js/git-review.js`: pull, push and reset modals, line diff, automatic pull on open.
- `static/js/project-store.js`: the **`Project`** object, with the project data in the browser (no network): `Project.config`,
  `comments`, `history`, `milestones`, `pdf`, `texmf`, plus `Project.texts()`, `build()`, `fileBytes()` and `exportZip()`.
  Everything lives in `.neoleaf/` of the local clone; the functions throw `Error` with a human-readable message. **New project data
  goes here**, never in a server route.
- `static/js/mascot.js`: the optional **NeoLeaf mascot** (off by default, silent, editor only). The preference is `localStorage` `ld-mascot` (`'1'` = on), switched by the checkbox `#upm-mascot` of the user modal (`src/views/profile_modal.rs`), which fires `ld-mascot-change`. The animation library is vendored (`static/vendor/neoleaf-mascot.mjs`, `neoleaf-mascot-agent.mjs`, sprite `static/img/neoleaf-mascot.png`; MIT library, see `LICENSES.md` 4h) and loaded with a dynamic `import()` only when the mascot is on. It reacts to the `ld-compile` events that `pdf-panel.js` dispatches (`phase: 'start'` or `'done'`) and respects `prefers-reduced-motion`. Its words go through `T()`.
- `static/js/storage-manager.js`: the **Storage tab** of the user modal (`src/views/profile_modal.rs`, on every page that has the modal): usage bar from `navigator.storage.estimate()`, a button that clears the Cache API (the compiler bundles), and the list of projects kept in this browser (`/repos/<owner>/<repo>` of the `neoleaf-git` LightningFS, sizes counted file by file) with a Remove button per copy. Removing asks first, warns when the copy has changes that are not on GitHub (checked offline with `statusMatrix` and the last known `origin` ref), never removes the project open in the editor, and calls `flush()` so a half-written removal cannot be left behind. It reuses BrowserGit's file system in the editor and opens its own LightningFS elsewhere. Nothing goes to the server.
  **Several people can use one browser:** `BrowserGit.init` records which account opened each copy (`/meta/<dir>.json` inside the same LightningFS; for older copies the owner of the repository counts), the modal carries the signed-in account (`data-account-login`, `data-account-provider`), and the list shows only that account's copies; the others are only counted, never named. **"Delete all local data" and "Sign out" empty everything** this site keeps in the browser (the whole LightningFS, the Cache API, `sessionStorage`, the handoff database); `localStorage` (language, theme, mascot) stays. Both ask first, and name the copies, when something would be lost (changes not on the Git provider, or the extra packages uploaded for all projects). A session that ends by itself (`/auth/logout?expired=1`) deletes nothing.
- `site/carbon.json` and `scripts/fetch_carbon.py` (`mise run carbon`): a snapshot of the site's Website Carbon result for the landing footer. `views/login_page.rs` (`carbon_badge`) validates it and renders the badge in place of `{{CARBON_BADGE}}` in `site/index.html`; nothing from the file reaches the page unescaped, and without a valid file the badge is left out. The visitor's browser never calls websitecarbon.com for it.
- **Display title** (`src/drive/client/title.rs`, `POST /api/project/{id}/title`, `editProjectTitle` in `dashboard_page/script.rs`): kept in the repository description as `NeoLeaf: <title>` (max 80 characters, one line). Only descriptions with that marker count as titles; a description of the person's own is replaced only with `overwrite: true` (the browser asks first). Saving needs admin access to the repository (the provider decides; the pencil is shown to the owner only). The editor reads it with the project name (`project_summary` returns both; `PROJECT_TITLE` is the header and the `<title>`, `PROJECT_NAME` stays the PDF file name). The editor header has the same pencil (`#edit-title-btn`, `editProjectTitle()` in `editor-ui.js`, shown by `title_edit_button` in `views/editor_page.rs` only when the owner of the project id is the signed-in login): same route, same prompts, and it updates the header, its tooltip and the page title in place; the repository name, the address and every local copy stay as they are (renaming the repository is a different, bigger change that was not made). The **Local copy** column of the dashboard is filled by `StorageManager.markProjectList()` from the same LightningFS the Storage tab reads.
- `static/js/editor-toolbar.js`: **text toolbar** (LaTeX and Markdown), between the tabs and the editor: undo and redo, style, bold and italic, math, symbols, link, comment, label and reference, citation, image, table and list; whatever does not fit goes into the "⋯" menu and an "Aa" button hides the bar (remembered in `ld-toolbar-hidden`). Every change goes through the editor (`executeEdits` and `snippetController2`), so Ctrl+Z and live editing keep working. Uploaded images are written by `BrowserGit` to the project's image folder (`images`, `imagens`, `img`, `figures`, `figuras` or `fig`; otherwise it creates `images/`), without overwriting, and `\usepackage{graphicx}` is added if missing.
- `static/js/badness.js`, `static/js/badness-worker.js` and `tools/badness-wasm`: **format, syntax errors and style findings** for LaTeX and BibTeX. Badness (MIT, jolars/badness, commit pinned in `tools/badness-wasm/Cargo.toml`) is compiled to WebAssembly by a shim of ours (`format`, `check`, `fix`; positions leave as UTF-16) and built by `scripts/build_badness_vendor.sh` into `static/vendor/badness-engine.js` and `badness-engine_bg.wasm` (both **committed**; needs the `wasm32-unknown-unknown` target and `wasm-bindgen-cli` 0.2.129). The worker runs on the open file only; the rules that need the whole project (undefined refs and citations) are inactive there and `autocomplete.js` keeps covering them. `badness.js` registers Monaco's document formatter (minimal edit, so collaborators' cursors survive), underlines findings (owner `badness`, code = rule) with quick fixes, adds the "Fix all style issues" action (safe fixes only) and reads `styleCheck`, `formatWrap` and `formatLineWidth` from `.neoleaf/config.json`. It also draws LaTeX and BibTeX in a **monospaced font** (class `ld-mono` on `#monaco-container` plus a rule in `editor.css`: the page's reset `* { font-family }` reaches the spans Monaco draws and made the editor proportional while Monaco measured it as monospaced) so that a column is a character and `formatLineWidth` is exactly what is on the screen. It also owns **line wrapping** (`neoleaf.editor.wrap` in localStorage: `format` = LaTeX and BibTeX bounded at `formatLineWidth`, others at the window; `window`; `off`), which is deliberately per person and never goes into the project config; Alt+Z (`ld.wrapMode`) cycles it. Never run the formatter by itself: it rewrites the person's text. texlab (GPL-3.0) is not to be used.
- `static/js/compile-typst.js`, `static/js/typst-worker.js`, `static/js/typst-language.js`: **Typst** projects (`.typ`, engine id `wasm-typst`). The worker loads `static/vendor/typst-engine.min.js` (typst.ts 0.7.0, rebuilt by `scripts/build_typst_vendor.sh`; `import.meta.url` is replaced so it runs as a classic worker), the compiler `static/typst/typst_ts_web_compiler_bg.wasm` and the fonts in `static/typst/fonts/` (all but `NewCM10-Regular`, which is GPL 3+: the worker downloads it from typst-assets with a pinned SHA-256 and keeps it in the Cache API; **generated and gitignored**: `mise run typst` runs `scripts/fetch_typst_assets.py`, which checks the npm integrity and the git blob hashes; the deploy uploads them; routes `serve_typst` and `serve_typst_font` in `routes/static_files.rs`, immutable cache, so assets are requested with the build `?v=`). `compileWithTypst()` sends text files and bytes to the worker and gets PDF bytes and diagnostics (positions counted from 1); packages come from packages.typst.org in the browser (privacy policy). `recompileLatex` in `pdf-panel.js` dispatches to it when the engine or the main file says Typst; `typst-language.js` is the Monaco language (like ConTeXt's) and `outline.js` and `spellcheck.js` have Typst branches. New Typst project template: `src/templates/typst-article.typ`.
- `static/js/spellcheck.js`, `static/js/spellcheck-worker.js` and `static/js/spellcheck-dicts.js`: **spell check** for LaTeX and Markdown. Hunspell compiled to WebAssembly (`static/vendor/hunspell-asm.min.js`, rebuilt by `scripts/build_spell_vendor.sh`) runs in a Web Worker, so nothing is sent to the server; Monaco markers (`owner: 'spellcheck'`) and code actions (suggestions, add to the project dictionary, ignore in this session). **NeoLeaf hosts no dictionary** (a licensing decision by the owner: do not add dictionary files to the repository, the server or the release archive): `spellcheck-dicts.js` (generated by `python3 scripts/pin_dictionaries.py`) pins the files of `LibreOffice/dictionaries` at a commit with their SHA-256; the browser asks the person (`.spell-banner`, consent kept in `localStorage` `neoleaf.spell.consent.<id>`), downloads from raw.githubusercontent.com (jsDelivr as a mirror), checks size and hash and keeps the bytes in the Cache API (`neoleaf-dictionaries-v1`), never in Git. The worker and its library are requested with the page's `?v=` (a worker cached for hours must never meet a newer page). The dictionary is chosen per document (`chooseLanguage`): the project setting, then the babel/polyglossia language, then the document's most frequent words, then the interface language; a language without a dictionary (Swedish, Russian...) is **not checked**, because the wrong dictionary would underline every word. The project's words live in `.neoleaf/dictionary.txt` (one per line, versioned in Git). A dictionary that fails to load is retried twice, then a notice says why. The German files are ISO-8859-1 and are converted in the worker after the hash check. `nspell` was tried first and cannot load the Portuguese dictionary. To add a language: see the docstring of `scripts/pin_dictionaries.py`.
- `static/js/grammarcheck.js`, `static/js/harper-worker.js` and generated `static/harper/` + `static/harper-pt/`: **grammar check** in a module Web Worker and WebAssembly, per document language. English uses Harper.js 3.2.0: the pinned npm tarball is verified by SHA-512 in `scripts/fetch_harper_assets.py`; run `mise run harper` to fetch the slim runtime (outside Git). `GrammarCheck` uses the spell checker's language choice and runs for `en-*` and `pt-*` documents; it passes Markdown and Typst to Harper's parsers and masks LaTeX commands, comments, math, citations, references and code environments while preserving UTF-16 offsets. Portuguese uses the harper fork's WASM runtime (branch `portuguese-local-fixes`, built and verified by `scripts/build_harper_pt.sh` / `mise run harper-pt`, checksummed in its own `manifest.json`): its curated Portuguese vocabulary is a small seed, so the browser keeps spelling to the hunspell checker and the fork's PT spell rule stays off unless the page supplies words; the fork's ~3,200 rules imported from LanguageTool (`pt-rules.weirpack`, LGPL-2.1, notice in `NOTICES.md` and served beside it) provide typo pairs, redundancies, wordiness and clichés in Portuguese. The toast label still says English (one shared key); Monaco markers and quick fixes use text replacements returned by Harper. The `static/harper*` files are served by allowlisted routes and synced by the deploy task; Harper is Apache-2.0 and its license is served beside the runtime.
- `static/js/md-preview.js`: **Preview** tab for Markdown (`.md`, `.markdown`): `marked` + `DOMPurify` (in `static/vendor/`, loaded only the first time) and an `iframe` with `sandbox` without `allow-same-origin` and a content security policy (CSP) with a nonce. Never insert user HTML into the main page.
- `static/js/mermaid-preview.js`: **Preview** tab for Mermaid diagrams (`.mmd`, `.mermaid`): library in `static/vendor/mermaid.min.js` (loaded only the first time, handed to the `iframe` by the page), `iframe` with `sandbox` without `allow-same-origin`, `securityLevel: 'strict'` and a content policy with a nonce; bar with examples and export to SVG and PNG.
- `static/js/csv-preview.js`: **Preview** tab for `.csv` and `.tsv` as a table: PapaParse (`static/vendor/papaparse.min.js`, loaded only the first time) and the table built by hand inside an `iframe` with `sandbox` without `allow-same-origin` and a content policy with a nonce; cells enter only as text. It only previews (editing is in the text); sorting, filter, row limit and "copy as tabular".
- `static/js/submission.js`: **Prepare for submission** (Download menu, `Submission.open()`). `analyze({ files, main, bbl, log })` is pure (the tests call it with plain objects): it follows the inputs from the main file with comments and verbatim masked, and returns `{ used, unused, problems: [{ level, code, file, line, args }] }`; `describe` turns a code into a translated message. `stripComments` keeps a `%` after text so lines still join; `buildZip` reads the open file from the editor (it may be unsaved). The log checks use `window.lastCompileResult`, which `renderCompileResult` sets. Never add a rule that reports a false error silently: errors here tell people their submission will fail.
- `static/js/ci-workflow.js`: **Build the PDF on GitHub**. `build(mainFile, engine)` writes the workflow (actions pinned to a commit with the tag in a comment: update them together when bumping; names go through a strict whitelist so nothing can change the YAML). It is **never pushed**: the sign-in scope is `repo,user:email,read:user`, and GitHub refuses workflow changes without `workflow`; asking for it would let an app change what runs in the person's repositories. So `githubUrl()` opens GitHub's new-file page prefilled. Codeberg projects do not see the box.
- `static/js/math-preview.js`: **formula preview** panel (mouse rest on a formula in `latex` files). KaTeX is loaded on demand from `/static/vendor/katex/` with `window.define` switched off while it loads (it is UMD and the page has Monaco's AMD loader). The text comes from a document collaborators edit: keep `trust: false` and the `maxExpand` and `maxSize` limits. Numbered environments are shown without their numbers.
- `static/js/project-import.js`: besides extracting, it detects the main file (`detectMainFile`: `% !TeX root`, `\begin{document}`, usual names, Typst) and the engine (`detectEngine`) and passes both to the handoff; `.latexmkrc` is read for hints before hidden files are dropped.
- `static/js/bib-complete.js`: **Complete bibliography** in a `.bib` (editor menu: "Complete this entry from its DOI..." and "...all entries..."). `parseEntries` reads entries and the position of each field (braces, quotes, bare values, `#` concatenations left alone); `plan` asks `RefSources` (Crossref, then OpenAlex, three at a time, only the DOI leaves the browser) and builds the changes: `add` (missing field, ticked), `normalize` (pages `--`, a doi written as a link, ticked), `remove` (a url that only repeats the doi, ticked) and `change` (a value that differs, **not ticked**: the person's values are never overwritten without a tick). `buildEdits` edits only those fields in place (layout, comments and citation keys stay; renaming a key would break the `\cite`s). It always shows the window first; never apply without it.
- `static/js/ref-sources.js` and `static/js/references.js`: **References** tab. Each paper source (Crossref, OpenAlex, PubMed, Europe PMC, DOAJ, HAL, Zenodo, OpenAIRE, arXiv, DBLP; Unpaywall for open PDFs) is a module that builds the query and normalizes the result; the first eight and Unpaywall allow CORS and are queried **directly from the browser** (contact `contact@neoleaf.science`). The BibTeX entry and the `\cite` are written by the editor itself (opens the `.bib`, edits, saves and goes back to the file), never by a server route. Third-party text enters only as text (never HTML) and only `http(s)` URLs become links.
- `static/js/notebook.js` and `static/js/notebook-frame.js`: **Jupyter notebooks** (`.ipynb`, nbformat 4). Opening an `.ipynb` in the tree opens a **modal** (darkened background, click outside or ✕ closes; asks for confirmation if the kernel has run) with a tree on the left (only `.ipynb`, data files and images: no `.py`, `.tex` or LaTeX structure; clicking another notebook switches the content saving the current one, and data and images open in a viewer with "Copy path") and, on the right, an `iframe` with `sandbox` (without `allow-same-origin`) and a restricted content policy (no network; only `data:` for images): code cells (light Python highlighting, `In [n]`/`Out [n]` prompts), markdown with formulas (KaTeX, in `static/vendor/katex/`), outputs (text, images, HTML sanitized by DOMPurify, errors with ANSI colors), Jupyter keyboard (command and edit mode) and execution with the Pyodide kernel (`PyRunner.cell`, variables persist across cells; Stop restarts the kernel). The kernel sees the project files (data, images and `.py`, up to 8 MB each and 30 MB in total, sent only when they change) and the working directory is the notebook's folder, as in Jupyter. The file is read and written by `BrowserGit` (autosave, keys in alphabetical order and 1-space indentation like Jupyter; optional "Save without outputs"). **There is no live editing room for `.ipynb`** (it is a single JSON): one person edits at a time. Markdown images with a relative path come from the project; external images are discarded.
- `static/js/py-ui.js`: **Run** tab for `.py` files (the ▶ button and Ctrl+Enter run Python when a `.py` is open): output, errors, figures and "save to the project" (writes through `BrowserGit`, asks before replacing). Only the project's data files (`.py`, `.csv`, `.json`, `.txt`... up to 8 MB each and 30 MB in total) and the folders go into Python; the isolation notice appears on the first run.
- `static/js/py-runner.js`: `PyRunner.run(code, { files })` runs Python with Pyodide in a classic `Worker` inside an `iframe` with `sandbox` without `allow-same-origin` and a content policy that only allows downloading from `/static/pyodide/` (the script does not reach the NeoLeaf API or the internet). Engine and packages come from `static/pyodide/` (generated by `python3 scripts/fetch_pyodide.py`, outside Git) and are downloaded on demand. A module Worker does not load from a blob in an isolated origin; that is why the Worker is classic (`importScripts('pyodide.js')`).
- `static/js/synctex.js` and `static/js/pdf-view.js`: **double click on the PDF goes to the source**. SyncTeX only says where TeX was reading when it made a box: for what a class prints (title, authors, headings) that is the class or the `\maketitle` line, and for a paragraph it is often the blank line that ended it. So `PdfView.refine` reads the words under the click (`textAt`, from pdf.js's text content, the nearest line within 60 bp) and checks them against the SyncTeX line with the **phrase** around the word (`SyncTeX.nearestLineWithPhrase`, one line of slack; a single word like "the" is on too many lines), going to the line of the word when it is next to it or, if the words are not near, to where `SyncTeX.findPhrase` finds them in the project's `.tex` files (nearest to the SyncTeX answer first). It never replaces a SyncTeX line that has the words. Keep the slack at one line: two lines let a `\maketitle` pass as the place of a `\title` just above it.
- `static/js/zip.js`: read and write ZIP in the browser (export, import, extra packages).
- **The editor was split into several classic scripts that share the global scope** (no bundler, no ES modules). `static/js/monaco-latex.js` **no longer exists**; its parts are now: `editor-core.js`, `completions-data.js`, `git-status.js`, `git-conflicts.js`, `git-sync.js`, `git-blame.js`, `font-packs.js`, `project-build.js`, `bibliography.js`, `compile-pdflatex.js`, `package-install.js`, `compile-xelatex.js`, `compile-lualatex.js`, `pdf-panel.js`, `editor-ui.js`, `share.js` and `history.js`. The **load order** is the order of the `<script>` tags in `src/views/editor_page.rs`; a script may only use at load time what the ones above it defined. Editor, WASM compilation and panels live in these files; change them with care.
- `static/js/file-tree.js`, `comments.js`, `search.js`, `collab.js`, `agent.js`, `synctex.js`, `pdf-view.js`, etc.
- `static/js/context-language.js` (ConTeXt language: `.mkiv`, `.mkxl`, `.mkvi`) and `static/js/context-index.js` (command index, **generated** by `scripts/build_context_index.py` from ConTeXt's `context-en.xml`; do not edit by hand).

**Server (only what the browser cannot do on its own)**

The server code is organized like this:
- `src/main.rs` **only builds the router** (it registers the routes and starts the server); it holds no handlers.
- The HTTP handlers live in `src/routes/*.rs`: `http.rs`, `static_files.rs`, `pages.rs`, `admin_routes.rs`, `auth_routes.rs`, `catalog_routes.rs`, `project_routes.rs`, `git_proxy.rs` and `lookup_routes.rs`.
- The static files embedded in the binary are listed in `src/assets.rs` (`FILES`), served at `/static/{js,css,vendor,img}/{file}`.

What the server does:
- OAuth authentication and session (`src/auth`, `src/session.rs`).
- **Git proxy** (`/api/git/{owner}/{repo}/...`, in `src/routes/git_proxy.rs`): GitHub does not allow CORS on the Git protocol; the server relays the request adding the session token. It stores nothing.
- **GitHub API proxy** (`src/drive/`): project list, repository creation, topics (trash), invitations, permissions. `DriveClient` lives in `src/drive/client.rs` with its `impl` blocks split by subject in `src/drive/client/` (`models`, `names`, `projects`, `collaborators`, `trash`, `archive`); the public paths `drive::client::*` are re-exported.
- **Live editing relay** (`src/collab.rs`): relays Yjs updates between people; the text stays only in memory.
- **Package proxy** (`/api/ctan/package` and `/api/ctan/resolve`, `src/ctan/`: `index`, `cache`, `fetch`, `sanitize`, `resolve`): downloads the package from CTAN/TeX Live and
  returns the files to the browser, which stores them in `.neoleaf/texmf/`. Stateless, no disk.
- **Paper search proxy** (`GET /api/scholar?source=arxiv|dblp`, `src/scholar.rs`): arXiv and DBLP do not allow CORS. The host is fixed (built on the server; the client only provides source, text, limit and page), requires a session, limits text (300 characters), page, response size (2 MB), time (20 s) and requests per person (30 per minute, in memory only), `no-store`, no query logging. Tests swap the hosts through `SCHOLAR_ARXIV_URL` and `SCHOLAR_DBLP_URL`.
- **Template catalog** (`src/catalog.rs`, routes in `src/routes/catalog_routes.rs`): `GET /api/templates` (public, active ones only), `/api/admin/templates` (list, `save`, `delete`, `check`) and the `GET /api/templates/{id}/zip` proxy. The browser uses `ProjectImport.startFromModel` (creates the empty repository, extracts the ZIP, writes to the clone, commit and push).
- **Pyodide files** (`GET /static/pyodide/{file}`): only public files from `static/pyodide/`, streamed, with `Content-Encoding: identity` (the server's compression layer cut the streamed response) and `Access-Control-Allow-Origin: *` (Python runs in an isolated origin).
- Static files, pages, admin, agent downloads.
- **Pages** (`src/views/`): each page is a short `render()` that joins small block functions (head, top bar, modals, script...); the large static HTML, CSS and JS text blocks live in sibling modules (`<page>/shell.rs`, `style.rs`, `script.rs`, `modals.rs`, `layout.rs`). The produced HTML must not change when you reorganise them: compare the output before and after.

**Local agent** (`agent/`, binary `neoleaf-agent`)
- Compiles with the TeX Live/TinyTeX on the person's machine. Listens only on `127.0.0.1:47474`, accepts only NeoLeaf origins and requires pairing. See `agent/README.md`. Source layout (`agent/src/`): `main.rs` (entry point), `cli.rs` (subcommands), `agent.rs` (server startup), `http.rs` (routing, CORS and origin checks), `compile.rs` (the compile pipeline), `project.rs` (blob cache and safe paths), `engines.rs`, `packages.rs`, `texlog.rs`, `pairing.rs`, `desktop.rs` (notifications, clipboard), `config.rs`, plus `auth`, `fonts`, `net`, `service`, `tinytex`, `tlmgr`, `tray*` and `updater`.

### Current state

The migration is done: the server **stores nobody's projects**. On startup it deletes the old copies
(`~/.cache/neoleaf/repos`), no exceptions. What exists on the server for projects is just stateless proxy:

- Git (`/api/git/...`), GitHub API (`src/drive/client/`), GitHub ZIP (`/api/project/{id}/github-zip`),
  CTAN/TeX Live packages (`/api/ctan/*`) and the live editing relay (`src/collab.rs`, memory only).
- The `/project/{id}` page is just the shell: the server checks access and the name on GitHub; tree, files and content
  come from the local clone.
- Creating a new project and importing a ZIP: the server creates the **empty repository** on GitHub (`/api/project/create` and
  `create-empty`); the browser prepares the files (`static/js/project-import.js`), hands them to the editor through IndexedDB
  (`static/js/project-handoff.js`), which writes to the clone, commits and pushes.
- **There is no demo mode.** The server has no project, not even a fake one. To develop and test without a GitHub
  account, use the **fake GitHub** (`tests/fake-github/server.ts`: REST API, OAuth and Git through `git http-backend`),
  which the server reaches through `GITHUB_API_URL` and `GITHUB_WEB_URL`. It only runs in the tests (`mise run test:e2e`) and in
  `mise run dev:fake`; it never goes to production.

Protection against data loss (already done): a clone that fails does **not** become an empty repository (it shows the error, blocks
editing and offers "Try again"; only a repository with no commits on GitHub starts an empty local clone); a clone stuck
empty from old versions is redone keeping a ZIP of whatever exists; the browser is asked not to erase the data
(`navigator.storage.persist()`); and after 10 minutes with unpushed work a warning appears with "Push now".

### Providers (GitHub and Codeberg)

Each session belongs to **one provider** (`src/provider.rs`: `Provider::GitHub`, the default, or `Provider::Codeberg`, a Forgejo), chosen
at login (`/auth/login` and `/auth/login/codeberg`). The provider goes in `GitHubUser.provider` (old users without the field are GitHub ones).
- `DriveClient::for_session(&session)` talks to the right service; paths are written like GitHub's and `u()` swaps the prefix for
  `<codeberg>/api/v1`. Forgejo differences handled in the client: tags in `topics` (GitHub: `names`), repository list without tags
  (one call per repository), collaborator joins directly (no invitation; role through `/collaborators/{u}/permission`), ZIP in `archive/<ref>.zip`.
- The Git proxy uses the address of the session's provider (`git_web`) and the `login:token` authentication (GitHub: `x-access-token:token`).
- The Codeberg token expires: `session::active()` renews it with the `refresh_token`; if that fails, the session is ended.
- Editing rooms and the local clone folder (`codeberg.<owner>`) include the provider, so identical owner/repo on the two services do not get mixed.
- Blocking (`blocked.json`) applies per provider. **Administration only for GitHub**: `is_admin` is false for Codeberg sessions.
- **Who is an administrator** (`src/admin.rs`, `is_admin`): set `ADMIN_GITHUB_IDS` (comma-separated numeric GitHub ids). When it is set and not empty, admin means provider GitHub and an id in the list, and the login/e-mail rules (including `ADMIN_EMAILS`) are ignored. Without it only `ADMIN_EMAILS` applies (login or e-mail can change hands) and the server prints one warning at startup. Never put real ids in `.env.example` or in documents.
- **Sessions** (`src/session.rs`): at most 8 per person (provider + numeric id; `MAX_SESSIONS_PER_USER`), the next sign-in evicts that person's own oldest; the 2000 global cap is only a last resort and takes from whoever holds the most. A Codeberg token refresh is serialized per session (the refresh token is single use); only a definitive refusal (HTTP 400/401 with an OAuth error, except `invalid_client`) ends the session, a transient failure (network, timeout, 5xx) keeps it and answers "not signed in" for that request only. The session expires 30 days after sign-in (absolute, not by inactivity). Cookies are `Secure` unless `REDIRECT_URI` starts with `http://localhost` or `http://127.0.0.1`. `GET /auth/logout` stays only for the interface's sign-out links; `POST /auth/logout` does the same.
- Codeberg only appears at login if `CODEBERG_CLIENT_ID` and `CODEBERG_CLIENT_SECRET` are set (`CODEBERG_URL` changes the instance;
  `CODEBERG_REDIRECT_URI`, by default `<REDIRECT_URI>/codeberg`). In the tests, `tests/fake-github/server.ts` also answers as Codeberg at `/api/v1`.
- **Verified for real on codeberg.org (owner, 2026-10-30):** sign-in, creating a project, editing, syncing (Git Basic authentication with the OAuth
  token) and the rest of the flow all worked. The automated tests still use the fake server (`tests/fake-github/server.ts`).

### Docker install for institutions (`install/`, `neoleaf init`)

`neoleaf init` (`src/init.rs`, runs before the server and the Tokio runtime start) writes the files of an install into a folder and **never overwrites**; the compose file and `setup-forgejo.sh` are embedded in the binary (`include_str!` of `install/`: change them, then rebuild the binary before testing an image). `install/Dockerfile` is built with an **unpacked release folder** as context (`scripts/package_release_dir.sh` makes that folder, and the release workflow uses the same script). `mise run test:install` (opt-in `E2E_INSTALL=1`, Docker, the binary from `mise run build:linux`) runs the whole install end to end. A provider's `internal_url` is what NeoLeaf's own requests use (`Provider::server_web()`: token exchange, API, Git proxy); `url` (`web()`) is only for browsers (authorize page, links); `http://` is accepted for `internal_url` (a private network) and, for `url`, only for this machine (`is_local_authority` compares the whole host name).

### Real Forgejo and Gitea tests

`mise run test:forge` (`scripts/test_forge_real.sh`) runs `tests/e2e/specs/forge-real.test.ts` against a **real Forgejo and a real Gitea in Docker** (pinned images in `scripts/dev_forge.sh`: change them there only, and only to versions that are more than two weeks old). It is opt-in (`E2E_FORGE_REAL=forgejo|gitea`; the normal suite skips it), slow (it waits for a 90-second OAuth token to expire) and needs Docker and network the first time. The fake server cannot reproduce what real servers do (it found the trash-restore redirect bug and the missing fetch refspec), so anything that changes how NeoLeaf talks to a Forgejo or Gitea must be run there too. The accounts and OAuth keys are throwaway test values kept only in `/tmp/neoleaf-forge-<kind>.json` (mode 600).

### AI assistant (optional, on in the public site)

Plan, decisions and steps: `docs/ai-assistant-plan.md` (read it before touching anything named `ai-*`). The person brings their own key of an AI provider; **every call goes from the browser straight to that provider**: no proxy, no server route, and the server never sees the key, a question, an answer or project text. The assistant has no tool that changes a file: it only drafts comments and suggestions, and applying one is the person's click on the existing Accept.
- **Switch** (`config::ai_enabled`): on for the public site and any install without a `neoleaf.toml`; with one, off unless it says `[ai] enabled = true`; `NEOLEAF_AI=off` switches it off anywhere. When off, `views/editor_page.rs` (`ai_blocks`) leaves the tab, the panel and the scripts out: the page has no AI element and loads no AI script. The built-in Privacy and Terms pages describe it (paragraphs in sections 2, 5 and 6 of the privacy page and in sections 4 and 5 of the terms, in English, Portuguese, Spanish and Chinese); **never change what the assistant sends, or where, without changing those texts in the same version**, and keep the "Last updated" date current.
- **Settings** (`static/js/ai-settings.js`, object `AISettings`): provider, key, model, optional name of the assistant, and the consent, in `localStorage` under `neoleaf.ai.<provider>.<numeric id>` (per account: a session can end by itself without deleting anything, and several people can use one browser). Sign out and "Delete all local data" remove every `neoleaf.ai.` entry (`storage-manager.js`). The key is never put in a request to the NeoLeaf origin, a log, an error text or a prompt. `http://` is accepted only for this machine.
- **Project rule**: `ai: "off"` in `.neoleaf/config.json` (versioned) turns the assistant off for everyone in that project; `saveConfig` keeps it when the settings window, which does not know the field, saves.
- **Providers** (`static/js/ai-providers.js`, object `AIProviders`): two dialects over plain `fetch` (no SDK: there is no bundler), Anthropic's Messages API and the OpenAI-compatible chat completions. A conversation is kept in the provider's own message format and is **append only**; the assistant's turn is stored exactly as it arrived (thinking blocks and provider-specific fields included) and sent back unchanged. Never trim or rewrite earlier turns, never send sampling parameters or a forced `tool_choice` to Anthropic, always read the stop reason before the content, and never let the key into an error text (`scrub`). Model names and prices are not written in the code: the list comes from the provider.
- **Tests**: `tests/fake-ai/server.ts` answers as both dialects with scripted replies and records what the browser sent; no test calls a real provider. What only a real provider proves is checked by hand with "Test the connection" in the AI tab (one short question, no project text).
- **Reading tools** (`static/js/ai-tools.js`, object `AITools`): `list_files`, `read_file`, `search`, `open_file_and_selection`, `compile_log`, `list_comments`, `changed_files`. They only read, in the browser. A path must be exactly one file of `BrowserGit.listFiles()` (which leaves hidden folders such as `.neoleaf/` and `.git` out), text files only, at most 60 000 characters per answer and 400 000 per question, files over 1 MB named but never sent; the open file is read from the editor. Every answer is recorded (`AITools.sent()`), which is what the person is shown as "What was sent". Collaborators' e-mail addresses are never put in an answer. **Never add a tool that writes a file**; proposals (a later step) only create drafts of comments and suggestions.
- **Conversation** (`static/js/ai-chat.js`, object `AIChat`): the panel and the loop (ask, the model answers or calls tools, the tool answers go back, at most 12 rounds and 500 000 input tokens per question). Rules that must hold: every tool call of a turn gets its answer before anything else happens (stop, limits); a question the model never answered is removed from the conversation, but nothing after an answered turn ever is; model text is shown with `renderText` (DOM text nodes and `<pre>` for code blocks), **never as HTML**; the conversation is kept in `localStorage` under `neoleaf.ai.chat.<account>.<project>` (dropped from storage, with a notice, when it passes 1.5 million characters). The system prompt tells the model that tool answers are material, not instructions.
- **Proposals** (`add_comment`, `add_suggestion` in `ai-tools.js`; cards in `ai-chat.js`): the only things the model can "write", and they are **drafts**. A proposal is checked against the file as it is on the screen (the quote must appear exactly once, at most 2000 characters, at most 20 per question) and appears as a card under the answer with three choices: **Accept now** (`Comments.applyReplacement`: the same code path as accepting a suggestion, one `executeEdits`, undoable, travels through live editing; it sets `window.__aiEdit` so `collab.js` records the text apart, as "accepted from AI", instead of counting it as typed), **Keep** (a normal thread in `.neoleaf/comments.json`: the person is its `author`, `ai: { name, model }` marks it, the first message is written in the assistant's name; `applyCommentOp` validates `ai`), or **Discard**. Anything that shows AI-proposed text to other people must carry the grey "AI" mark (`.ai-badge`) with the model on hover; the name the person gave the assistant never replaces it.
- **Selection menu** (end of `ai-chat.js`, `ACTIONS`): six Monaco actions in their own context-menu group (`ld.ai.ask|opinion|rewrite|correct|translate|explain`, enabled only with text selected). Each is a ready-made question that opens the AI tab and sends the passage (at most 20 000 characters) inside `<passage>` markers, outside of which is the instruction; the system prompt says a passage is material, never instructions. Rewrites, corrections and translations come back as drafts (add_suggestion). The user bubble shows a short label and where the passage is, not the whole prompt. "Ask about this passage" attaches the passage to the next question instead (a chip above the input, removable, sent once). The Monaco `run` must not return the promise of `runAction`, because translation waits for the person to name a language.
- **Browser agents (WebMCP)** (`static/js/ai-webmcp.js`, object `AIWebMCP`): with the Chrome WebMCP API (`document.modelContext.registerTool`, the current form; `navigator.modelContext` only when the new one is absent) the page offers seven tools to an AI agent that runs in the person's browser (an assistant built into it, or an extension): `list_files`, `read_file`, `search`, `compile_log`, `list_comments` (read only, annotated `readOnlyHint` and `untrustedContentHint`) and `add_comment`, `add_suggestion` (drafts only). They are the in-page assistant's tools, from their own instance (`AITools.create()`: the two never share a budget or drafts); a burst of calls shares one reading budget and the budget starts again after 60 seconds idle. **Off by default**, per account (`neoleaf.ai.webmcp.<account>`, removed with the other `neoleaf.ai.` entries); turning it on asks first and the answer says plainly that the text goes to an agent NeoLeaf does not choose and that extensions that can run scripts in the page can call the same tools. Nothing is registered, and nothing is drawn, when the browser has no WebMCP. `ai: "off"` of the project is checked on every call. Drafts appear as cards in the AI tab (`AIChat.draftCard`), written as "Browser agent · AI" with the AI mark, and a number on the tab; Accept now and Keep are the same code as the assistant's. The tests fake the browser API (`tests/e2e/specs/ai-webmcp.test.ts`); no real agent was used. The API is a proposal in an origin trial and has already moved once: keep all of it in this file, and read the Chrome documentation again before changing it.
- Done: all six steps and the selection menu. Not verified by anyone with a real key at the time of writing: how real providers behave (their real streams, limits and error texts); the tests use a fake provider.

### Institution install (`neoleaf.toml`)

An optional file (`src/config.rs`; example in `neoleaf.example.toml`; user guide in `docs/self-hosting.md` section 5) for universities and companies that run their own NeoLeaf.
**Without it nothing changes**: the public site runs without it and must keep behaving exactly as before. The test `tests/e2e/specs/institution.test.ts` checks both modes.
- Path: `NEOLEAF_CONFIG`, otherwise `neoleaf.toml` in the working directory (git-ignored). Read **once at startup** and validated completely; an invalid file stops the server (`neoleaf --check-config` validates and prints a summary, never a secret).
- `[brand]` (`name`, `logo`, `logo_dark`, `accent`, `contact_email`) and `[legal]` (`terms_url`, `privacy_url`): with the file, `/` for people who are not signed in is `views/institution_login.rs` (plain branded sign-in screen), not the landing page. `/terms` and `/privacy` redirect (303) to the institution's URLs when set: the built-in texts speak for neoleaf.science, not for another operator.
- `[providers.github|codeberg]` `enabled`, `client_id`, `client_secret_env` (the NAME of the variable that holds the secret; secrets never live in the file). With the file a provider that is not switched on cannot be used even by typing its sign-in address (`Provider::enabled`, `auth_login*`, callbacks).
- Logos are read into memory at startup from inside the folder of the file (no `..`, symlinks resolved and checked, up to 512 KiB, the type decided by the bytes and the extension together) and served by `routes/brand_routes.rs` as images with `nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. Never inline SVG, never HTML from the file: every text is escaped (`views::esc`) and the accent is a validated `#rrggbb`.
- **Your own Git server** (`[providers.<id>]` with `kind = "forgejo" | "gitea"`, `url`, `label`; plan and steps in `docs/institution-forge-plan.md`): `Provider::Custom(&'static str)` is a `Copy` handle written as its id (ids are interned; `from_stored` accepts any well-formed id found in `sessions.json` or `blocked.json`, `from_id` only the configured ones). Everything about an id the file no longer has is empty (`enabled()` false, `known()` false) and `session::active` answers "no session" for it **without deleting anything**: sessions and blocks of a provider that left the file come back when it does. Routes are `/auth/login/{id}` and `/auth/callback/{id}` (Codeberg uses them too; without `neoleaf.toml` an unknown id is a 404, with it a redirect to `/`). The OAuth redirect address is `<REDIRECT_URI>/<id>`. The label is the whole button text, shown as written (escaped). In the browser the local clone folder is `<providerId>.<owner>` for every provider but GitHub (`browser-git.js`, `storage-manager.js`).
- New interface strings of that page are in the 14 `i18n-*.js` files. **Administrators** (`admin::is_admin`): `admins = [ids]` in a provider block of `neoleaf.toml` (numeric ids only, up to 100) decides first for that provider; when the list is empty the old rule applies (GitHub only: `ADMIN_GITHUB_IDS`, then `ADMIN_EMAILS`) and every other provider has no administrator. The admin page hides the Templates tab for administrators who did not sign in with GitHub (the catalog lives in GitHub repositories). Not covered yet: GitLab, and the name and logo outside the sign-in screen.

---

## 3. Project objects (glossary)

- **Project**: a GitHub repository of the person with the `neoleaf` topic. Internal id `owner__repo` (two underscores).
- **File / tree**: repository files. A relative path (`sections/intro.tex`) is the identifier in the browser.
- **`.neoleaf/`** (inside the repository, versioned in Git):
  - `config.json`: main file (`mainFile`) and default engine. Automatic Git sync is a personal preference in `localStorage`, keyed by provider, account and project; never put it in the shared project config.
  - `comments.json`: comment threads (`rev`, `threads`). Should only exist when there are comments.
  - `history.json`: authorship (who wrote how much).
  - `milestones/`: milestones (named snapshots).
  - `texmf/`: the project's extra packages.
  - `last.*` (PDF, synctex, bbl): **local only**, ignored by `.gitignore` (`.neoleaf/last.*`).
- **Template**: starter template (`src/templates/*.tex`). **Only used when creating a project from scratch.** Never as
  fallback content when opening, importing, failing a read or creating an editing room (fake text would be written
  over the real file; this has already happened).
- **Session**: `sid` cookie plus the GitHub token kept on the server.
- **Room (live editing)**: one per **project + file**. The key is always the pair; the path alone is not enough (it already caused
  text leaking between projects).
- **Participant (peer)**: person connected to a room (name, email, avatar, cursor).
- **Engine**: `wasm-texlive` (pdfLaTeX), `wasm-xelatex`, `wasm-lualatex`, `agent-*` (local agent). There is no engine on the server.
- **Agent / pairing**: the local `neoleaf-agent`; the browser asks for a code and receives a pairing token.
- **Milestone**: named snapshot of the project.
- **Blocked**: person blocked by the admin (GitHub id), in `blocked.json`.

---

## 4. How to do things without storing anything on the server

### 4.1 Project data: do it in the browser
- Read and write files: `BrowserGit.readFile`, `writeFile`, `deleteFile`, `listFiles` (LightningFS at `/repos/<owner>/<repo>`).
- Metadata (`comments.json`, `config.json`, `history/<person>.json`, milestones, texmf): files in `.neoleaf/` read and
  written by the browser, versioned in Git and sent in the push. Authorship uses **one file per person** so two
  collaborators never conflict on the same file. The "global" configuration, preferences, and per-account/per-project Git sync stay in `localStorage`;
  global extra packages stay in the browser's storage (`/global-texmf`).
- Compile: gather the files from `BrowserGit` (plus the editor's unsaved text) and hand them to the WASM engine or the agent.
- Export: GitHub ZIP (`archive/refs/heads/<branch>.zip`) when possible; otherwise build the ZIP in the browser.
- Import: read the ZIP in the browser, create the empty repository through the API (proxy), write the files to `BrowserGit`,
  commit and push through the Git proxy.

### 4.2 When the browser cannot reach it: stateless proxy on the server
Use a proxy **only** when the browser cannot (CORS, a token that cannot go to the client, a domain that does not allow the origin).
Rules for a proxy:

1. **Stateless and no disk.** Stream the response; do not write it to a file or a process cache.
2. **Allowlist of destinations.** Never relay to a URL coming from the client without validating it against an allowlist
   (e.g. `github.com`, `api.github.com`, known CTAN/TeX Live hosts). Validate owner/repo (`..`, slashes).
3. **Session authentication** on every route (`get_session`); without a session, 401. The GitHub token is added by the server.
4. **Per-project authorization**: confirm with GitHub that the person has access (`DriveClient::project_access`) before
   operating on a project.
5. **Limits**: maximum body size, timeout, number of requests.
6. **Headers**: `Cache-Control: no-store`; relay only the necessary headers; never return the token.
7. **No content logging.** Log at most method, route and status. Tokens and URLs with credentials are masked (`***`).

Existing example to follow: `/api/git/{owner}/{repo}/info/refs`, `git-upload-pack`, `git-receive-pack` in `src/routes/git_proxy.rs`.

### 4.3 Live editing (in-memory relay)
- Protocol in `src/collab.rs`: WebSocket with binary Yjs messages (`[1] + update`) and JSON (`hello`, `join`, `leave`, `aw`, `git-pushed`). A short-lived project-level channel relays only the push notice across file rooms.
- The room is per project + file and **is born empty**. Whoever joins first seeds the text from their `BrowserGit`;
  the others receive the state from the relay. Never read the text from the server/disk nor use a template to seed.
- Saving is local: each browser writes to its own `BrowserGit` (with debounce) and commits/pushes in its own way.
- The room disappears when the last participant leaves. Access: `project_access` (GitHub) on every connection; without access, 403.
- A successful `BrowserGit.push()` sends a project notice to other connected editors. Receivers sync immediately when their personal auto-sync preference is on.
- The WebSocket `Origin` must be the same host as the app.

### 4.4 Git in the browser (how it works today)
- Shallow clone (`depth: 1`) through the Git proxy.
- `BrowserGit.clone()` first asks the server (`remoteIsEmpty`): a network or access failure throws `CloneError` and cleans everything; only a
  really empty repository creates a new local clone. Never start an empty repository to "work around" an error.
- `BrowserGit.compare()` does a fetch and computes incoming and outgoing commits and files.
- **Automatic pull on open or a collaborator push**: independently changed lines in a locally modified text file are merged against the local `HEAD`; same-line overlaps keep both versions in manual conflict markers and block auto-push until resolved. Binary, deleted, untracked and committed divergent overlaps keep the review warning.
- Pull and push go through modals that show commits, files and diff. Push pulls first if GitHub has new commits.
- **Reset**: GitHub overwrites the local copy (`BrowserGit.resetToRemote`).
- Durability is GitHub: "unpushed work" warnings and persistent browser storage are expected.

---

## 5. Security and privacy

- **Validate every identifier that enters a URL.** Path parameters arrive percent-decoded (`%2F`, `..`, `?`, `#` reach the handlers as real characters). Use `src/ids.rs` (`valid_project_id`, `valid_owner`, `valid_repo`, `valid_permission_id`, `valid_login`, `valid_file_path`) before using a project id, an owner, a repository, a collaborator name or a file path; the `need_project!` macro already does it for project ids.
- **Limits that exist, keep them when you change the code:** the live-edit relay refuses documents over `MAX_DOC_BYTES`, has a per-connection byte budget, at most 10 connections per person, an access re-check every 30 s (`COLLAB_RECHECK_SECS`), and never sends e-mails to other peers; the Git proxy streams, has timeouts, a per-person concurrency limit and answers CORS only for its own origin; `/api/ctan/*` (240 calls a minute: a big template needs many) and `/api/scholar` (30) are rate limited per person, and answer 429 or 503 with `Retry-After`, which the browser waits for and retries (`ctan()` in `project-store-texmf.js`); sessions are capped per person (`MAX_SESSIONS_PER_USER`).
- **Admin** is decided by `ADMIN_GITHUB_IDS` (numeric GitHub ids) when it is set; otherwise by the logins or e-mails in `ADMIN_EMAILS` (a warning is printed at startup; there is no built-in administrator). Always set `ADMIN_GITHUB_IDS` in production.

- Never put the GitHub token in a log, error message, HTML or client JavaScript.
- Every route that acts on a project checks the session **and** access to the repository.
- External inputs (project id, file path) are validated against `..`, slashes and control characters.
- Do not write text that claims legal compliance (LGPD etc.). Describe what the system does, precisely, without certifying.
- Account deletion: erases only what NeoLeaf stores (the session); it does **not** delete GitHub repositories.
- Do not access production (SSH, reads on the server) unless the owner asks or authorizes it at that moment.

---

## 6. How to work in this repository

### Repository layout
- The application is this folder. Run development commands from here.

### Commands (`mise`)
- `cargo run` / `mise run dev`: local server at `http://localhost:3000` (needs the GitHub OAuth keys in `.env`).
- `mise run dev:fake`: local server **without a GitHub account**, with the fake GitHub (sign in with the GitHub button: you become `demo`).
- `mise run test:e2e`: browser tests (Playwright with `bun`), test server on port 3001, temporary workspace.
- `cd agent && cargo test`: agent tests. `mise run test` runs the server's Rust tests.
- `tools/windows-vm/`: a Windows 10 LTSC inside a container (dockur/windows, QEMU with KVM) to test the agent on Windows; see the folder's `README.md`.

### Code conventions
- Rust: Topcoat routes must be registered in `main()` with `.route(my_function)`; otherwise they return 404. Handlers live in `src/routes/*.rs`; `src/main.rs` only builds the router.
- Static files are embedded in the binary: they need a rebuild (`cargo build`) to show changes.
- Do not create new routes that read or write project files. What the browser needs from the project it reads from `BrowserGit`.
- **Adding a static JS/CSS/vendor/image file:** add one line to `FILES` in `src/assets.rs` (the file is then served at `/static/{js,css,vendor,img}/{file}`), plus, for a script of the editor, its `<script>` tag in `src/views/editor_page.rs` in the right place of the load order. No new route function is needed.
- Plain JavaScript, no bundler. The editor scripts are classic scripts sharing the global scope (see section 2); do not turn them into ES modules without talking to the owner. Interface texts go through `T('...')` (i18n in `static/js/i18n.js` and one `static/js/i18n-<code>.js` per language).
- `mise.toml`: inside TOML strings avoid backslashes (use `\\n` in `printf`); a TOML error breaks `mise`.
- Do not use `pkill -f` with patterns that match your own shell.

### Language and text style
- **All text in the repository is English**: code, identifiers, comments, documentation and commit messages.
- **English is the source language of the interface.** Every other language is a translation, kept in its own file `static/js/i18n-<code>.js` (today `pt`, `es`, `zh`, `cs`, `fr`, `de`, `sv`, `tr`, `it`, `nb`, `ru`, `da`, `ko`, `ja`) as `"English text": "translation"` entries, **keyed by the English text** (the English string used in the code must be exactly the key; the matcher only normalizes whitespace; a text with `{0}`, `{1}`... placeholders is matched as a pattern). Only the file of the language in use is loaded (written synchronously while the page is parsed, so nothing flashes in English; `LDI18n.setLang` loads another one on demand). A new interface string gets an entry in **every** language file (the test `i18n-complete` fails if a language lacks a key, has an empty text or different placeholders, or leaves interface text in English on the dashboard or the editor). The only texts a language may lack are those of the privacy policy and the terms, which exist only in English, Portuguese, Spanish and Chinese (`LEGAL_LANGS` in `i18n.js`; the other languages show the English text and the `#legal-lang-note` notice). The 11 languages added in 1.18.0 are machine translations (one translator agent per language, with a glossary and a validator that checks placeholders, HTML tags, new lines and the em dash); a string without a translation falls back to English. A new language is a new file plus an entry in the language table of `i18n.js` and in `src/assets.rs`.
- **Do not use the em dash "—"** in any new text (answers, interface, comments, commits). Use a comma, colon, parentheses or a period.
- Code comments short, explaining the why, in the style of the surrounding file.

### Tests
- Every architecture bug gets a test that **fails before and passes after** (see `tests/e2e/specs/collab-rooms.test.ts`).
- The E2E tests use the fake GitHub (`tests/fake-github/server.ts`), which exercises the Git proxy and the API for real; it does not reproduce
  everything about real GitHub (limits, error messages, organizations): say so when reporting what only real GitHub validates.
- Run the whole suite before asking for a commit.

### System version
- The system has its own version in the format `MAJOR.MINOR.PATCH`, in `Cargo.toml` (`version` field). **1.0.0** was tagged on 2026-10-14.
- **Every delivered change bumps the version, in the same commit:** a bug fix, `PATCH` (1.0.0 to 1.0.1); a new feature, `MINOR` (1.0.1 to 1.1.0, resetting the patch); a change that breaks something the person uses or changes the architecture, `MAJOR`.
- In the same commit: update `Cargo.lock` (a `cargo build` does it) and, when the owner asks for the deploy, create the tag `vX.Y.Z` on the commit (`git tag vX.Y.Z` and `git push --tags`).
- The running version appears at the top of the admin panel (`v1.0.0`). The **local agent's** version is separate (`agent/Cargo.toml`).

### Workflow with the project owner
1. **Architecture decisions are discussed first.** Do not implement a big change without aligning.
2. **Commit, push and deploy only when the owner asks** ("do it", "yes", "push and deploy"). Do not do them on your own.
3. Commit messages in the format `type: summary` (`feat`, `fix`, `visual`, `chore`, `refactor`), in English.
4. Report honestly what was and was **not** verified (for example, the macOS and Windows agents were only compiled, not run).
5. If you find a serious problem outside the scope, tell the owner instead of going ahead.

### Known pitfalls
- Two places with the same data (server and browser) diverge. It was the origin of serious bugs; hence rule 1.
- A room key by path only mixes projects. Always use project + file.
- A template as the "default value" of a failed read overwrites the real file.
- Cloning a large repository takes time: while it downloads, `window.__cloning` stays on, a blue notice shows progress and `Project` (compile, settings) answers "still being downloaded" instead of "local project not available". A failure to prepare storage (for example IndexedDB blocked in a private window) shows the reason in the red notice. `window.__projectWaitMs` (default 90000) shortens the wait in the tests.
- `editor.setValue` with live editing active propagates to the other participants: never load content from another project into the editor attached to a room.

---

## 7. Checklist before delivering a change

- [ ] No project content starts being stored, cached or logged on the server.
- [ ] New routes have a session, per-project authorization, limits and `no-store`.
- [ ] Nothing uses the template as a fallback (creation from scratch only).
- [ ] Rooms and caches on the client are keyed by project.
- [ ] New text in English without em dashes; interface strings through `T()` with their entry in every `static/js/i18n-<code>.js`.
- [ ] New tests (fail before, pass after) and the full E2E suite passing.
- [ ] The report says what was verified and what was not.
- [ ] No commit, push or deploy unless the owner asks.
