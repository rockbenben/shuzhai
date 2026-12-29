// 实际自动滚动到段间空白后暂停，核对段间、块间和章间的视口与存档。
import assert from 'node:assert/strict';
import { rpc } from './cdp.mjs';
import { long, short, mode, seekChapter, until, ev, wait, close, reload, original, button, open, exit, saved } from './reader-session.mjs';

try {
  for (const [offset, mode] of [[13684,'flow'],[78700,'scroll'],[0,'flow']]) {
    await ev(`localStorage.setItem('novel.read-settings',JSON.stringify({mode:'${mode}',autoScroll:10}))`);
    await rpc('reading.save',{bookId:long.id,chapterIdx:0,charOffset:offset});
    await reload();
    await open(long);
    const target = offset ? `document.querySelector('p[data-offset="${offset}"]')`
      : "document.querySelector('.reader-block p:last-child')";
    await wait(850);
    await ev(`(() => {
      const b = document.querySelector('.reader-body');
      b.scrollTop += ${target}.getBoundingClientRect().bottom - b.getBoundingClientRect().top - b.clientTop - 15;
    })()`);
    await button('.reader-tools button','自动滚');
    const pos = await ev(`new Promise(resolve => {
      const box = document.querySelector('.reader-body'), p = ${target}, next = p.nextElementSibling || p.parentElement.nextElementSibling.firstElementChild;
      const edge = box.getBoundingClientRect().top + box.clientTop;
      const start = performance.now();
      requestAnimationFrame(function step() {
        const bottom = p.getBoundingClientRect().bottom - edge;
        if (bottom > -1 && performance.now()-start < 6000) return requestAnimationFrame(step);
        document.querySelector('.scroll-dock .primary').click();
        resolve({bottom, nextTop:next.getBoundingClientRect().top-edge, nextOffset:Number(next.dataset.offset)});
      });
    })`);
    await wait(950);
    const db = await saved(long);
    console.log({offset, ...pos, db});
    assert.ok(pos.bottom <= 0 && pos.nextTop > 4, '视口顶边应位于两段之间');
    assert.deepEqual(db,[0,pos.nextOffset]);
    await exit();
    await open(long);
    await wait(500);
    assert.ok(await ev(`Math.abs(document.querySelector('p[data-offset="${pos.nextOffset}"]').getBoundingClientRect().top-document.querySelector('.reader-body').getBoundingClientRect().top)<15`));
    await exit();
  }
  await ev("localStorage.setItem('novel.read-settings',JSON.stringify({mode:'flow',autoScroll:14}))");
  await rpc('reading.save',{bookId:short.id,chapterIdx:19,charOffset:0});
  await reload();
  await open(short);
  // 最后一段仍露出少量文字时保留本章，完全滚出后才前进到下一章标题。
  const last = `document.querySelector('article[data-chapter="19"] .reader-block:last-child p:last-child')`;
  const title = `document.querySelector('article[data-chapter="20"] h2')`;
  await ev(`(() => {
    const box=document.querySelector('.reader-body');
    box.scrollTop += ${last}.getBoundingClientRect().bottom-box.getBoundingClientRect().top-box.clientTop-6;
  })()`);
  await until(`!!${title}`, '加载后一章');
  await wait(1000);
  const edge = `document.querySelector('.reader-body').getBoundingClientRect().top`;
  const bottom = `${last}.getBoundingClientRect().bottom-(${edge})`;
  assert.ok(await ev(`${bottom}>0`));
  assert.deepEqual(await saved(short),[19,await ev(`Number(${last}.dataset.offset)`)]);
  await button('.reader-tools button','自动滚');
  await until(`${bottom}<=-24`, '滚过末段');
  await button('.scroll-dock button','暂停');
  await button('.scroll-dock button','收起');
  await wait(950);
  const atTitle = async label => {
    const db = await saved(short);
    const top = await ev(`${title}.getBoundingClientRect().top-(${edge})`);
    console.log({label,db,top});
    assert.deepEqual(db,[20,0]);
    assert.equal(await ev("document.querySelector('.foot-range').value"), "20");
    assert.ok(await ev(`${title}.getBoundingClientRect().bottom > (${edge}) && ${title}.getBoundingClientRect().top < document.querySelector('.reader-body').getBoundingClientRect().bottom`));
    return top;
  };
  assert.ok(await ev(`${bottom} <= -24`));
  const pausedTop = await atTitle('章间暂停');
  await seekChapter(21);
  assert.deepEqual(await saved(short),[21,0]);
  await button('.foot-return','返回原处');
  await wait(1100);
  assert.ok(Math.abs(await atTitle('切章返回') - pausedTop) <= 1);
  await mode('左右翻');
  await atTitle('章间分页');
  await mode('无限下滑');
  await atTitle('切回滚动');
  await exit();
  await open(short);
  await atTitle('章间重开');
  await exit();
  // 章末复位时，目标段能滚到顶边所需的空间，要等下一章挂载后才有。
  await rpc('reading.save',{bookId:short.id,chapterIdx:29,charOffset:657});
  await reload();
  await open(short);
  const tailTop = async label => {
    await until(`!!document.querySelector('article[data-chapter="30"]')`, '接上后一章');
    await wait(750);
    const top=await ev(`document.querySelector('article[data-chapter="29"] p[data-offset="657"]').getBoundingClientRect().top
      -document.querySelector('.reader-body').getBoundingClientRect().top`);
    console.log({label,top,db:await saved(short)});
    assert.deepEqual(await saved(short),[29,657]);
    assert.ok(Math.abs(top-8)<=1, '末段应回到读区顶部');
  };
  await tailTop('章末重开');
  await mode('左右翻');
  await mode('无限下滑');
  await tailTop('章末分页往返');
  await exit();
} finally {
  await ev(original===null?"localStorage.removeItem('novel.read-settings')":
    `localStorage.setItem('novel.read-settings',${JSON.stringify(original)})`);
  await reload();
  close();
}
