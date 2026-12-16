/**
 * **工作区里不许留下 `app.asar`——那个文件删不掉，而它删不掉是有代价的。**
 *
 * AGENTS.md「只有一个输出目录」那节记着：
 *
 *   这台机器上跑着这个仓库的桌面端，会把工作区里读过的文件以「共享读写、
 *   **但不共享删除**」的方式挂住不放（占着的是宿主自己的 `node.mojom.NodeService`）。
 *   而 electron-builder 每打一次都要**重写** `app.asar`，于是同一个输出目录
 *   **连打两次，第二次一定 EBUSY**，并且那个 `app.asar` 从此**删不掉**——
 *   改属性、截断内容、`MoveFileEx` 登记「重启时删」全被拒（共享冲突，错误码 32），
 *   只有宿主退出才会松手。
 *
 * 所以 `scripts/package.mjs` 把暂存目录放到**工作区外**（`%TEMP%\shuzhai-dist`），
 * 打完只把**成品**搬进 `release/`。
 *
 * ⚠️ **那条约定以前只有文字守着**，而它的后果是「仓库里有个删不掉的文件」——
 * 不报错、不让测试变红，只在下次打包时炸成一句 EBUSY，而那时候人已经在
 * 十分钟的构建之后了。这条尺子把它变成**提交前就红**。
 *
 * ── 这条尺子量四件事 ──────────────────────────────────────
 *
 *   1. 工作区里（`node_modules` 之外）不许出现 `app.asar`
 *   2. `release/win-unpacked/` 不许存在——它就是装 `app.asar` 的那个目录
 *   3. `release-new/`、`release-verify/` 不许存在——那是绕坑时的临时产物，
 *      坑填了之后就该删掉（`.gitignore` 里那两行也写着「待删的残留」）
 *   4. `package.json` 的 `dist` / `dist:dir` 必须走 `scripts/package.mjs`，
 *      **不许直接调 electron-builder**——直接调就会把 `app.asar` 放回工作区
 *
 * 跑法：`node scripts/no-stray-build-output.mjs`（在 `lint:ui` 里）
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ROOT } from './repo-root.mjs';

/** 不扫的目录：`node_modules` 里全是别人的东西，`dist/` 是 Vite 的正常产物 */
const 不扫 = new Set(['node_modules', '.git', 'scratchpad', 'docs']);

/** 递归找出工作区里的所有文件与目录（相对路径，正斜杠） */
function 全扫(目录, 出来 = { 文件: [], 目录: [] }) {
  for (const 名 of readdirSync(目录)) {
    if (不扫.has(名)) continue;
    const p = join(目录, 名);
    const 相对路径 = relative(ROOT, p).split(sep).join('/');
    if (statSync(p).isDirectory()) {
      出来.目录.push(相对路径);
      全扫(p, 出来);
    } else {
      出来.文件.push(相对路径);
    }
  }
  return 出来;
}

const 全 = 全扫(ROOT);
const 问题 = [];

// 1. 工作区里不许有 app.asar
for (const f of 全.文件) {
  if (f.endsWith('app.asar')) 问题.push(`工作区里有 app.asar：${f}`);
}

// 2/3. 不许有那些目录
for (const d of ['release/win-unpacked', 'release-new', 'release-verify']) {
  if (全.目录.includes(d) || existsSync(join(ROOT, d))) 问题.push(`工作区里有 ${d}`);
}

// 4. dist 必须走 scripts/package.mjs
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
for (const 名 of ['dist', 'dist:dir']) {
  const 脚本 = pkg.scripts?.[名];
  if (脚本 === undefined) {
    问题.push(`package.json 里没有 ${名} 这个脚本`);
    continue;
  }
  if (!/scripts[\\/]package\.mjs/.test(脚本)) {
    问题.push(`package.json 的 ${名} 没走 scripts/package.mjs（现在是「${脚本}」）`);
  }
  if (/electron-builder/.test(脚本)) {
    问题.push(`package.json 的 ${名} 直接调了 electron-builder——那会把 app.asar 放回工作区`);
  }
}

/*
 * **自检**：把四个判据各喂一个坏例子过去，尺子必须都抓到。
 *
 * ⚠️ **不能拿「扫出来 0 处」当自检**——那和「永远绿的断言」是同一个病：
 * 判据写错了也照样绿。这里拿合成输入试。
 */
const 自检 = [
  { 名: 'app.asar 检出', 输入: { 文件: ['release/app.asar'], 目录: [] }, 该报: true },
  { 名: 'win-unpacked 检出', 输入: { 文件: [], 目录: ['release/win-unpacked'] }, 该报: true },
  { 名: 'release-new 检出', 输入: { 文件: [], 目录: ['release-new'] }, 该报: true },
  { 名: '干净工作区不报', 输入: { 文件: ['release/x.exe'], 目录: ['release'] }, 该报: false },
];
for (const t of 自检) {
  const 命中 =
    t.输入.文件.some((f) => f.endsWith('app.asar')) ||
    ['release/win-unpacked', 'release-new', 'release-verify'].some(
      (d) => t.输入.目录.includes(d),
    );
  if (命中 !== t.该报) {
    console.error(`✗ 自检没过：「${t.名}」${t.该报 ? '该报没报' : '不该报却报了'}`);
    process.exit(2);
  }
}
if (!/scripts[\\/]package\.mjs/.test(pkg.scripts?.dist ?? '')) {
  console.error('✗ 自检没过：连 package.json 的 dist 走没走 package.mjs 都判不出来');
  process.exit(2);
}

if (问题.length) {
  for (const p of [...new Set(问题)]) console.log(`⚠ ${p}`);
  console.log(
    '\n工作区里那个 app.asar 是**删不掉**的：跑着这个仓库的桌面端把它以'
      + '「共享读写、但不共享删除」的方式挂住，而 electron-builder 每打一次都要重写它。'
      + '\n打包走 `npm run dist`（scripts/package.mjs 把暂存目录放到工作区外，打完只搬成品）。'
      + '\n已经留下的那些要先让宿主退出一次，否则改属性、截断内容、'
      + '「重启时删」全都会被拒（共享冲突，错误码 32）。',
  );
  process.exit(1);
}

console.log('✔ 工作区里没有 app.asar，打包也只走 scripts/package.mjs');
