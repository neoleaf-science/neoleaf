import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { BASE_URL, demoRemoteFile, newSession, openProject, poll, type Session } from '../helpers';

// In the demo, Git is served by the workspace's local repository (src/demo_git.rs), not by the GitHub proxy.
describe('Git in the browser (demo)', () => {
  let s: Session;
  beforeAll(async () => { s = await newSession(); await openProject(s.page); });
  afterAll(async () => { await s.context.close(); });

  test('the clone really works (history and repository files)', async () => {
    const info = await s.page.evaluate(async () => {
      const w = window as any;
      const { fs } = w.BrowserGit.getFs();
      const log = await w.git.log({ fs, dir: w.BrowserGit.getDir() });
      const files = (await w.BrowserGit.listFiles()).map((f: any) => f.path);
      return { commits: log.length, files };
    });
    expect(info.commits).toBeGreaterThan(0);
    expect(info.files).toContain('main.tex');
    expect(info.files).toContain('references.bib');
  });

  test('browser commit + push reach the server repository', async () => {
    const marker = `% push-e2e-${Date.now()}`;
    await s.page.evaluate(async m => {
      const bg = (window as any).BrowserGit;
      const cur = await bg.readFile('references.bib');
      await bg.writeFile('references.bib', cur + '\n' + m + '\n');
      await bg.commit('test: push e2e');
      await bg.push();
    }, marker);
    const server = await poll(
      async () => demoRemoteFile('demo__artigo-1', 'references.bib'),
      c => c.includes(marker),
      15000,
    );
    expect(server).toContain(marker);
  });

  test('the Git endpoint rejects visitors and invalid names', async () => {
    const anon = await (await import('../helpers')).getBrowser().then(b => b.newContext());
    const r1 = await anon.request.get(`${BASE_URL}/api/git/demo/artigo-1/info/refs?service=git-upload-pack`);
    expect(r1.status()).not.toBe(200); // without a session it falls to the GitHub proxy, which requires credentials
    await anon.close();
    const r2 = await s.page.request.get(`${BASE_URL}/api/git/demo/..%2F..%2Fetc/info/refs?service=git-upload-pack`);
    expect(r2.status()).not.toBe(200);
    const r3 = await s.page.request.get(`${BASE_URL}/api/git/outro/inexistente/info/refs?service=git-upload-pack`);
    expect(r3.status()).toBe(404);
  });
});

