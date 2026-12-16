// Turns Chrome's accessibility tree into a compact text outline the agent can read, with stable
// [ref=eN] handles on everything it can act on. A ref maps to a DOM backendNodeId, which stays the
// same for the life of the element, so a ref stays valid across snapshots until the page navigates.

const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'listbox', 'textarea', 'DisclosureTriangle',
  'PopUpButton', 'ColorWell', 'Date', 'DateTime', 'InputTime', 'ComboBoxMenuButton', 'ComboBoxSelect', 'ToggleButton']);
// Containers worth a line of their own even without a name (they give the page its shape).
const STRUCTURE = new Set(['list', 'listitem', 'table', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader', 'navigation', 'main', 'banner',
  'contentinfo', 'complementary', 'form', 'search', 'dialog', 'alertdialog', 'alert', 'article', 'heading', 'figure', 'tablist',
  'tabpanel', 'menu', 'menubar', 'toolbar', 'tree', 'grid', 'img', 'image', 'status', 'progressbar', 'meter', 'separator']);
// Roles whose accessible name is just their own contents: showing it would print everything twice.
const NAME_IS_CONTENT = new Set(['row', 'cell', 'gridcell', 'listitem', 'columnheader', 'rowheader', 'list', 'table', 'grid', 'article', 'figure', 'status', 'alert']);
const SKIP_SUBTREE = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
const FLAGS = ['disabled', 'checked', 'selected', 'expanded', 'pressed', 'required', 'invalid', 'focused', 'readonly'];

const clean = (s, max = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
};
const quote = (s) => JSON.stringify(s);

function props(node) {
  const out = {};
  for (const p of node.properties || []) out[p.name] = p.value ? p.value.value : undefined;
  return out;
}

/**
 * @param nodes   AXNode[] from Accessibility.getFullAXTree
 * @param refs    { byBackend: Map<backendNodeId, ref>, byRef: Map<ref, info>, next: number } (mutated)
 * @param opts    { interactiveOnly, urls, frames: Map<backendNodeId, string[]> (pre-rendered iframe content) }
 * @returns string[] lines
 */
export function renderTree(nodes, refs, opts = {}) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  if (!root) return [];
  const flat = [];

  const refFor = (node, role, name) => {
    const id = node.backendDOMNodeId;
    if (id == null) return null;
    let ref = refs.byBackend.get(id);
    if (!ref) { ref = 'e' + refs.next++; refs.byBackend.set(id, ref); }
    refs.byRef.set(ref, { backendNodeId: id, role, name });
    return ref;
  };

  // Returns the lines for this node's subtree, already indented relative to `depth`.
  // ctx.said: text the ancestors already show (so it is not repeated); ctx.field: inside a text
  // field, whose inner editable boxes are not separate controls; ctx.select: inside a native <select>,
  // whose options are picked with select-option rather than clicked.
  const walk = (node, depth, ctx) => {
    if (!node) return [];
    let role = node.role ? String(node.role.value) : '';
    if (SKIP_SUBTREE.has(role)) return [];
    const kids = (d, c) => (node.childIds || []).flatMap((id) => walk(byId.get(id), d, c));
    if (node.ignored) return kids(depth, ctx);
    const parentName = ctx.said;

    const name = clean(node.name && node.name.value);
    const pad = '  '.repeat(depth);
    if (role === 'StaticText') {
      if (!name || (parentName && parentName.includes(name.replace(/…$/, '')))) return [];
      return [`${pad}- text: ${quote(name)}`];
    }

    const p = props(node);
    if (role === 'MenuListPopup') return kids(depth, { ...ctx, select: true });
    const editable = p.editable === 'plaintext' || p.editable === 'richtext';
    const isFrame = role === 'Iframe' || role === 'IframePresentational';
    const interactive = !isFrame && role !== 'RootWebArea' && (ctx.select ? false : INTERACTIVE.has(role) || (!ctx.field && (p.focusable === true || editable)));
    if (interactive && editable && (role === 'generic' || role === 'none' || role === 'paragraph')) role = 'editable';
    // Named landmarks and regions are worth a line; anonymous wrappers and layout tables are not.
    const keep = interactive || isFrame || STRUCTURE.has(role) || role === 'option' || (name && ['region', 'group', 'radiogroup', 'tabpanel', 'application', 'document', 'note', 'definition', 'term', 'math', 'time', 'code', 'blockquote', 'caption', 'LabelText', 'Legend', 'DescriptionListTerm', 'DescriptionListDetail', 'Abbr'].includes(role));
    if (!keep) return kids(depth, ctx);

    let line = `${pad}- ${isFrame ? 'iframe' : role}`;
    const nameAt = line.length;
    if (name) line += ' ' + quote(name);
    if (role === 'heading' && p.level) line += ` [level=${p.level}]`;
    for (const f of FLAGS) {
      const v = p[f];
      if (v === true || v === 'true') line += ` [${f}]`;
      else if (f === 'checked' && v === 'mixed') line += ' [checked=mixed]';
      else if (f === 'expanded' && v === false) line += ' [collapsed]';
      else if (f === 'invalid' && v && v !== 'false') line += ' [invalid]';
    }
    let ref = null;
    if (interactive || isFrame) { ref = refFor(node, role, name); if (ref) line += ` [ref=${ref}]`; }
    const value = clean(node.value && node.value.value, 300);
    const hasValue = Boolean(value && value !== name);
    if (opts.urls && role === 'link' && p.url) line += ` → ${clean(p.url, 300)}`;
    if (hasValue) line += `: ${quote(value)}`;

    const contentNamed = !interactive && NAME_IS_CONTENT.has(role);
    let childLines = kids(depth + 1, { said: contentNamed ? '' : `${name} ${hasValue ? value : ''}`, field: ctx.field || (interactive && editable), select: ctx.select });
    if (isFrame && opts.frames && opts.frames.has(node.backendDOMNodeId)) {
      const inner = opts.frames.get(node.backendDOMNodeId);
      childLines = inner.map((l) => pad + '  ' + l);
      if (inner.length) flat.push(line.trim() + ':', ...inner.map((l) => '  ' + l));
    }
    if (contentNamed && name) {
      // Plain-text contents: the name alone says it. Anything richer: the children say it, drop the name.
      if (childLines.every((l) => /^\s*- text: /.test(l))) childLines = [];
      else line = line.slice(0, nameAt) + line.slice(nameAt + 1 + quote(name).length);
    }
    if (ref && interactive) flat.push(line.trim());
    // A bare structural container with nothing inside says nothing: drop it.
    if (!interactive && !isFrame && !name && !childLines.length && role !== 'separator' && role !== 'img' && role !== 'image') return [];
    return [line + (childLines.length && !hasValue ? ':' : ''), ...childLines];
  };

  const lines = walk(root, 0, { said: '', field: false, select: false });
  return opts.interactiveOnly ? flat : lines;
}

/** Backend node ids of iframe elements in this tree, in document order. */
export function iframeNodes(nodes) {
  return nodes.filter((n) => !n.ignored && n.role && (n.role.value === 'Iframe' || n.role.value === 'IframePresentational') && n.backendDOMNodeId != null)
    .map((n) => n.backendDOMNodeId);
}

export function newRefs() { return { byBackend: new Map(), byRef: new Map(), next: 1 }; }
