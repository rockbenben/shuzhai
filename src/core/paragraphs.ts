// 正文分段与划线套用（spec §5.1 的显示端）。
//
// 抽出来单独放的理由只有一个：**偏移量算错会把高亮画到别的句子上**，
// 而那种错在界面上看不出是 bug，只会让用户以为自己当初划错了。
// 纯函数才测得动。

export interface Paragraph {
  text: string;
  /** 这一段在章节正文里的字符偏移。划线位置换算全靠它 */
  offset: number;
}

/**
 * 按行切段，去掉空行。**关键是要记住每段在原文里的偏移**——
 * 渲染时把空行和首尾空白扔掉了，如果偏移跟着渲染结果算，
 * 划线位置就会比实际位置偏前，而且越往后偏得越多。
 */
export function splitParagraphs(body: string): Paragraph[] {
  const out: Paragraph[] = [];
  let cursor = 0;

  for (const raw of body.split('\n')) {
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text !== '') out.push({ text, offset: cursor + lead });
    cursor += raw.length + 1; // +1 是被 split 吃掉的那个 \n
  }
  return out;
}

export interface Mark {
  id: number;
  char_offset: number;
  length: number;
  color: string;
  note: string | null;
  intact: boolean;
}

export interface Piece {
  text: string;
  mark?: Mark;
}

/**
 * 搜索结果「跳过去」落在哪一段。
 *
 * `第几` 是 `SearchHit.ordinal`——这一章里第几处命中。**在这份屏幕上按看到的
 * 顺序数**：标题排第 1（阅读器把章节名画成一个独立的 `<h2>`，搜的时候那一行
 * 同样被数进去了），之后是各段。
 *
 * @returns 段或图后文字的起点 offset 和段内位置 within（直接喂 `pendingScroll`，和划线的 `char_offset`
 *   同一个口径）；落在标题上给 `0`＝章首；数不到给 `null`。
 *
 * ⚠️ **数不到必须 `null`，不许夹到第一段或者猜一处。** 数不到就是两边那两份文本
 * 对不上（净化里有 `whole` 规则、章节刚重切过、命中跨了行）。这时候落回章首只是
 * 「今天的样子」，而随便落一处是**新添的、看不见的**错——同 `highlight.reanchor`
 * 那句「猜错了是把笔记贴到另一句话上，比画不出来难看得多而且看不出来」。
 */
export function 第n处(标题: string, paras: Paragraph[], 词: string, 第几: number): { offset: number; within: number; heading: boolean } | null {
  if (!词 || 第几 < 1) return null;
  let 数 = 0;
  /** 数一遍这一段里有几处；数到目标那处就停 */
  const 过 = (文: string): number => {
    for (let at = 文.indexOf(词); at >= 0; at = 文.indexOf(词, at + 词.length)) {
      if (++数 === 第几) return at;
    }
    return -1;
  };
  const heading = 过(标题);
  if (heading >= 0) return { offset: 0, within: heading, heading: true };
  for (const p of paras) {
    for (const segment of splitImages(p.text).segments) {
      if (segment.kind !== 'text') continue;
      const within = 过(segment.text);
      if (within >= 0) return { offset: p.offset + segment.offset, within, heading: false };
    }
  }
  return null;
}

/**
 * 把一段文字按落在它身上的划线切成若干片段。
 * 重叠的划线只认先开始的那条——真去做区间合并的话，一段文字会属于多条划线，
 * 点它该弹哪条笔记就没有答案了。
 */
export function sliceByMarks(para: Paragraph, marks: Mark[]): Piece[] {
  const start = para.offset;
  const end = start + para.text.length;

  const hits = marks
    .filter((m) => m.intact && m.char_offset < end && m.char_offset + m.length > start)
    .sort((a, b) => a.char_offset - b.char_offset);

  if (hits.length === 0) return [{ text: para.text }];

  const pieces: Piece[] = [];
  let at = start;

  for (const m of hits) {
    const from = Math.max(m.char_offset, at);
    const to = Math.min(m.char_offset + m.length, end);
    if (to <= at) continue; // 被前一条盖住了

    if (from > at) pieces.push({ text: para.text.slice(at - start, from - start) });
    pieces.push({ text: para.text.slice(from - start, to - start), mark: m });
    at = to;
  }

  if (at < end) pieces.push({ text: para.text.slice(at - start) });
  return pieces.filter((p) => p.text !== '');
}

