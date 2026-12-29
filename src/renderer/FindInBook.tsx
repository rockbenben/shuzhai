import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface Hit {
  chapterIdx: number;
  chapterTitle: string;
  /** 上下文片段，命中词用 【】 包起来（格式见 `core/snippet.ts`） */
  snippet: string;
  /**
   * 这是**本节**（txt 的一章 / PDF 的一页 / EPUB 的一节）里的第几处，从 1 起。
   * 正本是 `core/search.ts` 的 `SearchHit.ordinal`，理由写在那儿。
   *
   * ⚠️ **可选。** 全库那一档（FTS5 的 `snippet()`）给不出位置；PDF / EPUB 的
   * 搜法在渲染进程里，得自己数。给不出就照老样子落到节首。
   */
  ordinal?: number;
}

interface Props {
  /**
   * **怎么搜由调用方给。**
   *
   * ⚠️ 这一层原来写死了 `rpc('search.inBook')`，而那条路只有纯文本书走得通
   * （它靠章节表和字节偏移）。PDF / EPUB 的正文**只有渲染进程拿得到**
   * （pdf.js 的文字层、epub.js 加载的那一节），根本没法走 rpc。
   *
   * 于是外壳共用、搜法分岔——判据和 `highlight-view.ts` 的 `画布` 是同一条：
   * 界面（输入、回车、命中列表、`【】` 高亮、跳转）三种格式一个字都不用改。
   */
  搜: (query: string) => Promise<Hit[]>;
  /**
   * 跳到这一处。**连着「搜的是哪个词」一起给**——落点那边要在已经画出来的
   * 正文里数出第 `ordinal` 处（见 `highlight-view.ts` 的 `找第几处`），
   * 而那个词只有这一层知道。
   */
  onJump: (hit: Hit, 词: string, first: boolean) => void;
  onReturn?: () => void;
  onClose: () => void;
  /**
   * 这一层的根元素。**为的是关掉之后把焦点还给开它那颗键**——
   * 另外几层靠 `useAnchored` 顺带拿到了这条，这一层不贴着键开，
   * 于是实测关掉后焦点掉在 `BODY`：键盘用户再按 Tab 是从页面最开头重新走。
   */
  层Ref?: React.RefObject<HTMLDivElement | null>;
  /**
   * 结果封顶在多少处。
   *
   * ⚠️ **给了就一定要说出来。** 这个仓库那条老规矩：**悄悄截断，
   * 读起来就是「一共就这么多」**——用户会以为这本书里只有这几处，
   * 然后停止翻找。查看器那半逐页解析 PDF，不封顶会等好几秒。
   */
  上限?: number;
}

/**
 * 书内搜索（spec §6）。**不依赖全文索引**——只有一本书，逐章逐页读就够快，
 * 而且没建索引的人也能用。
 */
