/**
 * **打出来的包里，源码必须和磁盘上逐个对得上。**
 *
 * AGENTS.md「打包基线」那张表里写着：
 *
 *   | asar 里 | **`.ts` 源码和磁盘上逐个对得上**——`src/main` + `src/core` + `src/server`
 *              去掉 `.test.ts`，两边差集都该是空。**别在这儿记一个数**……
 *              加上 `preload.cjs`。**src 下 0 个 .js**——没有编译产物，
 *              Node 原生剥类型依然生效 |
 *
 * ⚠️ **这一条以前只有文字守着，而它守的是一个会悄悄坏掉的东西**：
 *
 *   - 包里少了一个新加的 `.ts` → **运行时才报「Cannot find module」**，
 *     而那是用户装上之后第一次打开才崩，不是构建时崩；
 *   - 包里多了一份旧的 `.js` → **两份实现同时在**。主进程是 `.ts` 直接跑的
 *     （Node 24 原生剥类型），而 `require` 一个 `.js` 会**优先命中那份编译产物**——
 *     于是你改的是 `.ts`，跑的是旧 `.js`，而**没有一条报错**。
 *     这是这个仓库最怕的那一类症状：**改了没生效，而报告一片干净**。
 *
 * **两条差集都要是空**：包里多出来的（磁盘上没有）和磁盘上多出来的（包里没有），
 * 方向相反、后果不同，所以都查。
 *
 * ⚠️ **为什么不在 CI 里跑**：它要一个真打出来的包，而 CI 故意不跑 `npm run dist`
 * （那个 workflow 里专门有一节写为什么）。所以它挂在 `scripts/package.mjs` 后面——
 * **每次本地打包都验一遍**，比发版前才想起来强。
 *
 * 跑法：`node scripts/verify-asar.mjs [asar 路径]`
 * 不给路径就用 `%TEMP%\shuzhai-dist\win-unpacked\resources\app.asar`。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { listPackage } from '@electron/asar';
import { ROOT } from './repo-root.mjs';
import { tmpdir } from 'node:os';

/** 打进包的那三块源码目录 */
const 源码目录 = ['src/main', 'src/core', 'src/server'];

const 默认路径 = join(tmpdir(), 'shuzhai-dist', 'win-unpacked', 'resources', 'app.asar');
const asar路径 = process.argv[2] ?? 默认路径;

/**
 * 磁盘上的那三块目录，去掉测试文件。
 *
 * ⚠️ **测试文件要去掉**：electron-builder 的 `files` 里写着排除 `.test.ts`，
 * 测试不进包（`src/core` 那几十个测试文件进包就是白占地方）。
 *
 * ⚠️ **注释里不许照抄那条排除规则的原文**——它里面 `*` 和 `/` 并排，
 * 正好是块注释的结束符，抄进来会把这段注释当场截断（这个仓库记过这个坑）。
 */
function 磁盘上的源码() {
  const 出 = [];
  const 走 = (目录) => {
    if (!existsSync(目录)) return;
    for (const 名 of readdirSync(目录)) {
      const p = join(目录, 名);
      if (statSync(p).isDirectory()) 走(p);
      else if (名.endsWith('.ts') && !名.endsWith('.test.ts')) {
        出.push(relative(ROOT, p).split(sep).join('/'));
      }
    }
  };
  for (const d of 源码目录) 走(join(ROOT, d));
  return 出.sort();
}

/**
 * 包里的文件清单。
 *
 * ⚠️ **`listPackage` 给的每一条都以反斜杠开头、里面也全是反斜杠**
 * （Windows 上）。**去掉开头那一个**才拿得到路径；归一化成正斜杠反而找不到。
 * 这个坑咬过两次（AGENTS.md「打包基线」那节记着）。
 */
function 包里的清单() {
  const 全 = listPackage(asar路径);
  const 出 = [];
  for (const 条 of 全) {
    const p = 条.replace(/^[\\/]+/, '').split(/[\\/]+/).join('/');
    if (p) 出.push(p);
  }
  return 出;
}

if (!existsSync(asar路径)) {
  console.error(`✗ 找不到 asar：${asar路径}`);
  console.error('  先跑 `npm run dist:dir`（只出解包版，不搬进 release/），或 `npm run dist`。');
  process.exit(2);
}

const 清单 = 包里的清单();
const 包里的源码 = 清单.filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts')).sort();
const 磁盘 = 磁盘上的源码();

const 包里有磁盘没有 = 包里的源码.filter((p) => !磁盘.includes(p));
const 磁盘有包里没有 = 磁盘.filter((p) => !包里的源码.includes(p));

/** 包里 src 下面不许有 `.js`——主进程是 `.ts` 直接跑的，有一份编译产物就多一份实现 */
const 包里的js = 清单.filter((p) => p.startsWith('src/') && p.endsWith('.js'));

const 问题 = [];
if (包里有磁盘没有.length) {
  问题.push(`包里有磁盘上没有的源码（${包里有磁盘没有.length} 个）：${包里有磁盘没有.slice(0, 8).join('、')}`);
}
if (磁盘有包里没有.length) {
  问题.push(`磁盘上有包里没有的源码（${磁盘有包里没有.length} 个）：${磁盘有包里没有.slice(0, 8).join('、')}`);
}
if (包里的js.length) {
  问题.push(`包里的 src 下有编译产物（${包里的js.length} 个）：${包里的js.slice(0, 8).join('、')}`);
}
if (!清单.includes('src/main/preload.cjs')) {
  问题.push('包里没有 src/main/preload.cjs——contextBridge 那份进不来，界面直接白屏');
}

/*
 * **自检**：拿一份合成的清单喂判据，尺子必须自己抓自己。
 *
 * ⚠️ **不能拿「这次没报」当自检**——那和「永远绿的断言」是同一个病。
 */
const 判据 = (清单2) => {
  const 源码2 = 清单2.filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts')).sort();
  const 少 = 源码2.filter((p) => !磁盘.includes(p));
  const 多 = 磁盘.filter((p) => !源码2.includes(p));
  const js2 = 清单2.filter((p) => p.startsWith('src/') && p.endsWith('.js'));
  return { 少: 少.length, 多: 多.length, js: js2.length };
};
const 干净 = 判据(磁盘);
if (干净.少 !== 0 || 干净.多 !== 0 || 干净.js !== 0) {
  console.error(`✗ 自检没过：拿磁盘上那一份当包里的清单，判据却报了出来`);
  process.exit(2);
}
const 脏 = 判据([...磁盘.slice(0, -1), 'src/core/多出来的.ts']);
if (脏.少 !== 1 || 脏.多 !== 1) {
  console.error('✗ 自检没过：这份判据连「少一个、多一个」都抓不出来');
  process.exit(2);
}

if (问题.length) {
  for (const p of 问题) console.log(`⚠ ${p}`);
  console.log(
    '\n包里少一份源码 = 运行时才崩；多一份 .js = **两份实现同时在**，'
      + '而 require 优先命中编译产物——改了 .ts 却跑的是旧 .js，一条错都不报。'
      + '\n这两条都是「改了没生效，而报告一片干净」。',
  );
  process.exit(1);
}

console.log(`✔ 包里的源码和磁盘逐个对得上（${包里的源码.length} 个 .ts），src 下 0 个 .js，preload.cjs 在`);
