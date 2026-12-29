import { useEffect, useState } from 'react';
import { rpc } from './rpc.ts';
import type { ReadSettings } from './settings.ts';
import type { useTts } from './useTts.ts';
import type { TtsEngine } from '../core/builtin-tts.ts';

/**
 * 朗读设置。**摆在阅读器里，不在设置弹窗里。**
 *
 * 判据是这个仓库早就写下的那条：**调完要立刻看到结果的设置，摆在能看到结果的
 * 那个界面里**（纸色和调色当初就是这么从「设置 → 阅读」搬进阅读器的）。
 * 挑朗读引擎更是如此——八十多个音色，光看名字（「灵动女声」「木兰 河南」）
 * 根本选不出来，得一边听一边换。而设置弹窗是从**书架**打开的：
 * 换一个引擎、关掉弹窗、点开书、按朗读、听两句、再退回去换下一个。
 *
 * ⚠️ **试听直接用阅读器自己的 `useTts`**，不另写一条播放路径。
 * 设置里那份原来是四十行的复制品，而本文件那条「试听必须走正式朗读那条路」
 * 说的就是它——两条路一分家，就会出现「试听好使、真念的时候不出声」
 * 这种最难查的情况。现在试听和正式朗读是同一段代码，想分家都难。
 */
export function TtsPanel(
  { read, set, tts, onManage, 位 = '章' }:
  {
    read: ReadSettings;
    set: <K extends keyof ReadSettings>(k: K, v: ReadSettings[K]) => void;
    tts: ReturnType<typeof useTts>;
    /** 点「管理引擎…」。放这儿而不是塞进设置里：换引擎是一边听一边换的事 */
    onManage: () => void;
    /** 「一章」的那个量词，由 `TtsLayer` 从两个阅读界面传进来（章 / 页 / 节） */
    位?: string;
  },
) {
  const [engines, setEngines] = useState<TtsEngine[]>([]);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

  useEffect(() => {
    void rpc<TtsEngine[]>('tts.engines')
      .then((list) => {
        setEngines(list);
        /*
         * **存着的那个 id 可能已经不在了**：在设置里删掉了、或者从一份没有它的
         * 备份恢复过来。不管的话这个下拉是**一片空白**——看起来像它坏了，
         * 而点朗读只会撞一句「没有这个朗读引擎」。
         *
         * 判据同「删掉一个正在生效的标签」那条：**界面显示不出正在生效的状态，
         * 就别让那个状态继续生效。**
         */
        if (read.ttsEngine !== 'system' && !list.some((e) => e.id === read.ttsEngine)) {
          set('ttsEngine', 'system');
        }
      })
      .catch(() => setEngines([]));
    // 只在挂载时问一次：引擎是在设置里管的，改完那边会自己重取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    /*
     * 语音列表是异步填的：**第一次 `getVoices()` 往往返回空数组**，得等
     * `voiceschanged`。不等的话音色下拉永远是空的，看起来像系统里没装中文语音。
     */
    const load = () => setVoices(window.speechSynthesis?.getVoices() ?? []);
    load();
    window.speechSynthesis?.addEventListener('voiceschanged', load);
    return () => window.speechSynthesis?.removeEventListener('voiceschanged', load);
  }, []);

  const slider = (
    label: string,
    key: 'ttsRate' | 'ttsPitch' | 'ttsVolume',
    opts: { min: number; max: number; step: number; fmt: (v: number) => string },
  ) => (
    <label className="row" style={{ justifyContent: 'space-between', gap: '.4rem' }}>
      <span className="muted" style={{ fontSize: '0.8rem', minWidth: '2.4rem' }}>{label}</span>
      <input
        type="range"
        min={opts.min}
        max={opts.max}
        step={opts.step}
        value={read[key]}
        onChange={(e) => set(key, Number(e.target.value))}
        style={{ flex: 1, minWidth: 0, accentColor: 'var(--accent)' }}
      />
      <span className="muted" style={{ fontSize: '0.78rem', minWidth: '2.6rem', textAlign: 'right' }}>
        {opts.fmt(read[key])}
      </span>
    </label>
  );

  const rate = (delta: number) => set('ttsRate', Math.round((read.ttsRate + delta) * 10) / 10);
  return <>
    <div className="voice-row">
      <strong>声音</strong>
      <select aria-label="用哪个朗读引擎" value={read.ttsEngine} onChange={e => set('ttsEngine', e.target.value)}>
        <option value="system">系统语音（离线）</option>
        {engines.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select>
      <button className="mini quiet" onClick={onManage}>管理引擎…</button>
    </div>
    <div className="voice-row">
      {read.ttsEngine === 'system' ? <select aria-label="用哪个音色" value={read.ttsVoice}
        onChange={e => set('ttsVoice', e.target.value)}>
        <option value="">自动挑中文</option>
        {voices.map(v => <option key={v.voiceURI} value={v.voiceURI}>{v.name}</option>)}
      </select> : <span>在线引擎会把正文逐段发到第三方服务器，失败时自动切回系统语音。</span>}
      <button className="mini" disabled={tts.speaking} onClick={tts.preview}
        title={tts.speaking ? '请先暂停本' + 位 + '朗读' : '试听当前声音，不改变正文进度'}>
        {tts.previewing ? '停下试听' : '试听一句'}
      </button>
    </div>
    {read.ttsEngine === 'system' && !voices.some(v => /^zh/i.test(v.lang)) &&
      <p className="muted">未检测到中文声音，可在 Windows 设置的「时间和语言 → 语音」中添加。</p>}
    <div className="voice-rate">
      <button className="mini" disabled={read.ttsRate <= .5} aria-label="减慢语速" onClick={() => rate(-.1)}>−</button>
      {slider('语速', 'ttsRate', { min: .5, max: 2, step: .1, fmt: v => v.toFixed(1) + '×' })}
      <button className="mini" disabled={read.ttsRate >= 2} aria-label="加快语速" onClick={() => rate(.1)}>＋</button>
    </div>
    <div className="voice-row">
      <label><input type="checkbox" checked={read.ttsContinuous} onChange={e => set('ttsContinuous', e.target.checked)} /> 连续朗读下一{位}</label>
      <details>
        <summary>{read.ttsEngine === 'system' ? '音量与音调' : '音量'}</summary>
        {slider('音量', 'ttsVolume', { min: 0, max: 1, step: .05, fmt: v => Math.round(v * 100) + '%' })}
        {read.ttsEngine === 'system' && slider('音调', 'ttsPitch', { min: 0, max: 2, step: .1, fmt: v => v.toFixed(1) })}
      </details>
    </div>
    {tts.fellBack && <p className="muted" title={tts.fellBack}>在线引擎没出声，已切回系统语音。</p>}
  </>;
}