// Automatic pull on open and modals for what comes in and goes out (two people on the same demo project).
describe('Git: automatic pull and pull/push review', () => {
  let a: Session, b: Session;
  const stamp = Date.now();
  const pushFrom = async (who: Session, marker: string) => {
    await who.page.evaluate(async m => {
      const bg = (window as any).BrowserGit;
      const cur = await bg.readFile('references.bib');
      await bg.writeFile('references.bib', cur + '\n' + m + '\n');
      await bg.commit('test: ' + m);
      await bg.push();
    }, marker);
  };
  const bibText = (who: Session) => who.page.evaluate(async () => (await (window as any).BrowserGit.readFile('references.bib')) as string);

  beforeAll(async () => {
    a = await newSession(); b = await newSession();
    await openProject(a.page); await openProject(b.page);
  });
  afterAll(async () => { await a.context.close(); await b.context.close(); });

  test('the Pull button shows how many commits arrive and the modal lists commit, file and diff', async () => {
    const m1 = `% auto-pull-1-${stamp}`;
    await pushFrom(b, m1);
    await a.page.evaluate(() => (window as any).checkGitStatus());
    await a.page.waitForSelector('#git-pull-btn', { state: 'visible' });
    expect(await a.page.textContent('#git-pull-label')).toContain('(1)');
    await a.page.click('#git-pull-btn');
    await a.page.waitForSelector('#git-pull-modal', { state: 'visible' });
    await poll(() => a.page.textContent('#git-pull-changes'), t => !!t && t.includes('references.bib') && t.includes(m1), 15000);
    expect(await a.page.textContent('#git-pull-changes')).toContain('test: ' + m1);
    expect(await a.page.isEnabled('#btn-pull-submit')).toBe(true);
    await a.page.click('#git-pull-modal button:has-text("Cancel")');
  });

  test('on opening the project, what arrived on GitHub is pulled automatically', async () => {
    const m1 = `% auto-pull-1-${stamp}`;
    await openProject(a.page);
    await poll(() => bibText(a), t => t.includes(m1), 20000);
  });

  test('news in a file you also changed: does not pull, warns; the push modal shows what goes up', async () => {
    const m2 = `% auto-pull-2-${stamp}`, mine = `% my-change-${stamp}`;
    await pushFrom(b, m2);
    await a.page.evaluate(async t => {
      const bg = (window as any).BrowserGit;
      await bg.writeFile('references.bib', (await bg.readFile('references.bib')) + '\n' + t + '\n');
    }, mine);
    await openProject(a.page);
    await a.page.waitForSelector('#gr-toast', { state: 'visible' });
    await poll(() => a.page.textContent('#gr-toast'), t => !!t && t.includes('also changed'), 20000);
    expect(await bibText(a)).not.toContain(m2);
    expect(await bibText(a)).toContain(mine);

    await a.page.evaluate(() => (window as any).openGitPushModal());
    await poll(() => a.page.textContent('#git-push-changes'), t => !!t && t.includes('references.bib') && t.includes(mine), 15000);
    expect(await a.page.isVisible('#git-push-behind')).toBe(true);
    await a.page.click('#btn-push-cancel');

    // the pull modal warns about the possible conflict
    await a.page.click('#git-pull-btn');
    await poll(() => a.page.textContent('#git-pull-warn'), t => !!t && t.includes('references.bib'), 15000);
    expect(await a.page.textContent('#git-pull-changes')).toContain(m2);
  });

  test('line merge combines disjoint edits and marks two edits to the same line', async () => {
    const result = await a.page.evaluate(() => {
      const merge = (window as any).GitReview.mergeThreeWayLines;
      return {
        separate: merge('one\ntwo\nthree', 'ONE\ntwo\nthree', 'one\ntwo\nTHREE'),
        overlap: merge('one\ntwo\nthree', 'one\nLOCAL\nthree', 'one\nREMOTE\nthree'),
        identical: merge('one\ntwo\nthree', 'one\nSAME\nthree', 'one\nSAME\nthree'),
      };
    });
    expect(result.separate).toEqual({ text: 'ONE\ntwo\nTHREE', conflicts: 0 });
    expect(result.overlap.conflicts).toBe(1);
    expect(result.overlap.text).toContain('<<<<<<< Your changes\nLOCAL\n=======\nREMOTE\n>>>>>>> Pulled changes');
    expect(result.identical).toEqual({ text: 'one\nSAME\nthree', conflicts: 0 });
  });

  test('a push in another open editor notifies this project and pulls the new file', async () => {
    const c = await newSession(), d = await newSession();
    const marker = `% peer-push-notice-${stamp}`;
    try {
      await openProject(c.page); await openProject(d.page);
      await Promise.all([c, d].map(x => poll(() => x.page.evaluate(() => (window as any).collabActive), v => v === true, 20000)));
      await c.page.evaluate(() => {
        (window as any).__peerPushReceived = false;
        window.addEventListener('collab-git-pushed', () => { (window as any).__peerPushReceived = true; }, { once: true });
      });
      await d.page.evaluate(() => {
        const original = (window as any).collabAnnounceGitPush;
        (window as any).__pushNoticeSent = false;
        (window as any).collabAnnounceGitPush = () => { (window as any).__pushNoticeSent = !!original(); return original; };
      });
      await pushFrom(d, marker);
      await poll(() => d.page.evaluate(() => (window as any).__pushNoticeSent), v => v === true, 5000);
      await poll(() => c.page.evaluate(() => (window as any).__peerPushReceived), v => v === true, 5000);
      await poll(() => bibText(c), text => text.includes(marker), 20000);
      await poll(() => c.page.textContent('#gr-toast'), text => !!text && text.includes('Updated from GitHub'), 20000);
    } finally {
      await c.context.close(); await d.context.close();
    }
  });

  test('automatic sync merges different lines and keeps same-line edits for manual resolution', async () => {
    const local = `Local title ${stamp}`;
    const remote = `Remote title ${stamp}`;
    const local2 = `Local conflict ${stamp}`;
    const remote2 = `Remote conflict ${stamp}`;
    await a.page.evaluate(() => (window as any).collabStop(true));
    await b.page.evaluate(() => (window as any).collabStop(true));
    await a.page.evaluate(async () => (window as any).BrowserGit.resetToRemote());
    await b.page.evaluate(async () => (window as any).BrowserGit.pull());
    await b.page.evaluate(async title => {
      const bg = (window as any).BrowserGit;
      const text = await bg.readFile('main.tex');
      await bg.writeFile('main.tex', text.replace('\\title{My Article on NeoLeaf}', `\\title{${title}}`));
      await bg.commit('test: remote title change');
      await bg.push();
    }, remote);
    await a.page.evaluate(title => {
      const editor = (0, eval)('editor') as any;
      editor.setValue(editor.getValue().replace('\\section{Conclusion}', `\\section{${title}}`));
    }, local);

    await a.page.evaluate(() => (window as any).performAutoSync());
    const after = await a.page.evaluate(async () => ({
      editor: (0, eval)('editor.getValue()'),
      local: await (window as any).BrowserGit.readFile('main.tex'),
      status: await (window as any).BrowserGit.status(),
      compare: await (window as any).BrowserGit.compare(),
    }));
    expect(after.editor).toContain(local);
    expect(after.local).toContain(local);
    expect(after.local).toContain(remote);
    expect(after.local).not.toContain('<<<<<<< Your changes');
    expect(after.compare.ahead).toBe(0);
    expect(after.compare.behind).toBe(0);
    await b.page.evaluate(async () => (window as any).BrowserGit.pull());

    await b.page.evaluate(async title => {
      const bg = (window as any).BrowserGit;
      const text = await bg.readFile('main.tex');
      await bg.writeFile('main.tex', text.replace(/\\title\{Remote title .*?\}/, `\\title{${title}}`));
      await bg.commit('test: remote overlapping title');
      await bg.push();
    }, remote2);
    await a.page.evaluate(title => {
      const editor = (0, eval)('editor') as any;
      editor.setValue(editor.getValue().replace(/\\title\{Remote title .*?\}/, `\\title{${title}}`));
    }, local2);
    await a.page.evaluate(() => (window as any).performAutoSync());
    const conflicted = await a.page.evaluate(async () => ({
      editor: (0, eval)('editor.getValue()'),
      local: await (window as any).BrowserGit.readFile('main.tex'),
      status: await (window as any).BrowserGit.status(),
    }));
    expect(conflicted.editor).toContain(local2);
    expect(conflicted.local).toContain(local2);
    expect(conflicted.local).toContain(remote2);
    expect(conflicted.local).toContain('<<<<<<< Your changes');
    expect(conflicted.local).toContain('>>>>>>> Pulled changes');
    expect(conflicted.status.changes.some((change: any) => change.file === 'main.tex')).toBe(true);
    expect(await a.page.evaluate(async () => (await (window as any).unresolvedGitMergeConflicts()).includes('main.tex'))).toBe(true);
  });
});

