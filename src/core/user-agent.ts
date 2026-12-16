// 抓取时用的浏览器身份。（**唯一一份**：隐藏窗口、普通 HTTP、封面下载都从这里取）
//
// 为什么要单独一个模块：Electron 的默认 UA 是
//   Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36
// ——带着 `Electron/45.x`。起点这类站的 probe.js（腾讯的混淆验证脚本）会把
// 「不像普通浏览器」的客户端直接带到验证页，而验证页是一条**没有候选、也没有报错**的
// 正常响应：解析器只会说「没搜到」，这个结论还会被写进库。
//
// 公开的起点抓取工作台（Playwright + 真实 Chrome）能稳定跑下去；我们做不到换内核，
// 但至少不要在 UA 里自报家门。Chromium 版本取运行时的真实值——版本号和行为对不上
// 同样是破绽。
const chromium =
  (typeof process !== 'undefined' && process.versions?.chrome) || '131.0.0.0';

export const BROWSER_UA =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromium} Safari/537.36`;

/**
 * 抓封面图片用的请求头。
 *
 * **豆瓣图床按 Referer 放行**：不带它时返回 HTTP **418**，正文是一张 **14 字节**的
 * JPEG——`res.ok` 为 false，封面被当作下载失败跳过，而这本书记的是 ok（地址/简介都补上了），
 * 队列再也不会回来。真实库上这条静默成立的：**620 本来自豆瓣的书一本封面都没有**。
 */
export function imageHeaders(referer?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': BROWSER_UA,
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
  if (referer) headers.referer = referer;
  return headers;
}
