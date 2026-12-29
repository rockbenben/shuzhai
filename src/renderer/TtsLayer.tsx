import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ICO } from './icons.tsx';
import { TtsPanel } from './TtsPanel.tsx';
import type { ReadSettings } from './settings.ts';
import type { useTts } from './useTts.ts';

type Tts = ReturnType<typeof useTts>;

/**
 * 定时关闭的那点状态。
 *
 * **单独抽成 hook，不塞进 `TtsLayer`**：`睡到 === 'chapter'`（这一章念完就停）
 * 要在**一章念完的那一刻**被问到，而那个判断在两个阅读界面里各不相同
 * （txt 是「有没有下一章」，查看器是「有没有下一节 / 下一页」）。
 * 于是状态在父组件、界面在 `TtsLayer`，中间靠 `睡到Ref` 传话——
 * 用 ref 是因为那个回调挂在 `useTts` 里，拿到的会是建立那一刻的闭包值。
 */
export function useSleepTimer() {
  const [睡到, set睡到] = useState<number | 'chapter' | null>(null);
  const [定时分钟, set定时分钟] = useState<number | null>(null);
  const [自定义, set自定义] = useState('20');
  /**
   * 「还有几分钟」要自己走一下才更新。**半分钟一跳就够**——
   * 这一行的用处是「大概还剩多久」，不是秒表；跳太勤白白重渲染整个阅读器。
   */
  const [现在, set现在] = useState(() => Date.now());
  const 睡到Ref = useRef(睡到);
  睡到Ref.current = 睡到;

  useEffect(() => {
    if (typeof 睡到 !== 'number') return;
    const t = setInterval(() => set现在(Date.now()), 30_000);
    set现在(Date.now());
    return () => clearInterval(t);
  }, [睡到]);

  return { 睡到, set睡到, 定时分钟, set定时分钟, 自定义, set自定义, 现在, 睡到Ref };
}

export type SleepTimer = ReturnType<typeof useSleepTimer>;

/**
 * 「朗读」那一整层：**播放器 + 声音/节奏设置 + 定时**。
 *
 * ── 为什么抽出来 ─────────────────────────────────────
 *
 * 用户的原话：「阅读界面上很多按钮怎么都没在非 txt 文件上出现，比如朗读」。
 * 而 EPUB 的正文**就在那个 iframe 里**——当场量的，一节 6981 个字。
 * 也就是说朗读对 EPUB 从来不是做不了，是没做。
 *
 * 那就只有两条路：在查看器里抄一份，或者收成一份两边共用。
 * 这个仓库被「抄第二份」咬过三次，所以是后者。
 *
 * 两边的差别只有一样：**念的是什么**。txt 给的是整章正文，
 * 查看器给的是当前这一节（EPUB）或这一页（PDF）的文字。
 * 所以这里收一个 `正文` 就够了，别的一个字都不用分叉。
 */
