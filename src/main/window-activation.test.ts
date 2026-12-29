import { test } from 'node:test';
import assert from 'node:assert/strict';
import { revealWindow, toggleWindow, windowShortcut } from './window-activation.ts';

const newWindow = ({ minimized = false, visible = true, destroyed = false } = {}) => {
  const calls: string[] = [];
  const win = {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isVisible: () => visible,
    restore: () => { calls.push('restore'); },
    show: () => { calls.push('show'); },
    hide: () => { calls.push('hide'); },
    focus: () => { calls.push('focus'); },
  };
  return { win, calls };
};

test('relaunch reveals a window hidden by the boss key before focusing it', () => {
  const { win, calls } = newWindow({ visible: false });
  revealWindow(win);
  assert.deepEqual(calls, ['show', 'focus']);
});

test('relaunch restores a minimized window and ignores a destroyed window', () => {
  const minimized = newWindow({ minimized: true });
  revealWindow(minimized.win);
  assert.deepEqual(minimized.calls, ['restore', 'focus']);
  const destroyed = newWindow({ destroyed: true });
  revealWindow(destroyed.win);
  assert.deepEqual(destroyed.calls, []);
});

test('boss key hides the visible window but restores it when minimized', () => {
  const visible = newWindow();
  toggleWindow(visible.win);
  assert.deepEqual(visible.calls, ['hide']);
  const minimized = newWindow({ minimized: true });
  toggleWindow(minimized.win);
  assert.deepEqual(minimized.calls, ['restore', 'focus']);
});

test('a conflicting or invalid accelerator leaves both the saved and registered keys unchanged', () => {
  const registered = new Set<string>();
  let saved: string | undefined;
  const apply = windowShortcut({
    register: (key) => {
      if (key === 'invalid') throw new Error('invalid accelerator');
      if (key === 'Alt+F4') return false;
      registered.add(key);
      return true;
    },
    unregister: (key) => { registered.delete(key); },
  }, () => {});
  const set = (key: string) => apply(key, () => { saved = key; });
  assert.deepEqual(set('Ctrl+H'), { ok: true, bossKey: 'Ctrl+H' });
  assert.deepEqual(set('Alt+F4'), { ok: false, bossKey: 'Ctrl+H' });
  assert.deepEqual(set('invalid'), { ok: false, bossKey: 'Ctrl+H' });
  assert.deepEqual([...registered], ['Ctrl+H']);
  assert.equal(saved, 'Ctrl+H');
  assert.throws(() => apply('Ctrl+J', () => { throw new Error('database closed'); }), /database closed/);
  assert.deepEqual([...registered], ['Ctrl+H']);
  assert.equal(saved, 'Ctrl+H');
  assert.deepEqual(set('Ctrl+J'), { ok: true, bossKey: 'Ctrl+J' });
  assert.deepEqual([...registered], ['Ctrl+J']);
  assert.equal(saved, 'Ctrl+J');
});