describe('Git: reset (GitHub overwrites the local copy)', () => {
  let s: Session;
  beforeAll(async () => { s = await newSession(); await openProject(s.page); });
  afterAll(async () => { await s.context.close(); });

  test('the modal lists what will be lost and the reset leaves the project equal to the remote', async () => {
    const mine = `% only-exists-locally-${Date.now()}`;
    const remoteBib = await s.page.evaluate(async () => (await (window as any).BrowserGit.readFile('references.bib')) as string);
    await s.page.evaluate(async m => {
      const bg = (window as any).BrowserGit;
      await bg.writeFile('references.bib', (await bg.readFile('references.bib')) + '\n' + m + '\n');
      await bg.commit('local-only commit'); // ahead of GitHub
      await bg.writeFile('local-notes.tex', 'local draft\n'); // new file, not on GitHub
    }, mine);

    await s.page.click('#git-reset-btn');
    await s.page.waitForSelector('#git-reset-modal', { state: 'visible' });
    await poll(() => s.page.textContent('#git-reset-changes'), t => !!t && t.includes('references.bib') && t.includes(mine) && t.includes('local-only commit'), 15000);
    expect(await s.page.textContent('#git-reset-changes')).toContain('local-notes.tex');

    const reloaded = s.page.waitForEvent('load');
    await s.page.click('#btn-reset-submit');
    await reloaded;
    await s.page.waitForSelector('.monaco-editor');
    await poll(() => s.page.evaluate(async () => {
      const bg = (window as any).BrowserGit;
      try { return !!bg && (await bg.isCloned()) ? ((await bg.readFile('references.bib')) as string) : null; } catch (_) { return null; }
    }), t => t !== null, 30000);
    const after = await s.page.evaluate(async () => {
      const bg = (window as any).BrowserGit;
      const files = (await bg.listFiles()).map((f: any) => f.path);
      const st = await bg.status();
      return { bib: (await bg.readFile('references.bib')) as string, files, dirty: st.uncommitted, cmp: await bg.compare() };
    });
    expect(after.bib).not.toContain(mine);
    expect(after.bib.trim()).toBe(remoteBib.trim());
    expect(after.files).not.toContain('local-notes.tex');
    expect(after.dirty).toBe(false);
    expect(after.cmp.ahead).toBe(0);
  });
});
