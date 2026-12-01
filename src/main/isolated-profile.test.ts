import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { requireIsolatedProfile } from './isolated-profile.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'shuzhai-isolated-profile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appData = join(root, 'appData');
  const live = join(appData, 'shuzhai');
  const legacy = join(appData, 'novel-manager');
  const isolated = join(root, 'isolated profile');
  for (const path of [live, legacy, isolated]) mkdirSync(path, { recursive: true });
  return { root, appData, live, legacy, isolated };
}

test('隔离档案路径必须显式指定且已存在，正常路径支持目录名中的空格', (t) => {
  const { root, appData, isolated } = fixture(t);
  const plainFile = join(root, 'file');
  writeFileSync(plainFile, 'fixture');
  for (const invalid of [undefined, '', 'relative', ` ${isolated} `, join(root, 'missing'), plainFile]) {
    assert.throws(() => requireIsolatedProfile(invalid, appData), /隔离档案/);
  }
  assert.equal(requireIsolatedProfile(isolated, appData), realpathSync.native(isolated));
});

test('真实档案、新旧档案的父子目录及经上级目录别名指向真实档案均拒绝', (t) => {
  const { root, appData, live, legacy } = fixture(t);
  const alias = join(root, 'alias');
  const nested = join(live, 'child');
  mkdirSync(nested);
  symlinkSync(appData, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const invalid of [live, legacy, appData, nested, join(alias, 'shuzhai')]) {
    assert.throws(() => requireIsolatedProfile(invalid, appData), /真实书库/);
  }
});

test('隔离档案中的数据库及侧车不能借链接指回其他档案', (t) => {
  const { appData, live, isolated } = fixture(t);
  const source = join(live, 'library.db');
  writeFileSync(source, 'keep');
  for (const name of ['library.db', 'library.db-wal', 'library.db-shm', 'library.db-journal']) {
    const target = join(isolated, name);
    linkSync(source, target);
    assert.throws(() => requireIsolatedProfile(isolated, appData), /普通文件/);
    rmSync(target);
  }
  assert.equal(readFileSync(source, 'utf8'), 'keep');
});
