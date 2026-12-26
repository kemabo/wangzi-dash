'use strict';
// 打包完全独立的「王子鞋服经营主页.exe」：内置自己的数据服务、主页静态页与取数能力。
// 与大屏同源同库，但以 exe 名进入 PORTAL_STANDALONE 模式：
//   独立端口 8790、不拉起大屏 exe、不建守护/更新、打开受控浏览器的 /home。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { archive } = require('./lib/version-vault');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist', 'homeapp');

function pickNode() {
  if (process.env.SEA_NODE_EXE && fs.existsSync(process.env.SEA_NODE_EXE)) return process.env.SEA_NODE_EXE;
  const cur = process.execPath;
  if (cur && fs.existsSync(cur)) return cur;
  const verDir = path.join(path.dirname(path.dirname(cur)), 'versions');
  const list = fs.readdirSync(verDir).filter(x => /^22\./.test(x)).sort();
  if (!list.length) throw new Error('找不到可用的 Node 22 宿主：' + verDir);
  return path.join(verDir, list[list.length - 1], 'node.exe');
}
const NODE_EXE = pickNode();
const rel = p => path.join(ROOT, p);
const log = (...a) => console.log('[build-homeapp]', ...a);

// SEA assets 键必须与 server.js 里的 SEA_ASSETS 一致；只内嵌经营主页与移动端页面
const ASSETS = {
  'public/home.html': rel('public/home.html'),
  'public/home.js': rel('public/home.js'),
  'public/home.css': rel('public/home.css'),
  'public/logo-home.png': rel('public/logo-home.png'),
  'public/favicon-home.png': rel('public/favicon-home.png'),
  'public/m/index.html': rel('public/m/index.html'),
  'public/m/app.js': rel('public/m/app.js'),
  'public/m/app.css': rel('public/m/app.css'),
  'public/m/core.js': rel('public/m/core.js'),
  'public/m/presets.js': rel('public/m/presets.js'),
  'public/m/sample-data.js': rel('public/m/sample-data.js'),
};