/**
 * 朗读念到 `at` 这个位置时，高亮哪一段。返回段落的 `offset`，没有就 null。
 *
 * **两套坐标系必须换算**，这是这段逻辑存在的全部理由：
 * `tts.speak()` 喂的是**整章原文**（`chapter.text`，开头带标题，所以标题也会
 * 被念出来），而段落的 offset 是相对**去掉标题的正文**算的（阅读器把标题
 * 单独渲染成 `<h2>`，正文里不再重复）。不减掉这一截，高亮会整体偏后一段——
 * 而那种错很安静：看起来「一直在动」，只是永远比耳朵听到的慢一段。
 *
 * 念标题的那一下 `inBody` 是负的，返回 null——正文里没有对应的段落，
 * 这时候不该乱高亮一段。
 */
export function speakingParagraph(
  paras: Paragraph[],
  at: number,
  fullText: string,
  title: string,
): number | null {
  const inBody = at - (fullText.startsWith(title) ? title.length : 0);
  if (inBody < 0) return null;
  return paras.findLast((p) => p.offset <= inBody)?.offset ?? null;
}

function cleanImageSrc(raw: string): string | null {
  let src = raw.trim();
  if (/^https?:\/\//i.test(src)) {
    // 扒站/Legado 书源常把请求选项或点击动作缀在地址后面（`<img src="https://…jpg,{"click":…}">`），
    // 外层双引号会被内部 JSON 的双引号截断，留下末尾的 `,{` 或完整 `,{...}`；只对 http(s) 剥掉。
    src = src.replace(/\s*,\s*\{[\s\S]*$/, '').trim();
    try {
      const u = new URL(src);
      return u.protocol === 'http:' || u.protocol === 'https:' ? src : null;
    } catch {
      return null;
    }
  }
  if (/^data:image\//i.test(src)) return src;
  return null;
}

/**
 * 把一段里的 `<img>` 摘出来，并保留各段原文字符在原段落里的起点偏移。
 *
 * **起因**：从网站扒下来的 txt 里带插图（`<img src="https://…webp">`）。
 * 「HTML 残留」那条净化规则原来把标签删了了事——用户看到的是**图凭空消失**，
 * 而且他知道那儿本来有图。现在 `<img>` 从那条规则里排除掉，留到这里来渲染。
 *
 * **只认 http / https / data:image**。`javascript:` 这类一律当没有：
 * 这些 txt 是从别处拿来的，而渲染进程是 `file://` 加载的——同「绝不执行配置里的
 * JS」那条铁律，能从外部文件里进来的东西一律先问一句「它能让我干什么」。
 *
 * `imageOnly` 判定「这一段除了图还有没有看得见的东西」。⚠️ **不能只 `trim()`**：
 * 真实书库踩到过扒站工具在标签前粘了两个 `U+0002`（`　　<img …>`），
 * C0 控制字符不是空白，`trim()` 和「去行首尾空白」那条净化规则都去不掉它——
 * 判定失败，整段标签被当成正文原样印在屏幕上（《示例书》第 40 章，
 * 全书 71 张图就这一张中招）。所以判之前把 `\p{C}`（控制字符、零宽、BOM 一类
 * 看不见的东西）也一起拿掉；残字一个字都不改，混排时文字分支拿到的还是原文及原偏移。
 */
export function splitImages(text: string): {
  text: string;
  images: string[];
  imageOnly: boolean;
  segments: Array<{ kind: 'text'; text: string; offset: number } | { kind: 'img'; src: string }>;
} {
  const images: string[] = [];
  const segments: Array<{ kind: 'text'; text: string; offset: number } | { kind: 'img'; src: string }> = [];
  let rest = '';
  let last = 0;

  for (const match of text.matchAll(/<img\b[^>]*>/gi)) {
    const at = match.index ?? 0;
    if (at > last) {
      const chunk = text.slice(last, at);
      rest += chunk;
      segments.push({ kind: 'text', text: chunk, offset: last });
    }
    const m = /(?<![-\w])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[0]);
    const src = cleanImageSrc(m?.[1] ?? m?.[2] ?? m?.[3] ?? '');
    if (src) {
      images.push(src);
      segments.push({ kind: 'img', src });
    }
    last = at + match[0].length;
  }

  if (last < text.length) {
    const chunk = text.slice(last);
    rest += chunk;
    segments.push({ kind: 'text', text: chunk, offset: last });
  }

  const imageOnly = images.length > 0 && rest.replace(/\p{C}/gu, '').trim() === '';
  // 和阅读器显示一致：一张图都不能画时保留整段，纯图段不显示残余字符。
  return {
    text: rest,
    images,
    imageOnly,
    segments: !images.length && last > 0 ? [{ kind: 'text', text, offset: 0 }]
      : imageOnly ? segments.filter((segment) => segment.kind === 'img') : segments,
  };
}
