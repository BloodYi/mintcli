#!/usr/bin/env node
// mychrome — drive the user's own Chrome (the one on their computer, with their logins) from this server.
// Talks to the "我的 Chrome" mintcli plugin, which relays to the browser extension.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HELP = `mychrome — 操作用户电脑上的 Chrome（带着用户自己的登录状态）

  先看状态和标签页
    mychrome status                         浏览器连上了没有
    mychrome tabs                           列出标签页（id、标题、网址）
    mychrome select <id|active> [--focus]   选定要操作的标签页（active = 用户正在看的那个；--focus 把它切到前台）
    mychrome open <网址> [--focus]          新开一个标签页并选定它（默认在后台打开，不打断用户）
    mychrome close [id]                     关闭标签页（默认关当前选定的）

  看页面
    mychrome snapshot [--interactive] [--urls] [--max N]
                                            页面结构大纲，可操作的元素带 [ref=e12]
    mychrome text [--selector CSS] [--max N]   页面可见文字
    mychrome html [--selector CSS] [-o 文件]   HTML 源码
    mychrome screenshot [文件] [--full] [--jpeg] [--hires]   截图（默认存到临时目录并打印路径）

  操作页面
    mychrome goto <网址>                    当前标签页跳转
    mychrome back | forward | reload
    mychrome click <ref>                    也可以 --text "按钮文字" / --selector CSS / --xy x,y ；--double 双击，--right 右键
    mychrome type <ref> <文字> [--submit]   清空后填入；--append 追加；--submit 再按回车
    mychrome type <文字>                    往当前有焦点的输入框里填
    mychrome key <按键>                     Enter、Escape、Tab、ArrowDown、Control+a …
    mychrome hover <ref>
    mychrome scroll [down|up|top|bottom|像素] [--at ref] [--wheel]   --wheel 发真实滚轮事件（地图、画布类页面用）
    mychrome select-option <ref> <选项…>    原生 <select> 下拉框
    mychrome wait --text "文字" | --gone "文字" | --url 片段 | --selector CSS | <毫秒>   [--timeout 秒]
    mychrome dialog accept|dismiss [输入内容]   处理 alert / confirm / prompt

  其他
    mychrome eval '<JS>'                    在页面里执行 JS 并打印结果（写 - 从标准输入读）
    mychrome cdp <方法> ['{JSON 参数}']     直接调 Chrome DevTools Protocol
    mychrome release                        断开调试连接（浏览器顶部的提示条消失）

  通用参数：--tab <id|active> 临时指定标签页；--json 输出 JSON
  退出码：0 成功，1 出错，2 浏览器没连上，3 插件没在运行

  典型流程：tabs → select/open → snapshot → click/type → snapshot 确认结果。
  ref 在页面跳转后失效，需要重新 snapshot。这是用户的真实浏览器：只做用户要求的事，
  发消息、下单、付款、删除这类操作先向用户确认。`;

const BOOL = new Set(['interactive', 'urls', 'focus', 'double', 'right', 'append', 'submit', 'full', 'jpeg', 'hires', 'wheel', 'json', 'help']);
const VALUE = new Set(['tab', 'max', 'text', 'selector', 'xy', 'gone', 'url', 'timeout', 'out', 'at']);

function die(msg, code = 1) { process.stderr.write(msg + '\n'); process.exit(code); }

function parse(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a === '-o') { flags.out = argv[++i]; continue; }
    if (a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (BOOL.has(name)) { flags[name] = true; continue; }
      if (VALUE.has(name)) {
        const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
        if (v === undefined) die(`--${name} 后面缺少值`);
        flags[name] = v; continue;
      }
      die(`不认识的参数 ${a}（mychrome help 看用法）`);
    }
    pos.push(a);
  }
  return { pos, flags };
}

function findControl() {
  const dirs = [process.env.MYCHROME_DATA, path.join(process.env.HOME || '', '.mintcli', 'plugin-data', 'my-chrome'), '/var/lib/mintcli/.mintcli/plugin-data/my-chrome'].filter(Boolean);
  for (const d of dirs) {
    try { const c = JSON.parse(fs.readFileSync(path.join(d, 'control.json'), 'utf8')); if (c && c.port && c.secret) return c; } catch {}
  }
  return null;
}
const NOT_RUNNING = '「我的 Chrome」插件没在运行。到 mintcli 的 设置 → 插件 里确认它是打开的，然后打开一次「我的 Chrome」插件页（会自动拉起服务）。';

async function call(tool, args) {
  const c = findControl();
  if (!c) die(NOT_RUNNING, 3);
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${c.port}/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mychrome-secret': c.secret },
      body: JSON.stringify({ tool, args }), signal: AbortSignal.timeout(180000) });
  } catch (e) {
    if (e.name === 'TimeoutError') die('操作超过 3 分钟没有结果，已放弃');
    die(NOT_RUNNING, 3);
  }
  if (res.status === 401) die(NOT_RUNNING, 3);
  return res.json();
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}
const target = (flags, ref) => ({ ref, text: flags.text, selector: flags.selector, xy: flags.xy });

function build(cmd, pos, flags) {
  const tab = flags.tab;
  switch (cmd) {
    case 'status': case 'tabs': case 'back': case 'forward': case 'reload': return { tab };
    case 'open': return { url: pos[0], focus: flags.focus };
    case 'goto': case 'navigate': return { url: pos[0], tab };
    case 'select': return { target: pos[0] ?? tab, focus: flags.focus };
    case 'close': return { target: pos[0] ?? tab };
    case 'snapshot': return { tab, interactive: flags.interactive, urls: flags.urls, max: flags.max };
    case 'click': case 'hover': return { tab, ...target(flags, pos[0]), double: flags.double, right: flags.right };
    case 'type': case 'fill': {
      if (!pos.length) die('要输入什么？用法：mychrome type <ref> <文字>  或  mychrome type <文字>');
      const hasRef = !flags.selector && pos.length >= 2;
      return { tab, ref: hasRef ? pos[0] : undefined, selector: flags.selector, value: hasRef ? pos.slice(1).join(' ') : pos.join(' '), append: flags.append, submit: flags.submit };
    }
    case 'key': case 'press': if (!pos[0]) die('要按哪个键？例：mychrome key Enter'); return { tab, key: pos[0] };
    case 'scroll': return { tab, amount: pos[0], ref: flags.at, selector: flags.selector, wheel: flags.wheel };
    case 'select-option': {
      const hasRef = !flags.selector;
      return { tab, ref: hasRef ? pos[0] : undefined, selector: flags.selector, values: hasRef ? pos.slice(1) : pos };
    }
    case 'text': return { tab, selector: flags.selector, max: flags.max };
    case 'html': return { tab, selector: flags.selector };
    case 'eval': {
      const code = pos.length && pos[0] !== '-' ? pos.join(' ') : readStdin();
      return { tab, code };
    }
    case 'screenshot': return { tab, full: flags.full, jpeg: flags.jpeg || /\.jpe?g$/i.test(pos[0] || flags.out || ''), hires: flags.hires };
    case 'wait': return { tab, ms: pos[0], text: flags.text, gone: flags.gone, url: flags.url, selector: flags.selector, timeout: flags.timeout };
    case 'dialog': return { tab, action: pos[0] || 'accept', value: pos[1] };
    case 'release': return { tab };
    case 'cdp': {
      if (!pos[0]) die('用法：mychrome cdp <方法> [\'{JSON 参数}\']');
      let params = {};
      if (pos[1]) { try { params = JSON.parse(pos[1]); } catch { die('参数不是合法的 JSON'); } }
      return { tab, method: pos[0], params };
    }
    default: die(`没有 ${cmd} 这个命令（mychrome help 看用法）`);
  }
}
const ALIAS = { navigate: 'goto', fill: 'type', press: 'key' };

// `mychrome snapshot | head` closes our stdout early: that is not an error.
process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); });

async function main() {
  const { pos, flags } = parse(process.argv.slice(2));
  const cmd = pos.shift();
  if (!cmd || cmd === 'help' || flags.help) { process.stdout.write(HELP + '\n'); return; }
  const args = build(cmd, pos, flags);
  const tool = ALIAS[cmd] || cmd;
  const r = await call(tool, args);

  if (r.ok && r.image) {
    const ext = r.image.mime === 'image/jpeg' ? 'jpg' : 'png';
    let file = (tool === 'screenshot' && pos[0]) || flags.out;
    if (!file) { const dir = path.join(os.tmpdir(), 'mychrome'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); file = path.join(dir, `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`); }
    file = path.resolve(file);
    fs.writeFileSync(file, Buffer.from(r.image.base64, 'base64'));
    delete r.image; r.file = file; r.text = `${r.text} → ${file}`;
  }
  if (r.ok && tool === 'html' && flags.out) {
    const file = path.resolve(flags.out);
    fs.writeFileSync(file, r.html);
    r.file = file; r.text = `HTML 已保存（${r.html.length} 字符）→ ${file}`;
  }
  delete r.html;
  if (flags.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else if (r.ok) process.stdout.write(String(r.text ?? '') + '\n');
  else process.stderr.write(`出错：${r.error}\n`);
  if (!r.ok) process.exit(r.code === 'browser_offline' ? 2 : 1);
}
main().catch((e) => die('mychrome 出错：' + (e && e.message || e)));
