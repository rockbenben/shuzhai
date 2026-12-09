import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_UA, imageHeaders } from './user-agent.ts';

test('抓取用 UA 是普通 Chrome：不带 Electron、不带应用名', () => {
  // Electron 默认 UA 里有两处自报家门，起点 probe.js 就看这个
  assert.doesNotMatch(BROWSER_UA, /Electron/i);
  assert.doesNotMatch(BROWSER_UA, /shuzhai/i);
  assert.match(BROWSER_UA, /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\)/);
  assert.match(BROWSER_UA, /Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/);
});

test('封面请求头带 UA；给了页面地址才带 Referer', () => {
  const plain = imageHeaders();
  assert.equal(plain['user-agent'], BROWSER_UA);
  assert.match(plain.accept, /image\//);
  assert.equal(plain.referer, undefined, '没有来源页就别造一个假的');

  const refered = imageHeaders('https://book.douban.com/');
  assert.equal(refered.referer, 'https://book.douban.com/');
});
