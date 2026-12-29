import { ScrollSpeed } from './AutoScroll.tsx';
import { useEffect, useMemo, useState } from 'react';
import { rpc } from './rpc.ts';
import {
  applySettings, colorThemes, saveThemeOverride, resetThemeOverride, isThemeOverridden,
  HIDE_SECONDS, LONG_READ, READ_FONTS, type ImmersiveSettings, type ReadSettings,
} from './settings.ts';

// ⚠️ 引同一份，不在这儿再声明一个（`dup-decls.mjs` 盯着这件事）
import type { FontFile } from './Settings.tsx';

/**
 * 阅读设置里**和格式无关的那两组**：纸（纸色 + 调色）和字（字号 / 行距 / 缩进 /
 * 段距 / 正文字体）。
 *
 * ── 为什么要抽出来 ─────────────────────────────────────
 *
 * 用户的原话：「非 txt 的阅读界面也应该和 txt 一致的，不该分开」。
 * 而在这之前，**这两组只长在 `Reader.tsx` 里**——想换张纸、调个字号，
 * 开着 EPUB 的人得退出去、随便找一本 txt 打开、在那儿改、再退出来重新开。
 * 而 EPUB 是**认这些设置的**（开书时那次 `themes.override` 就在读它们）。
 *
 * 那就只有两条路：在查看器里抄一份，或者收成一份两边共用。
 * 这个仓库被「抄第二份」咬过三次，所以是后者。
 *
 * ⚠️ **`能改正文` 不是开关，是事实。** PDF 那一页是 canvas 上的一张图，
 * 字号行距一样都作用不到它——那时候整个「字」组不摆出来，
 * 而不是摆出来点了没反应（本仓库那条：摆一排点了必然出错的按钮，比没有更糟）。
 * 纸色那组照旧摆：它至少管着四周的壳。
 */
