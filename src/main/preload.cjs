// 预加载脚本。**刻意是 .cjs 而不是 .ts**：沙箱化的 preload 由 Chromium 加载，
// 走不到 Node 的类型剥离和 ESM 那条路，只能是 CommonJS。这里也就十行，不值得为它
// 单开一条构建流水线。
//
// 只暴露白名单那几个（`rpc`、`readingActivity`、`pathForFile`、`applyLiveSettings` 和三个事件转发器），
// 不暴露 ipcRenderer 本身——否则渲染进程可以往任意 channel
// 发消息，白名单就形同虚设。方法表在主进程的 src/main/rpc.ts，这边不复述。

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('novel', {
  rpc: (method, params) => ipcRenderer.invoke('rpc', method, params),
  readingActivity: (message) => ipcRenderer.invoke('readingActivity', message),

  /**
   * 拖进来的文件在磁盘上的路径。
   * **Electron 32 起 File.path 被拿掉了**，只能走 webUtils.getPathForFile——
   * 直接读 file.path 会拿到 undefined，而且不报错，表现是「拖了没反应」。
   */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return null;
    }
  },

  /**
   * 改完任何「要主进程重新应用一次」的设置都叫这一声：排程、文件监听、老板键
   * 都在那一条 handler 里一起重做。渲染进程只记这一个动作，不记「哪栏配哪条」。
   */
  applyLiveSettings: () => ipcRenderer.invoke('applyLiveSettings'),

  /**
   * 扫描进度（`scan-progress`），结束时用 null 收起进度。进度更新必须限流，
   * 判据在 `src/core/pacing.ts`。
   *
   * 下面这三个转发器**一个频道一个**，写死在这儿，不把 `ipcRenderer` 交出去——
   * 交出去等于渲染进程能往任意频道发消息，白名单就白设了。
   */
  onScanProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('scan-progress', handler);
    return () => ipcRenderer.off('scan-progress', handler);
  },

  /** 后台扫描完成时送一份报告（`scan-done`） */
  onScanDone: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('scan-done', handler);
    return () => ipcRenderer.off('scan-done', handler);
  },

  /** 建全文索引的进度。一本 12046 章的书要 68 秒，不报进度就只能干等 */
  onIndexProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('index-progress', handler);
    return () => ipcRenderer.off('index-progress', handler);
  },
});
