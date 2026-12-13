import { afterAll, describe, expect, test } from 'bun:test';
import { newSession, openProject, type Session } from '../helpers';

const doc = (body: string, preamble = '\\usepackage[english]{babel}\n') =>
  `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}\n`;

async function markers(session: Session) {
  return session.page.evaluate(() => {
    const model = (globalThis as any).eval('editor.getModel()');
    return (window as any).monaco.editor.getModelMarkers({ owner: 'grammarcheck' }).map((marker: any) => ({
      text: model.getValueInRange(marker), source: marker.source, message: marker.message
    }));
  });
}

async function waitForFindings(session: Session, timeoutMs = 90000) {
  await session.page.waitForFunction(() => {
    const model = (globalThis as any).eval('editor.getModel()');
    return !!model && (window as any).monaco.editor.getModelMarkers({ owner: 'grammarcheck', resource: model.uri }).length > 0;
  }, null, { timeout: timeoutMs });
}

describe('Grammar check with Harper (English and Portuguese)', () => {
  let session: Session | undefined;
  afterAll(async () => { await session?.context.close(); });

  test('checks English prose locally and marks a grammar finding', async () => {
    session = await newSession();
    await openProject(session.page);
    await session.page.waitForFunction(() => !!(window as any).GrammarCheck && !!(window as any).SpellCheck);
    await session.page.evaluate(text => (globalThis as any).eval(`editor.setValue(${JSON.stringify(text)})`), doc('This is an test.'));
    await waitForFindings(session);
    const found = await markers(session);
    expect(found).toEqual([{ text: 'an', source: 'Harper', message: expect.stringContaining('Harper:') }]);
  }, 120000);

  test('ignores LaTeX comments, citations, math and code environments', async () => {
    const text = doc('This is an test. % This is an test.\n$This is an test.$ \\cite{This is an test.}\n\\begin{verbatim}\nThis is an test.\n\\end{verbatim}');
    await session!.page.evaluate(value => (globalThis as any).eval(`editor.setValue(${JSON.stringify(value)})`), text);
    await waitForFindings(session!);
    const found = await markers(session!);
    expect(found.map(item => item.text)).toEqual(['an']);
  }, 120000);

  test('does not load Harper for documents in other languages', async () => {
    const before = await session!.page.evaluate(() => (window as any).GrammarCheck.getState().checkCount);
    const text = doc('Esta frase está correta em espanhol pero no.', '\\usepackage[spanish]{babel}\n');
    await session!.page.evaluate(value => (globalThis as any).eval(`editor.setValue(${JSON.stringify(value)})`), text);
    await session!.page.evaluate(() => (window as any).GrammarCheck.checkNow());
    await session!.page.waitForTimeout(300);
    expect(await session!.page.evaluate(() => (window as any).GrammarCheck.getState().checkCount)).toBe(before);
    expect(await markers(session!)).toEqual([]);
  }, 120000);

  test('checks Portuguese prose with the imported rules', async () => {
    const text = doc('Em case de incêndio, use a saída.', '\\usepackage[brazil]{babel}\n');
    await session!.page.evaluate(value => (globalThis as any).eval(`editor.setValue(${JSON.stringify(value)})`), text);
    await session!.page.evaluate(() => (window as any).GrammarCheck.checkNow());
    await waitForFindings(session!);
    const found = await markers(session!);
    expect(found.map(item => item.text)).toContain('case');
    expect(found.every(item => item.source === 'Harper')).toBe(true);
  }, 120000);
});
