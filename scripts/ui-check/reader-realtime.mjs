// 三小时实时测试，不改时钟，不强制 GC。只用 make-testlib 的两本样本，写入它们的阅读进度。
import assert from 'node:assert/strict';
import { rpc } from './cdp.mjs';
import { long, short, ev, wait, send, close, reload, until, original, button, mode, open, exit, saved, seekChapter } from './reader-session.mjs';

const emulateFocus = !process.argv.includes('--native-focus');
let start = Date.now();
const elapsed = () => Math.round((Date.now() - start) / 1000);
let alerts = 0;
const report = data => {
  if (data.alert || data.visible === false || data.same === false) alerts++;
  console.log(JSON.stringify({ utc: new Date().toISOString(), seconds: elapsed(), ...data }));
};
async function play() {
  if (!await ev("!!document.querySelector('.scroll-dock')")) await button('.reader-tools button','自动滚');
  if (await ev("document.querySelector('.scroll-controls .primary')?.textContent==='开始'")) await button('.scroll-dock button','开始');
  await until("document.querySelector('.scroll-controls .primary')?.textContent==='暂停'",'启动滚动');
}
async function pause() {
  await button('.scroll-dock button','暂停');
  await button('.scroll-dock button','收起');
  await wait(900);
}
async function sample(book, minute) {
  const state = await ev(`(() => {
    const box = document.querySelector('.reader-body');
    const f = window.readFrames;
    const collapsed = box.matches('.page-mode') ? 0 :
      [...box.querySelectorAll('.reader-block')].filter(b => b.offsetHeight === 0).length;
    const result = {...f, focusEmulated:${emulateFocus}, hidden:document.hidden, focused:document.hasFocus(), collapsed, y: Math.round(box.scrollTop), height: box.scrollHeight, chapter:Number(document.querySelector('.foot-range').value),
      loaded:box.querySelectorAll('p[data-offset]').length, mode:box.className, playing:document.querySelector('.scroll-controls .primary')?.textContent==='暂停'};
    for (const key in f) f[key] = key === 'gaps' ? [] : 0;
    return result;
  })()`);
  assert.ok(typeof state === 'object');
  const { usedSize } = (await send('Runtime.getHeapUsage')).result;
  const { nodes, jsEventListeners } = (await send('Memory.getDOMCounters')).result;
  const pos = await saved(book);
  report({ minute, book:book.id, ...state, pos, heapMiB:+(usedSize/1048576).toFixed(2), nodes, jsEventListeners });
  return {...state, pos};
}
async function visible(book, label, pos) {
  const db = await saved(book);
  // 查询子段落之前先量外框，避免读布局时把塌陷的块重新撑开。
  const check = await ev(`(() => {
    const b=document.querySelector('.reader-body'), r=b.getBoundingClientRect();
    if (!b.matches('.page-mode') && [...b.querySelectorAll('.reader-block')].some(el=>!el.offsetHeight)) return false;
    const a=b.querySelector('article[data-chapter="${pos[0]}"]');
    const p=${pos[1]}===0 ? a?.querySelector('h2') : a?.querySelector('p[data-offset="${pos[1]}"]');
    if (!p) return {visible:false, missing:true};
    const visible=[...p.getClientRects()].some(c=>c.bottom>r.top+b.clientTop && c.top<r.bottom && c.right>r.left && c.left<r.right);
    const next=p.nextElementSibling || p.closest('.reader-block')?.nextElementSibling?.firstElementChild || a.nextElementSibling?.querySelector('h2');
    const top = p.getBoundingClientRect().top-r.top-b.clientTop;
    const canAlign = b.matches('.flow-mode') && b.scrollHeight-b.clientHeight-b.scrollTop >= top;
    return {visible, top, canAlign, bottom:p.getBoundingClientRect().bottom-r.top-b.clientTop,
      nextTop:next ? next.getBoundingClientRect().top-r.top-b.clientTop : null};
  })()`);
  const same = db[0] === pos[0] && db[1] === pos[1];
  report({ label, pos, db, ...(check || {visible:false, collapsed:true}), same });
  if (pos[1] && check?.canAlign && ['滚动','重开'].includes(label) && Math.abs(check.top-8)>1) {
    report({alert:'复位段落未对齐', label, pos, top:check.top});
  }
}
try {
  await send('Emulation.setFocusEmulationEnabled', {enabled:emulateFocus});
  await ev("localStorage.setItem('novel.read-settings',JSON.stringify({mode:'flow',autoScroll:24}))");
  for (const book of [long,short]) await rpc('reading.save',{bookId:book.id,chapterIdx:0,charOffset:0});
  await reload();
  let book = long;
  await open(book);
  await ev(`(() => {
    const f=window.readFrames={visibilityEvents:0,frames:0,max:0,over50:0,over100:0,over500:0,tasks:0,longestTask:0,maxTimerDelay:0,maxCallbackGap:0,gaps:[]};
    document.addEventListener('visibilitychange', () => f.visibilityEvents++);
    new PerformanceObserver(list => {
      for (const item of list.getEntries()) {
        f.tasks++;
        f.longestTask = Math.max(f.longestTask, item.duration);
      }
    }).observe({type:'longtask'});
    let last=performance.now(), callback=last, tick=last;
    setInterval(() => {
      const now=performance.now();
      f.maxTimerDelay=Math.max(f.maxTimerDelay,Math.round(now-tick-100));
      tick=now;
    },100);
    requestAnimationFrame(function frame(t) {
      const now=performance.now(), dt=Math.round(t-last), gap=Math.round(now-callback);
      if(dt>500 || gap>500) f.gaps.push({
        at:Date.now(), frameMs:dt, callbackMs:gap, dispatchMs:Math.round(now-t),
        sinceTickMs:Math.round(now-tick), hidden:document.hidden, focused:document.hasFocus()
      });
      f.maxCallbackGap=Math.max(f.maxCallbackGap,gap);
      last=t;callback=now;f.frames++;
      f.max=Math.max(f.max,dt);
      if(dt>50) f.over50++;
      if(dt>100) f.over100++;
      if(dt>500) f.over500++;
      requestAnimationFrame(frame);
    });
  })()`);
  await play();
  start=Date.now();
  await sample(book,0);
  await wait(5000);
  const initial=await sample(book,0.083);
  assert.ok(initial.y>40 && initial.frames>30, '后台未产生足够滚动');
  let prev=initial;
  for(let minute=1;minute<=180;minute++) {
    await wait(Math.max(0,start+minute*60000-Date.now()));
    const s=await sample(book,minute);
    if(!s.playing || !s.frames || (prev && s.chapter===prev.chapter && s.y===prev.y)) report({alert:'滚动没有前进',minute});
    if(s.hidden || s.visibilityEvents) report({alert:'窗口可见性变化',minute});
    if(s.collapsed) report({alert:'正文块高度归零',minute});
    prev=s;
    if(minute%15!==0) continue;
    await pause();
    const pos=await saved(book);
    await visible(book,'暂停',pos);
    if([30,60,90,150].includes(minute)) {
      const last = await ev("Number(document.querySelector('.foot-range').max)");
      const to = pos[0] < last ? pos[0]+1 : pos[0]-1;
      await seekChapter(to);
      await visible(book,'切章',[to,0]);
      await button('.foot-return','返回原处');
      await wait(1100);
      await visible(book,'切章返回',pos);
    }
    if(minute===180) {
      await exit();
      report({label:'退出',pos,db:await saved(book)});
      await open(book);
      await visible(book,'重开',pos);
      await mode('左右翻');
      await visible(book,'重开后分页',pos);
      await mode('按章');
      await visible(book,'重开后滚动',pos);
      break;
    }
    if(minute===120) {
      await exit();
      book=short;
      await ev("localStorage.setItem('novel.read-settings',JSON.stringify({mode:'flow',autoScroll:14}))");
      await open(book);
    } else {
      await mode('左右翻');
      await visible(book,'分页',pos);
      await mode(minute===15 || minute===45 || minute===60 ? '按章':'无限下滑');
      await visible(book,'滚动',pos);
      if(minute%60===0) {
        await exit();await open(book);await visible(book,'重开',pos);
      }
    }
    await play();
    prev=null;
  }
  report({complete:true, alerts});
  if (alerts) process.exitCode = 1;
} finally {
  await ev(original===null?"localStorage.removeItem('novel.read-settings')":
    `localStorage.setItem('novel.read-settings',${JSON.stringify(original)})`);
  await reload();
  close();
}
