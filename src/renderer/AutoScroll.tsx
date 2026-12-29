import { useEffect, useRef, useState } from 'react';
import { use浮层焦点 } from './anchor.ts';
import type { ReadSettings } from './settings.ts';
import { TimerOptions, timerLabel, useSleepTimer } from './TtsLayer.tsx';
import { makeScrollClock } from './scroll-clock.ts';

type Source = {
  settings: ReadSettings;
  ready: boolean;
  failed: boolean;
  section: number;
  target: () => HTMLElement | null;
  end: () => 'wait' | 'advance' | 'stop';
};

export function useAutoScroll(source: Source) {
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  use浮层焦点(open, button, dock);
  const timer = useSleepTimer();
  const { 睡到, set睡到 } = timer;
  const { ready, failed, section, settings: { mode } } = source;
  const current = useRef(source);
  current.current = source;

  useEffect(() => {
    if (!failed && mode !== 'page') return;
    setRunning(false);
    setOpen(false);
    set睡到(null);
  }, [failed, mode, set睡到]);

  useEffect(() => {
    if (typeof 睡到 !== 'number') return;
    const id = window.setTimeout(() => {
      setRunning(false);
      set睡到(null);
    }, Math.max(0, 睡到 - Date.now()));
    return () => clearTimeout(id);
  }, [睡到, set睡到]);

  useEffect(() => {
    if (!running || !ready || failed || mode === 'page') return;
    const box = current.current.target();
    if (!box) { setRunning(false); return; }
    // 静止页面可以连续收到空帧。先让视口边缘淡出一条细线，恢复期间也有实际绘制请求。
    let recovery: Animation | undefined;
    const scrollSeconds = makeScrollClock(performance.now(), () => {
      recovery?.cancel();
      recovery = box.animate({
        outline: ['1px solid rgb(128 128 128 / 5%)', '1px solid transparent'],
        outlineOffset: ['-1px', '-1px'],
      }, 200);
    });
    let remainder = 0;
    let speed = current.current.settings.autoScroll;
    let elapsed = 0;
    const step = (now: number) => {
      const dt = scrollSeconds(now);
      // 桌面停顿时仍会零星收到回调。等连续帧恢复再滚动或接章。
      if (!dt) {
        frame = requestAnimationFrame(step);
        return;
      }
      elapsed += dt;
      speed += (current.current.settings.autoScroll - speed) * (1 - Math.exp(-dt / .15));
      // 低速下 scrollTop 会取整，把误差带到下一帧。
      const top = box.scrollTop + remainder + speed * dt;
      box.scrollTop = top;
      remainder = top - box.scrollTop;
      const limit = box.scrollHeight - box.clientHeight;
      if (box.scrollTop >= limit - 1) {
        remainder = 0;
        // 短章可能一屏就装下。留出阅读时间，避免一帧翻过一章。
        if (limit > 1 || elapsed >= Math.max(3, box.clientHeight / speed)) {
          const action = current.current.end();
          if (action === 'stop') { setRunning(false); set睡到(null); return; }
          // 换章由新章节就绪后重启，避免异步加载时重复跳转。
          if (action === 'advance') return;
        }
      }
      frame = requestAnimationFrame(step);
    };
    let frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      recovery?.cancel();
    };
  }, [running, mode, ready, failed, section, set睡到]);

  return { running, toggle: () => setRunning(v => !v), open, setOpen, button, dock, timer };
}

type SpeedProps = { settings: ReadSettings; change: (speed: number) => void; pixels?: boolean };

export function ScrollSpeed({ settings, change, pixels }: SpeedProps) {
  const { autoScroll, size, line } = settings;
  const exact = autoScroll + ' 像素/秒';
  const label = pixels ? exact : '约 ' + Math.max(1, Math.round(autoScroll * 60 / (size * line))) + ' 行/分';
  return <>
    <input type="range" min={10} max={200} step={1} value={autoScroll} aria-label="自动滚动速度"
      aria-valuetext={label} onChange={e => change(Number(e.target.value))}
      style={{ flex: 1, minWidth: 0, accentColor: 'var(--accent)' }} />
    <span className="muted" title={exact}>{label}</span>
  </>;
}

export function ScrollDock({ scroll, ...speed }: SpeedProps & { scroll: ReturnType<typeof useAutoScroll> }) {
  const [expanded, expand] = useState(false);
  const { timer, running } = scroll;
  return <div className="scroll-dock" ref={scroll.dock} role="group" aria-label="自动滚动">
    {expanded && <div className="scroll-timer voice-options">
      <TimerOptions 计时={timer} done={() => expand(false)} />
    </div>}
    <div className="scroll-controls">
      <button className="primary" onClick={scroll.toggle}>{running ? '暂停' : '开始'}</button>
      <ScrollSpeed {...speed} />
      <button className="mini" title="定时关闭自动滚动" aria-expanded={expanded}
        aria-current={timer.睡到 !== null} onClick={() => expand(!expanded)}>
        {timerLabel(timer.睡到, timer.现在)}
      </button>
      <button className="mini quiet" title="收起控制栏，保留滚动和定时状态" onClick={() => scroll.setOpen(false)}>收起</button>
    </div>
  </div>;
}
