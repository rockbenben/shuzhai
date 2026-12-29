import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeScrollClock } from './scroll-clock.ts';

test('桌面等待期间的稀疏帧不累计滚动时间，恢复后只走正常一帧', () => {
  const seconds = makeScrollClock(0);
  let t = 0;
  for (const gap of [990, 10, 990, 20, 990, 10, 3000, 10, 3010, 10, 3000, 10, 3010]) {
    assert.equal(seconds(t += gap), 0);
  }
  for (let i = 0; i < 20; i++) assert.equal(seconds(t += 10), 0);
  assert.equal(seconds(t + 10), 0.01);
});

test('正常滚动不延迟，短时掉帧限制步长，恢复期间再次停顿重新计时', () => {
  const seconds = makeScrollClock(10);
  assert.equal(seconds(9), 0);
  assert.equal(seconds(20), 0.01);
  assert.equal(seconds(130), 0.064);
  assert.equal(seconds(630), 0);
  assert.equal(seconds(720), 0);
  assert.equal(seconds(1220), 0);
  assert.equal(seconds(1310), 0);
  assert.equal(seconds(1400), 0);
  assert.equal(seconds(1430), 0.01);
});

test('桌面等待中的短暂恢复或单个迟到回调都不能恢复滚动', () => {
  let stalls = 0;
  const seconds = makeScrollClock(0, () => { stalls++; });
  let t = 0;
  for (const gap of [990, 10, 990, 120, 990, 10, 3000, 120, 1710]) {
    assert.equal(seconds(t += gap), 0);
  }
  for (let i = 0; i < 13; i++) assert.equal(seconds(t += 10), 0);
  assert.equal(seconds(t += 990), 0);
  assert.equal(seconds(t += 250), 0);
  assert.equal(seconds(t += 10), 0);
  assert.equal(seconds(t += 10), 0.01);
  assert.equal(stalls, 6);
});
