import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ISOLATED_PROFILE_SWITCH, requireIsolatedProfile } from '../../src/main/isolated-profile.ts';
import { ROOT } from '../repo-root.mjs';
import { API_PORT, CDP_PORT } from './cdp.mjs';
import { waitPortFree } from './port-free.mjs';

try {
  if (process.argv.length !== 3) throw new Error('用法：node scripts/ui-check/launch.mjs <已存在的档案目录绝对路径>');
  const appData = process.platform === 'win32' ? process.env.APPDATA
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!appData) throw new Error('无法确定系统的应用数据目录');
  const profile = requireIsolatedProfile(process.argv[2], appData);
  const executable = join(ROOT, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!existsSync(executable)) throw new Error('找不到 Electron，请先安装项目依赖和 Electron 二进制');
  if (!existsSync(join(ROOT, 'dist', 'index.html'))) throw new Error('找不到渲染包，请先运行 npm run build');
  const apiPort = Number(API_PORT);
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535 || apiPort === CDP_PORT) {
    throw new Error('SHUZHAI_API_PORT 必须是可用的接口端口，且与调试端口不同');
  }
  for (const port of [CDP_PORT, apiPort]) {
    if (!(await waitPortFree(port, { tries: 1, stepMs: 0 }))) throw new Error(`端口 ${port} 已被占用`);
  }
  console.log(`走查档案 ${profile}，CDP ${CDP_PORT}，接口 ${apiPort}`);
  const child = spawn(executable, [`--${ISOLATED_PROFILE_SWITCH}=${profile}`, `--remote-debugging-port=${CDP_PORT}`, '.'],
    { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
} catch (error) {
  console.error('[隔离启动] ' + error.message);
  process.exitCode = 1;
}