async function main() {
  fs.mkdirSync(DIST, { recursive: true });
  const esbuild = require('esbuild');
  await esbuild.build({
    entryPoints: [rel('server.js')],
    bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    outfile: path.join(DIST, 'portal-server.cjs'), logLevel: 'info',
  });
  log('esbuild 完成');

  const assets = {};
  for (const [k, v] of Object.entries(ASSETS)) assets[k] = v.replace(/\\/g, '/');
  const seaConfig = {
    main: path.join(DIST, 'portal-server.cjs').replace(/\\/g, '/'),
    output: path.join(DIST, 'sea-prep.blob').replace(/\\/g, '/'),
    disableExperimentalSEAWarning: true,
    useSnapshot: false, useCodeCache: false,
    assets,
  };
  fs.writeFileSync(path.join(DIST, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
  execFileSync(NODE_EXE, ['--experimental-sea-config', path.join(DIST, 'sea-config.json')], { stdio: 'inherit' });
  log('SEA blob 完成');

  const exePath = path.join(DIST, 'homeapp.exe');
  fs.copyFileSync(NODE_EXE, exePath);
  const postject = require('postject');
  await postject.inject(exePath, 'NODE_SEA_BLOB', fs.readFileSync(path.join(DIST, 'sea-prep.blob')), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    machoSegmentName: 'NODE_SEA',
  });
  log('postject 注入完成');

  const finalPath = path.join(DIST, '王子鞋服经营主页.exe');
  fs.copyFileSync(exePath, finalPath);

  // 把蓝色链环直接嵌进 exe 自身的图标资源：拷到任何电脑都自带图标，
  // 不再依赖桌面快捷方式单独指定 .ico，也不存在换机后图标丢失的问题。
  const icoPath = rel('王子鞋服经营主页.ico');
  if (!fs.existsSync(icoPath)) throw new Error('缺少图标源文件：' + icoPath);
  // 刚写完 80MB+ 的 exe 时，Windows Defender / 索引可能短暂占用文件，重试几次即可
  let iconOk = false, iconErr = '';
  for (let i = 0; i < 4 && !iconOk; i++) {
    try {
      execFileSync('python', ['-c', EMBED_ICON_PY, finalPath, icoPath], { stdio: i ? 'pipe' : 'inherit' });
      iconOk = true;
    } catch (e) {
      iconErr = String((e.stderr && e.stderr.toString()) || e.message || e);
      if (i < 3) {
        const wait = Date.now() + 1200;
        while (Date.now() < wait) { /* 短暂等待文件释放 */ }
      }
    }
  }
  if (!iconOk) throw new Error('嵌入程序图标失败：' + iconErr);
  log('程序图标已嵌入 exe');

  // 每版立即归档到独立版本库（不依赖安装目录），安装目录删除/改名都不影响历史版本
  try {
    const saved = archive({ verbose: false });
    log('版本已归档：' + saved.dir);
  } catch (e) {
    console.warn('[version-vault] 归档失败（不影响本次打包产物）：' + (e && e.message || e));
    console.warn('[version-vault] 可设置 PORTAL_VERSION_VAULT 指定其它版本库位置后重新执行 node build-homeapp.js');
  }

  log('成品：', finalPath, (fs.statSync(finalPath).size / 1048576).toFixed(1) + 'MB');
}

// 用 Windows 原生资源接口写 RT_ICON / RT_GROUP_ICON，避免 rcedit 对 80MB+ SEA 文件卡死。
// 纯 Python 标准库（ctypes），由构建脚本通过 `python -c` 调用，不引入构建依赖。
const EMBED_ICON_PY = `
import ctypes, struct, sys
from ctypes import wintypes
exe_path, ico_path = sys.argv[1], sys.argv[2]
ico = open(ico_path, 'rb').read()
count = struct.unpack_from('<H', ico, 4)[0]
entries = []
for i in range(count):
    bw, bh, bc, br, planes, bpp, size, off = struct.unpack_from('<BBBBHHII', ico, 6 + 16 * i)
    entries.append((bw, bh, bc, br, planes, bpp, ico[off:off + size]))
group = struct.pack('<HHH', 0, 1, count)
for i, (bw, bh, bc, br, planes, bpp, img) in enumerate(entries):
    group += struct.pack('<BBBBHHIH', bw, bh, bc, br, planes, bpp, len(img), 101 + i)
k32 = ctypes.WinDLL('kernel32', use_last_error=True)
k32.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
k32.BeginUpdateResourceW.restype = wintypes.HANDLE
k32.UpdateResourceW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
k32.UpdateResourceW.restype = wintypes.BOOL
k32.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]
k32.EndUpdateResourceW.restype = wintypes.BOOL
h = k32.BeginUpdateResourceW(exe_path, False)
if not h:
    raise SystemExit('BeginUpdateResource failed err=' + str(ctypes.get_last_error()))
for i, (_, _, _, _, _, _, img) in enumerate(entries):
    buf = ctypes.create_string_buffer(img)
    if not k32.UpdateResourceW(h, ctypes.c_void_p(3), ctypes.c_void_p(101 + i), 1033, buf, len(img)):
        raise SystemExit('UpdateResource RT_ICON failed err=' + str(ctypes.get_last_error()))
gbuf = ctypes.create_string_buffer(group)
if not k32.UpdateResourceW(h, ctypes.c_void_p(14), ctypes.c_void_p(1), 1033, gbuf, len(group)):
    raise SystemExit('UpdateResource RT_GROUP_ICON failed err=' + str(ctypes.get_last_error()))
if not k32.EndUpdateResourceW(h, False):
    raise SystemExit('EndUpdateResource failed err=' + str(ctypes.get_last_error()))
print('icon embedded:', exe_path)
`;
main().catch(e => { console.error('[build-homeapp] 失败：', e); process.exit(1); });