export function ReadSettingsPanel(
  { settings, set, immersion, setImmersion, 能改正文, 每行, 模式, 繁简, 位 = '章', 可滚轮翻 = true, 收起 }: {
    settings: ReadSettings;
    immersion: ImmersiveSettings;
    setImmersion: (value: ImmersiveSettings) => void;
    set: <K extends keyof ReadSettings>(k: K, v: ReadSettings[K]) => void;
    能改正文: boolean;
    每行?: number;
    /**
     * 这个界面**认哪几种阅读方式**。不给就不摆「读」那一组。
     *
     * ⚠️ **这里列的是「做得到的」，不是「想给的」**：PDF 没有章的概念，
     * 它只有 `['scroll', 'page']` 两档，那时候 `scroll` 显示成「下滑」而不是
     * 「按章」——摆一个点了和另一个一模一样的按钮，比少一个更糟。
     */
    模式?: Array<ReadSettings['mode']>;
    /**
     * 「一章」「下一章」的那个量词：txt 是「章」、PDF 是「页」、EPUB 是「节」。
     * 这个面板三个界面共用，量词写死一个，另外两个界面上就是句假话。
     */
    位?: string;
    /**
     * 「左右翻」那一档能不能用滚轮翻。**只有 txt 成立**——查看器整个文件
     * 一个滚轮监听都没有（PDF 的翻页是点两侧 / 键，EPUB 靠 epub.js 自己管），
     * 那句话在它俩屏上是假承诺，而症状正是「以为卡了」。
     */
    可滚轮翻?: boolean;
    /**
     * 这一层的出口。**浮层必须把自己叫什么、怎么关掉都写在层上**——
     * 原来这一层 38 个可点的东西，没有一句说这是「阅读设置」，也没有一颗出口键，
     * 要关掉只有「再点一次那颗键」和按 Esc 两条路，而 Esc 只在悬停里出现过。
     * 同 `ReaderChrome.tsx` 那句「只有写出来的那个才算入口」。
     */
    收起?: () => void;
    /**
     * 繁简。`改` 由调用方给——txt 那边要重新取一遍章节正文，
     * EPUB 那边是把 iframe 里的文字节点就地换掉，两件事不一样。
     * `说明` 只有 PDF 用得上（那一页是图，转的只有朗读念的字）。
     */
    繁简?: { 值: string; 改: (m: string) => void; 说明?: string };
  },
) {
  const [previous, setPrevious] = useState<ReadSettings | null>(null);
  const keys = Object.keys(LONG_READ) as (keyof typeof LONG_READ)[];
  const longRead = keys.every((k) => settings[k] === LONG_READ[k]);
  const toggleLayout = () => {
    const next = previous ?? LONG_READ;
    setPrevious(previous ? null : settings);
    for (const k of keys) if (next[k] !== settings[k]) set(k, next[k]);
  };
  const [fontFiles, setFontFiles] = useState<FontFile[]>([]);
  /** 改过一格颜色之后靠它逼一次重算——`colorThemes()` 读的是 localStorage */
  const [paperVer, setPaperVer] = useState(0);

  /*
   * ⚠️ **这儿只取名单，不注入 `@font-face`。**
   * 注入是「阅读界面」的事，得在**面板从没打开过**的时候也成立——
   * 两边（`Reader` / `FileViewer`）各自在挂载时做一次。
   * 放在这里的话，不开设置就用不上自己装的字体，而下拉里还选得到，看起来像装坏了。
   */
  useEffect(() => {
    void rpc<FontFile[]>('font.list').then(setFontFiles).catch(() => {});
  }, []);

  const paperNow = useMemo(
    () => colorThemes().find((t) => t.id === settings.theme),
    [settings.theme, paperVer],
  );
  /** 改一格颜色：存成同 id 的用户主题盖掉内置那份，然后立刻重写 --read-* */
  const setPaper = (k: 'bg' | 'panel' | 'fg', v: string) => {
    if (!paperNow) return;
    saveThemeOverride({ ...paperNow, [k]: v });
    applySettings(settings);
    setPaperVer((n) => n + 1);
  };


  const [section, setSection] = useState('排版');
  const [top, setTop] = useState(false);
  const step = (
    label: string, k: 'size' | 'line' | 'width' | 'indent' | 'para' | 'pad',
    min: number, max: number, d: number, unit: string, scale = 1,
  ) => {
    const v = settings[k];
    const value = (k === 'width' ? '上限 ' : '') + Number((v * scale).toFixed(1)) + unit;
    const to = (n: number) => set(k, Number(Math.min(max, Math.max(min, n)).toFixed(1)));
    return (
      <div className="read-adjust">
        <div className="adjust-label" title={k === 'width' ? `最大页宽 ${v} 字，含边距 ${v * settings.size}px` : undefined}>
          {label}
          <span>{value}</span>
        </div>
        <div className="adjust-track">
          <button aria-label={label + '减小'} disabled={v <= min} onClick={() => to(v - d)}>−</button>
          <input type="range" min={min} max={max} step={d} value={v}
            aria-label={label} aria-valuetext={value}
            style={{ backgroundSize: `${(v - min) * 100 / (max - min)}% 3px` }}
            onChange={(e) => to(e.currentTarget.valueAsNumber)} />
          <button aria-label={label + '增大'} disabled={v >= max} onClick={() => to(v + d)}>＋</button>
        </div>
      </div>
    );
  };

  const pad = step('顶部留白', 'pad', 0, 8, 0.5, 'px', 16);
  return (
    <>
      <div className="read-options-head" data-top={top}>
        <h3 className="pop-title">阅读设置</h3>
        <div className="read-sections" role="group" aria-label="设置分组">
          {(能改正文 ? ['排版', '字体与留白', '纸色', '阅读'] : ['排版', '纸色', '阅读']).map(name => (
            <button key={name} aria-pressed={section === name} onClick={() => setSection(name)}>{name}</button>
          ))}
        </div>
        {能改正文 && section === '排版' && (
          <div className="read-preset">
            {!!每行 && <span>每行约 {每行} 字</span>}
            {longRead && !previous ? <span>长文排版已启用</span> : (
              <button className="chip layout-preset"
                title={previous ? '还原刚才的字体、间距和页宽' : '使用内置字体和推荐的字号、行距、段距、缩进与页宽'}
                onClick={toggleLayout}>
                {previous ? '恢复原排版' : '长文排版'}
              </button>
            )}
          </div>
        )}
        <button className="quiet dock-toggle" onClick={() => setTop(!top)}>{top ? '移到底部' : '移到顶部'}</button>
        {收起 && <button className="quiet" onClick={收起}>收起</button>}
      </div>
      <div className="read-options-body" key={section}>
        {section === '排版' && (
          <div className="read-adjustments">
            {能改正文 ? (
              <>
                {step('字号', 'size', 12, 32, 1, 'px')}
                {step('行距', 'line', 1, 3, 0.1, ' 倍')}
                {step('段距', 'para', 0, 3, 0.1, ' 字')}
                {step('正文宽度', 'width', 20, 120, 1, ' 字')}
              </>
            ) : (
              <>
                {step('页宽', 'width', 20, 120, 1, 'px', settings.size)}
                {pad}
              </>
            )}
          </div>
        )}
        {section === '字体与留白' && (
          <>
            <div className="font-row">
              {READ_FONTS.map((f) => (
                <button
                  key={f.label}
                  className="chip font-chip"
                  aria-pressed={settings.font === f.value}
                  title={f.label}
                  style={{ fontFamily: f.value || 'inherit' }}
                  onClick={() => set('font', f.value)}
                >
                  {f.label.replace(/（.*?）/g, '')}
                </button>
              ))}
              {fontFiles.map((f) => (
                <button
                  key={f.name}
                  className="chip font-chip"
                  aria-pressed={settings.font === '"' + f.name + '"'}
                  title={'自己装的：' + f.name}
                  style={{ fontFamily: '"' + f.name + '"' }}
                  onClick={() => set('font', '"' + f.name + '"')}
                >
                  {f.name}
                </button>
              ))}
            </div>
            <div className="read-adjustments">
              {step('首行缩进', 'indent', 0, 4, 0.5, ' 字')}
              {pad}
            </div>
          </>
        )}
        {section === '纸色' && (
          <>
            <div className="paper-row">
              {colorThemes().map((t) => (
                <button
                  key={t.id}
                  className="paper-dot"
                  aria-label={t.name}
                  aria-pressed={settings.theme === t.id}
                  title={t.name}
                  /* ⚠️ **不给 borderColor**：边框归 `.paper-dot` 管（用当前界面的 `--muted`）。
                     原来这里内联给的是这张纸自己的 `t.line`，浅色纸压在浅色面板上量到
                     1.27:1，而 WCAG 1.4.11 要 3:1——十颗里六颗看不见。理由写在那条 CSS 上 */
                  style={{ background: t.panel, color: t.fg }}
                  onClick={() => set('theme', t.id as ReadSettings['theme'])}
                >
                  {settings.theme === t.id ? '✓' : ''}
                </button>
              ))}
            </div>

            {/*
              * 调色摆在阅读器里，不在设置弹窗里。原来它在「设置 → 阅读」那一页，
              * 而那个弹窗是从书架打开的——**调正文颜色的时候正文根本不在屏幕上**。
              */}
            {paperNow && (
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="row" style={{ gap: '.5rem' }}>
                  {/* **色块要带名字。** 只有 `title` 的话得挨个悬停才知道哪个是纸哪个是字——
                      而这三样改错一个，整页正文当场看不清 */}
                  {([['bg', '桌面'], ['panel', '纸'], ['fg', '文字']] as const).map(([k, label]) => (
                    <label key={k} className="swatch" title={label + ' ' + paperNow[k]}>
                      <input
                        type="color"
                        value={paperNow[k]}
                        aria-label={label}
                        onChange={(e) => setPaper(k, e.target.value)}
                      />
                      <span className="muted">{label}</span>
                    </label>
                  ))}
                </span>
                <span className="row">
                  {isThemeOverridden(settings.theme) && (
                    <button
                      className="mini"
                      title="回到随应用发布的那份配色"
                      onClick={() => {
                        resetThemeOverride(settings.theme);
                        applySettings(settings);
                        setPaperVer((n) => n + 1);
                      }}
                    >
                      复原
                    </button>
                  )}
                </span>
              </div>
            )}
          </>
        )}
        {section === '阅读' && (
          <>
          <div className="read-behavior">
            {模式 && 模式.length > 1 && (
              <>
                {/*
                  * **读：怎么翻、翻多快。** 几档都摆出来、当前的高亮——原来是一个按钮
                  * 显示当前模式，和旁边「点了就执行」的按钮长得一样，分不清是状态还是动作。
                  * 名字说的是**读起来什么样**，不是实现（「无限下滑」不叫「连续滚动」）。
                  * 自动滚跟它一组：两者回答的是同一个问题。
                  *
                  * ⚠️ **档位由调用方给，不在这儿写死。** PDF 只有两档，而且那时候
                  * `scroll` 的名字要跟着变——一本 PDF 没有章，「按章」对它不成立。
                  */}

                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>阅读方式</span>
                  <div className="tabs">
                    {([
                      {
                        m: 'scroll' as const,
                        名: 模式.includes('flow') ? `按${位}` : '下滑',
                        说: 模式.includes('flow')
                          ? `一次读一${位}，滚到底按「下一${位}」`
                          : '整本连着往下滚，滚轮一路到底',
                      },
                      { m: 'flow' as const, 名: '无限下滑', 说: `滚到${位}尾自动接上下一${位}，一路往下不用点` },
                      { m: 'page' as const, 名: '左右翻', 说: `像纸书一样一页页翻，用方向键${可滚轮翻 ? '或用滚轮' : ''}` },
                    ]).filter((d) => 模式.includes(d.m)).map((d) => (
                      <button
                        key={d.m}
                        aria-current={settings.mode === d.m}
                        title={d.说}
                        onClick={() => set('mode', d.m)}
                      >{d.名}</button>
                    ))}
                  </div>
                </div>
                <label className="row" style={{ justifyContent: 'space-between', gap: '.4rem' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>自动滚</span>
                  <ScrollSpeed pixels={位 !== '章'} settings={settings} change={v => set('autoScroll', v)} />
                </label>
              </>
            )}
            {繁简 && (
              <>
                {/*
                  * **繁简。** 运行时转换，不改原文件（铁律 1）。
                  *
                  * ⚠️ **它不是「txt 专有」的**——用户的原话：「只要是文字都该支持简繁」。
                  * EPUB 的正文是 iframe 里真正的文字节点，转得了；PDF 那一页是图，
                  * 转不了，但**朗读念的那段文字**是真文字，也该转。所以三个界面都摆，
                  * 只有 PDF 多一句话说明它作用在哪儿（`说明`）。
                  *
                  * 上一轮把「版」和「读」漏在 txt 那边，就是因为按「这段代码原来长在哪」
                  * 分而不是按「它对这一屏有没有作用」分。这一条是同一个判据的第三次应用。
                  */}
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>繁简</span>
                  <select
                    value={繁简.值}
                    title="读的时候才转，原文件一个字节都不改"
                    onChange={(e) => 繁简.改(e.target.value)}
                  >
                    <option value="off">原文</option>
                    <option value="to-simplified">转简体</option>
                    <option value="to-traditional">转繁体</option>
                  </select>
                </div>
                {繁简.说明 && (
                  <p className="muted" style={{ fontSize: '0.75rem', margin: '-.2rem 0 0.2rem' }}>{繁简.说明}</p>
                )}
              </>
            )}
          </div>
          <div className="immersive-options" role="group" aria-label="纯净模式">
            <div className="immersive-options-title">
              <strong>纯净模式</strong>
              <span className="muted">点正文中间可随时开关工具</span>
            </div>
            <label>自动隐藏
              <select aria-label="工具栏自动隐藏" value={immersion.hideSeconds}
                onChange={e => setImmersion({ ...immersion, hideSeconds: HIDE_SECONDS[e.currentTarget.selectedIndex] })}>
                {HIDE_SECONDS.map(n => <option key={n} value={n}>{n ? n + ' 秒' : '不自动隐藏'}</option>)}
              </select>
            </label>
            {([['remember', '记住上次模式', '下次打开任意书籍时恢复普通或纯净模式，关闭后默认普通模式'],
              ['edge', '边缘唤出', '鼠标移到窗口边缘时显示工具和退出按钮'],
              ['tapTurn', '点击两侧翻页', '点正文左侧向前翻，右侧向后翻，下滑时按屏翻动']] as const).map(([key, label, hint]) =>
              <label key={key} title={hint}>
                <input type="checkbox" checked={immersion[key]}
                  onChange={e => setImmersion({ ...immersion, [key]: e.currentTarget.checked })} />
                {label}
              </label>)}
          </div>
          </>
        )}
      </div>
    </>
  );
}