export function FindInBook({ 搜, onJump, onReturn, onClose, 上限, 层Ref }: Props) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  /**
   * **请求的「第几代」。**晚回来的那一代不许盖掉新的。
   *
   * ⚠️ 书内搜索是**逐章读**的——大书上一次要几秒到十几秒。于是连按两次回车：
   * 第二次的结果先回来，**第一次的晚回来把它盖掉** → 屏幕上是旧词的结果，
   * 而输入框里是新词。点一条时按**当前输入框**的词去数旧词的第几处 → 落点错的。
   *
   * 判据同 `App.tsx` 的 `refresh`（那边叫 `gen`）和 `SearchPanel`：**后发的那次算数。**
   */
  const 代 = useRef(0);
  /**
   * 命中的是**哪个词**。结果和词必须成对——
   * 拿当前输入框里的词去数上一轮的结果，落点位置就是错的。
   */
  const [结果的词, set结果的词] = useState('');

  const [selected, select] = useState(-1);
  const [compact, collapse] = useState(false);
  const [error, setError] = useState('');
  const jumped = useRef(false);
  const current = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);

  // 和目录左右对称。宽窗优先用工具栏外的余白，窄窗交给底部布局。
  useLayoutEffect(() => {
    const panel = 层Ref?.current;
    const tools = panel?.closest('.reader')?.querySelector<HTMLElement>('.reader-tools');
    if (!panel || !tools) return;
    const align = () => {
      const box = tools.getBoundingClientRect();
      const outside = window.innerWidth - box.right - panel.offsetWidth - 12;
      panel.style.right = box.width && getComputedStyle(tools).position === 'absolute'
        ? `${outside >= 12 ? outside : window.innerWidth - box.left + 12}px` : '';
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(panel);
    window.addEventListener('resize', align);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', align);
    };
  }, [层Ref]);

  useEffect(() => {
    if (compact) bar.current?.focus({ preventScroll: true });
    else {
      input.current?.focus();
      current.current?.scrollIntoView({ block: 'center' });
    }
  }, [compact]);

  const jump = (index: number) => {
    if (!hits?.length || busy) return;
    const i = (index + hits.length) % hits.length;
    onJump(hits[i], 结果的词, !jumped.current);
    jumped.current = true;
    select(i);
    collapse(true);
  };


  const search = async () => {
    const 词 = q.trim();
    if (!词) return;
    const 我的 = ++代.current;
    setError('');
    setBusy(true);
    setHits(null);
    select(-1);
    try {
      const r = await 搜(词);
      if (代.current !== 我的) return;   // 晚回来的那一轮，不许盖掉新的
      setHits(r);
      set结果的词(词);
    } catch (e) {
      if (代.current === 我的) setError(e instanceof Error ? e.message : '搜索失败，请重试');
    } finally {
      if (代.current === 我的) setBusy(false);
    }
  };


  const count = hits?.length ?? 0;
  const capped = 上限 && count >= 上限;
  const step = (back: boolean) => jump(selected < 0 ? (back ? count - 1 : 0) : selected + (back ? -1 : 1));
  const close = <button className="quiet mini" onClick={onClose} aria-label="收起书内搜索">收起</button>;
  const back = jumped.current && onReturn && (
    <button className="quiet mini find-return" onClick={() => { onReturn(); onClose(); }}>返回原处</button>
  );
  return (
    <div className={compact ? 'reader-pop find-panel find-compact' : 'reader-pop find-panel'}
      aria-label="书内搜索" ref={层Ref} onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'F3' || (e.key === 'Enter' && e.target === bar.current)) {
          e.preventDefault();
          step(e.shiftKey);
        }
      }}>
      {compact ? (
        <div className="find-nav" ref={bar} tabIndex={-1}>
          <button className="quiet mini find-expand" title={结果的词} onClick={() => collapse(false)}>结果</button>
          <button className="quiet mini" title="上一处 (Shift + F3)" onClick={() => step(true)}>上一处</button>
          <span role="status" className="find-count">{selected + 1} / {count}{capped ? '+' : ''}</span>
          <button className="quiet mini" title="下一处 (F3)" onClick={() => step(false)}>下一处</button>
          {back}
          {close}
        </div>
      ) : <>
        <div className="find-head">
          <div className="find-nav">
            <input ref={input} className="search-box find-input" value={q}
              aria-label="书内关键词" placeholder="在这本书里搜索"
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key !== 'Enter') return;
                e.preventDefault();
                if (count && q.trim() === 结果的词) step(e.shiftKey);
                else void search();
              }} />
            <button className="primary mini" onClick={() => void search()} disabled={busy || !q.trim()}>
              {busy ? '搜索中…' : '搜索'}
            </button>
            {close}
          </div>
          <div className="find-nav find-status" role="status">
            <span className="muted">{error || (busy ? '正在查找…' : !hits ? '' : !count ? '没有找到'
              : capped ? `只列了前 ${count} 处` : `命中 ${count} 处`)}</span>
            {selected >= 0 && <button className="quiet mini" onClick={() => collapse(true)}>继续查看</button>}
            {back}
          </div>
        </div>
        {!!count && <div className="find-body">
          {hits?.map((h, i) => {
            const token = '【' + 结果的词 + '】';
            const at = h.snippet.indexOf(token);
            return (
              <button key={i} ref={selected === i ? current : undefined} aria-current={selected === i}
                className="find-hit find-hit-card" onClick={() => jump(i)}>
                <div className="muted find-hit-chap"><span>{h.chapterTitle}</span><span>{i + 1}</span></div>
                <div className="find-hit-snippet">{at < 0 ? h.snippet : <>
                  {h.snippet.slice(0, at)}<mark>{结果的词}</mark>{h.snippet.slice(at + token.length)}
                </>}</div>
              </button>
            );
          })}
        </div>}
      </>}
    </div>
  );
}