export function TtsLayer(
  { tts, settings, set, 正文, 起点, onManage, 计时, 位 = '章', 收起 }: {
    tts: Tts;
    settings: ReadSettings;
    set: <K extends keyof ReadSettings>(k: K, v: ReadSettings[K]) => void;
    /** 现在这一屏的正文。空串＝这一页没有可念的文字（扫描版 PDF） */
    正文: string;
    起点?: () => number;
    /** 点「管理引擎…」 */
    onManage: () => void;
    计时: SleepTimer;
    /**
     * **这一层里「一章」的那个量词**：txt 是「章」、PDF 是「页」、EPUB 是「节」。
     * 面板是两个界面共用的，量词写死任何一个，另外两个界面上就是句假话
     * （PDF 手里根本没有「章」）。判据和「位置名」同源，别在这儿另起一套。
     */
    位?: string;
    /** 这一层的出口。判据同 `ReadSettingsPanel` 那个 `收起`：浮层要自己说清叫什么、怎么关 */
    收起?: () => void;
  },
) {
  const { 睡到, 现在 } = 计时;
  const timer = timerLabel(睡到, 现在, 位);

  /** 这一章念到哪儿了（0–100）。`tts.at.from` 是当前这一段在整章里的字符位置 */
  const 声线百分比 = tts.at && 正文.length > 0
    ? Math.min(100, Math.round((tts.at.from / 正文.length) * 100))
    : 0;
  /**
   * 正在念的那一句，截一下——这一行只是个提示，不是正文。
   *
   * ⚠️ **取的是 `at.text`（那一段自己带的原文），不是 `正文.slice(from, to)`。**
   * 整段理由在 `useTts.ts` 的 `at` 上面：拿队列的坐标去切另一份正文，
   * 换章之后显示的就是**不相干的一句**。
   */
  const 正在念的那一句 = (tts.at?.text ?? '').trim().slice(0, 40);

  const player = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const dock = player.current?.parentElement;
    const tools = dock?.closest('.reader')?.querySelector('.reader-tools');
    if (!dock || !tools) return;
    const align = () => {
      const space = innerWidth - tools.getBoundingClientRect().right;
      dock.style.right = getComputedStyle(tools).position === 'absolute' && space >= dock.offsetWidth + 24
        ? (space - dock.offsetWidth - 12) + 'px' : '';
    };
    align();
    window.addEventListener('resize', align);
    return () => window.removeEventListener('resize', align);
  }, []);
  const [small, setSmall] = useState(false);
  const active = tts.speaking || tts.paused;
  const compact = small && active;
  // 多列翻页不能靠纵向滚动避开播放器。翻页动画结束后只在压住当前段时换边。
  useLayoutEffect(() => {
    const dock = player.current?.parentElement;
    if (!dock) return;
    const body = dock.parentElement?.querySelector('.reader-body.page-mode');
    if (!body || !compact || !tts.follow) {
      delete dock.dataset.lift;
      return;
    }
    const align = () => {
      delete dock.dataset.lift;
      const panel = dock.getBoundingClientRect();
      const rects = body.querySelector('p.speaking')?.getClientRects();
      if (rects && [...rects].some(r => r.left < panel.right && r.right > panel.left
        && r.bottom > panel.top && r.top < panel.bottom && r.top > panel.height + 20)) {
        dock.dataset.lift = 'true';
      }
    };
    const timer = setTimeout(align, 300);
    window.addEventListener('resize', align);
    return () => { clearTimeout(timer); window.removeEventListener('resize', align); };
  }, [compact, tts.at, tts.follow]);
  const play = () => {
    if (tts.speaking) { tts.pause(); return; }
    if (tts.paused) tts.resume();
    else tts.speak(正文, 起点?.());
    setSmall(true);
  };

  return <>
    <div className="voice" ref={player} data-compact={compact}>
      <div className="voice-keys">
        {!compact && <h3 className="pop-title">朗读</h3>}
        {active && <button aria-label="上一段" title="上一段" disabled={!tts.seg?.i} onClick={() => tts.skip(-1)}>{ICO.prev}</button>}
        <button className="primary" disabled={!正文.trim()} onClick={play}
          aria-label={tts.speaking ? '暂停' : tts.paused ? '继续念' : '从这里开始念'}>
          {tts.speaking ? '暂停' : tts.paused ? '继续' : '从这里开始念'}
        </button>
        {active && <button aria-label="下一段" title="下一段" disabled={!tts.seg || tts.seg.i + 1 >= tts.seg.n}
          onClick={() => tts.skip(1)}>{ICO.next}</button>}
        {compact && <>
          <select aria-label="语速" value={settings.ttsRate} onChange={e => set('ttsRate', Number(e.target.value))}>
            {Array.from({ length: 16 }, (_, i) => (i + 5) / 10).map(v =>
              <option key={v} value={v}>{v.toFixed(1)}×</option>)}
          </select>
          <button className="mini" onClick={() => setSmall(false)} title="定时关闭">{timer}</button>
        </>}
        {active && <button className="mini quiet" title="声音和朗读设置" onClick={() => setSmall(!compact)}>{compact ? '展开' : '精简'}</button>}
        <button className="mini quiet" onClick={收起} title="收起面板，保留播放状态">收起</button>
      </div>
      {active && <>
        <div className="voice-line" role="progressbar" aria-label={'这一' + 位 + '念到哪儿了'}
          aria-valuenow={声线百分比} aria-valuemin={0} aria-valuemax={100} style={{ ['--voice' as string]: 声线百分比 + '%' }} />
        <div className="voice-say">
          <span className="voice-at">{tts.seg ? (tts.seg.i + 1) + ' / ' + tts.seg.n + ' 段' : '准备中'}</span>
          <span className="voice-text" title={tts.at?.text}>{正在念的那一句}</span>
          <button className="chip" aria-pressed={tts.follow} onClick={() => tts.setFollow(!tts.follow)}
            title="自动跟随朗读段落">跟随</button>
        </div>
      </>}
      {!正文.trim() && <p className="muted">这一{位}没有可朗读的文字。扫描版 PDF 可能只有图片。</p>}
    </div>
    {!compact && <div className="voice-options">
      <TtsPanel read={settings} set={set} tts={tts} 位={位} onManage={() => {
        if (tts.speaking) tts.pause();
        if (tts.previewing) tts.preview();
        onManage();
      }} />
      <TimerOptions 计时={计时} 位={位} />
    </div>}
  </>;
}

export function timerLabel(睡到: SleepTimer['睡到'], 现在: number, 位?: string) {
  return 睡到 === 'chapter' ? '本' + 位 + '结束' : 睡到 === null ? '定时'
    : Math.max(1, Math.ceil((睡到 - 现在) / 60_000)) + ' 分后停';
}

export function TimerOptions({ 计时, 位, done }: { 计时: SleepTimer; 位?: string; done?: () => void }) {
  const { 睡到, set睡到, 定时分钟, set定时分钟, 自定义, set自定义, 现在 } = 计时;
  const timer = timerLabel(睡到, 现在, 位);
  const minutes = Number(自定义);
  const startTimer = (m: number) => {
    set定时分钟(m);
    set睡到(Date.now() + m * 60_000);
    done?.();
  };
  return <>
    <div className="voice-row">
      <strong>定时关闭</strong>
      {睡到 !== null && <span className="muted">{timer}</span>}
      <button className="quiet mini" aria-current={睡到 === null} onClick={() => { set睡到(null); done?.(); }}>
        {睡到 === null ? '不定时' : '取消定时'}
      </button>
    </div>
    <div className="tts-timer">
      {[15, 30, 45, 60, 90].map(m => <button key={m}
        aria-current={typeof 睡到 === 'number' && 定时分钟 === m} onClick={() => startTimer(m)}>{m} 分</button>)}
      {位 && <button aria-current={睡到 === 'chapter'} onClick={() => set睡到('chapter')}>这一{位}念完</button>}
    </div>
    <div className="voice-row">
      <label className="voice-custom">自定义
        <input type="number" min={1} max={600} value={自定义} onChange={e => set自定义(e.target.value)} /> 分
      </label>
      <button className="mini" disabled={!Number.isInteger(minutes) || minutes < 1 || minutes > 600}
        onClick={() => startTimer(minutes)}>开始计时</button>
    </div>
  </>;
}
