// 独立回归夹具。按真实时间间歇放行帧回调，模拟桌面等待中夹杂的短帧，不改变时钟。
import assert from 'node:assert/strict';
import { rpc } from './cdp.mjs';
import { long, ev, wait, close, reload, original, button, open, exit, saved, send } from './reader-session.mjs';

try {
  await send('Emulation.setFocusEmulationEnabled', {enabled:false});
  await ev("localStorage.setItem('novel.read-settings',JSON.stringify({mode:'flow',autoScroll:150}))");
  await rpc('reading.save',{bookId:long.id,chapterIdx:0,charOffset:13684});
  await reload();
  await open(long);
  await ev(`(() => {
    const raw = window.requestAnimationFrame.bind(window);
    const box = document.querySelector('.reader-body');
    const start = performance.now();
    const schedule = [1000,2000,3000,4000,5000,6000,7000,10000,13000,15757];
    const samples = [];
    let gate = 0;
    window.requestAnimationFrame = callback => raw(function pump(t) {
      if (gate && t < gate) return raw(pump);
      callback(t);
    });
    window.probe = {samples};
    raw(function measure(t) {
      if (!gate && t-start < 1300) return raw(measure);
      if (!gate) {
        window.probe.origin = t;
        samples.push(box.scrollTop);
        gate = t + schedule.shift();
        return raw(measure);
      } else if (t < gate) return raw(measure);
      // 交替放行两个短帧和约 120ms 的连续帧，覆盖真实等待里的短暂恢复。
      const until = t + (schedule.length % 2 ? 120 : 0);
      raw(() => raw(function check(now) {
        if (now < until) return raw(check);
        samples.push(box.scrollTop);
        if (schedule.length) {
          gate = window.probe.origin + schedule.shift();
          raw(measure);
        } else {
          gate = 0;
          window.requestAnimationFrame = raw;
          window.probe.done = performance.now();
        }
      }));
    });
  })()`);
  await button('.reader-tools button','自动滚');
  await wait(4000);
  const before = await saved(long);
  await wait(10000);
  const during = await saved(long);
  for (let n = 0; n < 60 && !await ev('!!window.probe.done'); n++) await wait(250);
  const probe = await ev('window.probe');
  assert.ok(probe.done && probe.done-probe.origin >= 15700);
  await wait(650);
  await button('.scroll-dock button','暂停');
  const resumed = await ev("document.querySelector('.reader-body').scrollTop");
  console.log({ samples:probe.samples, duration:probe.done-probe.origin, before, during, resumed });
  assert.ok(Math.max(...probe.samples)-Math.min(...probe.samples) <= 1, '等待期间不应推进正文');
  assert.deepEqual(during, before, '等待期间存档应保持不变');
  assert.ok(resumed > probe.samples.at(-1)+20, '恢复出帧后应自动继续');
  await exit();
} finally {
  await ev(original===null?"localStorage.removeItem('novel.read-settings')":
    `localStorage.setItem('novel.read-settings',${JSON.stringify(original)})`);
  await reload();
  close();
}
