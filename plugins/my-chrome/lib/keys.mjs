// Key names → the fields Input.dispatchKeyEvent needs.
const NAMED = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 }, Delete: { code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowDown: { code: 'ArrowDown', vk: 40 }, ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 }, PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 },
  Insert: { code: 'Insert', vk: 45 },
};
for (let i = 1; i <= 12; i++) NAMED['F' + i] = { code: 'F' + i, vk: 111 + i };
const ALIAS = { esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', ' ': 'Space', spacebar: 'Space', pgup: 'PageUp', pgdn: 'PageDown' };
const MODS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, win: 4, shift: 8 };
const MOD_KEYS = { 1: { key: 'Alt', code: 'AltLeft', vk: 18 }, 2: { key: 'Control', code: 'ControlLeft', vk: 17 }, 4: { key: 'Meta', code: 'MetaLeft', vk: 91 }, 8: { key: 'Shift', code: 'ShiftLeft', vk: 16 } };

/** "Control+Shift+a" → { modifiers, mods: [...], key: {key, code, vk, text} } */
export function parseKey(combo) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
  if (String(combo).endsWith('+') && String(combo).length > 1) parts.push('+');
  if (!parts.length) throw new Error('没有指定按键');
  const main = parts.pop();
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODS[m.toLowerCase()];
    if (!bit) throw new Error('不认识的修饰键：' + m);
    modifiers |= bit;
  }
  const named = Object.keys(NAMED).find((k) => k.toLowerCase() === main.toLowerCase()) || ALIAS[main.toLowerCase()];
  let key;
  if (named) key = { key: named, ...NAMED[named] };
  else if ([...main].length === 1) {
    const ch = main, up = ch.toUpperCase();
    const code = /[a-z]/i.test(ch) ? 'Key' + up : /[0-9]/.test(ch) ? 'Digit' + ch : '';
    const vk = /[a-z]/i.test(ch) ? up.charCodeAt(0) : /[0-9]/.test(ch) ? ch.charCodeAt(0) : 0;
    key = { key: modifiers & 8 ? up : ch, code, vk, text: modifiers & ~8 ? undefined : (modifiers & 8 ? up : ch) };
  } else throw new Error('不认识的按键：' + main + '（例：Enter、Escape、Tab、ArrowDown、Control+a）');
  const mods = [1, 2, 4, 8].filter((b) => modifiers & b).map((b) => MOD_KEYS[b]);
  return { modifiers, mods, key };
}
