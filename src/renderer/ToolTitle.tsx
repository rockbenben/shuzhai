import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ICO } from './icons.tsx';

export function ToolTitle({ icon, children }: { icon: keyof typeof ICO; children: ReactNode }) {
  return <h2 className="shelf-tool-title">{ICO[icon]}{children}</h2>;
}

/** 从当前页可见的小节标题生成入口，切换设置分类后重新读取。 */
export function ToolJump() {
  const ref = useRef<HTMLDivElement>(null);
  const [sections, setSections] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    const modal = ref.current?.closest('.modal');
    if (modal) setSections([...modal.querySelectorAll<HTMLElement>('.settings-body > h3, .tool-body > .panel-section > .panel-section-head > h3')]);
  }, []);
  return <div ref={ref} className="tool-jump">
    {sections.length > 1 && <select aria-label="跳转到本页小节" value="" onChange={e => {
      const heading = sections[Number(e.currentTarget.value)];
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    }}>
      <option value="" disabled>跳到小节</option>
      {sections.map((h, i) => <option key={i} value={i}>{h.textContent}</option>)}
    </select>}
  </div>;
}
