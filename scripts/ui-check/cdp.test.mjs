import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { cdpPort, sameBuildFile } from './cdp.mjs';

const current = pathToFileURL(join(process.cwd(), 'ADMINI~1', '测试 空格', 'dist', 'index.html')).href;
test('accepts identical build path with literal or percent-encoded tilde', () => {
  assert.equal(sameBuildFile(current.replaceAll('%7E', '~'), current), true);
  assert.equal(sameBuildFile(current.replaceAll('%7E', '%7e'), current), true);
});
test('rejects different checkout, a different file, query/hash or non-file navigation', () => {
  for (const actual of [
    current.replace(/ADMINI(?:%7E|~)1/i, 'OTHER'), current.replace('index.html', 'other.html'),
    current + '?test=1', current + '#debug', 'http://localhost/index.html', 'not a URL'
  ]) assert.equal(sameBuildFile(actual, current), false, actual);
});
test('permits an explicitly isolated valid CDP port and rejects invalid values', () => {
  assert.equal(cdpPort(''), 9876);
  assert.equal(cdpPort('41237'), 41237);
  for (const value of ['0', '65536', '-1', '2.5', 'abc']) assert.throws(() => cdpPort(value));
});
