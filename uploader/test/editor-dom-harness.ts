// The editor integration tests need tree/event/focus semantics, not a browser
// renderer. Parse the actual static markup; keep dialog close events queued so
// a jump can reveal an accidental late focus restoration. Browser verification
// remains responsible for native layout, inertness, and assistive technology.
export class EditorEvent {
  target: EditorElement | null = null;
  currentTarget: EditorElement | null = null;
  defaultPrevented = false;
  propagationStopped = false;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly detail: number;

  constructor(readonly type: string, options: { bubbles?: boolean; cancelable?: boolean; key?: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; repeat?: boolean; isComposing?: boolean; detail?: number } = {}) {
    this.bubbles = options.bubbles ?? false;
    this.cancelable = options.cancelable ?? false;
    this.key = options.key ?? '';
    this.shiftKey = options.shiftKey ?? false;
    this.ctrlKey = options.ctrlKey ?? false;
    this.metaKey = options.metaKey ?? false;
    this.altKey = options.altKey ?? false;
    this.repeat = options.repeat ?? false;
    this.isComposing = options.isComposing ?? false;
    this.detail = options.detail ?? 0;
  }

  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

interface DomState {
  activeElement: EditorElement | null;
  closeEvents: (() => void)[];
}

const dataKey = (name: string) => name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const decode = (text: string) => text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, value: string) => {
  if (value.startsWith('#x')) return String.fromCodePoint(parseInt(value.slice(2), 16));
  if (value.startsWith('#')) return String.fromCodePoint(parseInt(value.slice(1), 10));
  return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' } as Record<string, string>)[value] ?? value;
});
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export class EditorElement {
  readonly attrs: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly childNodes: EditorElement[] = [];
  parentElement: EditorElement | null = null;
  private readonly listeners = new Map<string, ((event: EditorEvent) => void)[]>();
  private ownText = '';
  private inputValue = '';
  private previousFocus: EditorElement | null = null;
  checked = false;
  readOnly = false;
  target = '';
  rel = '';
  returnValue = '';
  selectionStart = 0;
  selectionEnd = 0;

  // `rawText` is provenance, not shape: only the innerHTML path's inert script
  // element sets it, and only that element serializes its text unescaped.
  constructor(readonly tagName: string, private readonly state: DomState, private readonly rawText = false) {}

  get children() { return this.childNodes.filter((child) => child.tagName !== '#TEXT'); }
  get firstChild(): EditorElement | null { return this.childNodes[0] ?? null; }
  get parentNode() { return this.parentElement; }
  get isConnected(): boolean { return this.tagName === '#DOCUMENT' || (this.parentElement?.isConnected ?? false); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(value: string) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value: string) { this.setAttribute('class', value); }
  get value() { return this.inputValue; }
  set value(value: unknown) { this.inputValue = String(value); }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value: boolean) { this.toggleAttribute('hidden', value); }
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value: boolean) { this.toggleAttribute('disabled', value); }
  get open() { return this.hasAttribute('open'); }
  set open(value: boolean) { this.toggleAttribute('open', value); }
  get tabIndex() { return Number(this.getAttribute('tabindex') ?? (/^(BUTTON|INPUT|TEXTAREA|SELECT|SUMMARY|A)$/.test(this.tagName) ? 0 : -1)); }
  set tabIndex(value: number) { this.setAttribute('tabindex', String(value)); }
  get href() { return this.getAttribute('href') ?? ''; }
  set href(value: string) { this.setAttribute('href', value); }
  get type() { return this.getAttribute('type') ?? ''; }
  set type(value: string) { this.setAttribute('type', value); }
  get title() { return this.getAttribute('title') ?? ''; }
  set title(value: string) { this.setAttribute('title', value); }
  get src() { return this.getAttribute('src') ?? ''; }
  set src(value: string) { this.setAttribute('src', value); }
  get alt() { return this.getAttribute('alt') ?? ''; }
  set alt(value: string) { this.setAttribute('alt', value); }
  get lang() { return this.getAttribute('lang') ?? ''; }
  set lang(value: string) { this.setAttribute('lang', value); }
  get textContent(): string { return this.ownText + this.childNodes.map((child) => child.textContent).join(''); }
  set textContent(value: string) { this.replaceChildren(); this.ownText = String(value); }
  get innerHTML(): string {
    // A browser serializes script text without escaping it.
    return this.rawText ? this.textContent : escape(this.ownText) + this.childNodes.map((child) => child.outerHTML).join('');
  }
  set innerHTML(value: string) { this.replaceChildren(); parseMarkup(String(value), this, this.state); }
  get outerHTML(): string {
    if (this.tagName === '#TEXT') return escape(this.textContent);
    const attrs = Object.entries(this.attrs).map(([key, value]) => ` ${key}="${escape(value)}"`).join('');
    return `<${this.tagName.toLowerCase()}${attrs}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }

  readonly classList = {
    contains: (name: string) => this.className.split(/\s+/).includes(name),
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
    remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter((name) => !names.includes(name)).join(' '); },
    toggle: (name: string, force?: boolean) => {
      const on = force ?? !this.classList.contains(name);
      if (on) this.classList.add(name); else this.classList.remove(name);
      return on;
    },
  };

  setAttribute(name: string, value: string) {
    this.attrs[name] = String(value);
    if (name.startsWith('data-')) this.dataset[dataKey(name)] = String(value);
    if (name === 'value') this.value = value;
  }
  getAttribute(name: string): string | null {
    return name.startsWith('data-') ? this.dataset[dataKey(name)] ?? null : this.attrs[name] ?? null;
  }
  hasAttribute(name: string) { return this.getAttribute(name) !== null; }
  removeAttribute(name: string) { delete this.attrs[name]; if (name.startsWith('data-')) delete this.dataset[dataKey(name)]; }
  toggleAttribute(name: string, on: boolean) { if (on) this.setAttribute(name, ''); else this.removeAttribute(name); }

  appendChild(child: EditorElement) { child.remove(); child.parentElement = this; this.childNodes.push(child); return child; }
  prepend(child: EditorElement) { child.remove(); child.parentElement = this; this.childNodes.unshift(child); }
  append(...children: (EditorElement | string)[]) {
    for (const child of children) {
      if (typeof child !== 'string') this.appendChild(child);
      else { const text = new EditorElement('#TEXT', this.state); text.textContent = child; this.appendChild(text); }
    }
  }
  after(...children: EditorElement[]) {
    const parent = this.parentElement;
    if (!parent) return;
    let anchor: EditorElement = this;
    for (const child of children) {
      if (child === anchor) continue;
      child.remove(); child.parentElement = parent;
      parent.childNodes.splice(parent.childNodes.indexOf(anchor) + 1, 0, child);
      anchor = child;
    }
  }
  replaceChildren(...children: EditorElement[]) {
    for (const child of this.childNodes) child.parentElement = null;
    this.childNodes.length = 0;
    this.ownText = '';
    for (const child of children) this.appendChild(child);
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  contains(target: EditorElement | null): boolean { return target === this || this.childNodes.some((child) => child.contains(target)); }
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const child = part.lastIndexOf('>');
      if (child !== -1) {
        return this.matches(part.slice(child + 1)) && (this.parentElement?.matches(part.slice(0, child)) ?? false);
      }
      let rest = part.trim();
      const negatives = [...rest.matchAll(/:not\(([^)]+)\)/g)];
      if (negatives.some((match) => this.matches(match[1]!))) return false;
      rest = rest.replace(/:not\([^)]+\)/g, '');
      if (rest.includes(':disabled')) { if (!this.disabled) return false; rest = rest.replace(':disabled', ''); }
      const attributes = [...rest.matchAll(/\[([^\]=\s]+)(?:\s*=\s*["']?([^\]"']*)["']?)?\]/g)];
      if (attributes.some((match) => match[2] === undefined ? !this.hasAttribute(match[1]!) : this.getAttribute(match[1]!) !== match[2])) return false;
      rest = rest.replace(/\[[^\]]+\]/g, '');
      const id = rest.match(/#([\w-]+)/)?.[1];
      if (id && this.id !== id) return false;
      const classes = [...rest.matchAll(/\.([\w-]+)/g)].map((match) => match[1]!);
      if (classes.some((name) => !this.classList.contains(name))) return false;
      rest = rest.replace(/[#.][\w-]+/g, '');
      return rest === '' || rest === '*' || rest.toUpperCase() === this.tagName;
    });
  }
  closest(selector: string): EditorElement | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector: string): EditorElement[] {
    const found: EditorElement[] = [];
    for (const child of this.children) {
      if (child.matches(selector)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  /** querySelector('#' + id) for a plain id, without matching every selector part on every element. */
  findById(id: string): EditorElement | null {
    for (const child of this.childNodes) {
      if (child.tagName === '#TEXT') continue;
      if (child.id === id) return child;
      const found = child.findById(id);
      if (found) return found;
    }
    return null;
  }
  getClientRects() { return this.closest('[hidden]') ? [] : [{}]; }
  get offsetParent(): EditorElement | null { return this.closest('[hidden]') ? null : this.parentElement; }
  focus() { if (!this.disabled && !this.closest('[hidden]') && !this.closest('dialog:not([open])')) this.state.activeElement = this; }
  scrollIntoView() {}
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
  addEventListener(type: string, callback: (event: EditorEvent) => void) {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], callback]);
  }
  removeEventListener(type: string, callback: (event: EditorEvent) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((listener) => listener !== callback));
  }
  dispatchEvent(event: EditorEvent) {
    event.target ??= this;
    event.currentTarget = this;
    for (const callback of this.listeners.get(event.type) ?? []) callback(event);
    if (event.bubbles && !event.propagationStopped) this.parentElement?.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  fire(type: string, options: { key?: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; repeat?: boolean; isComposing?: boolean; detail?: number } = {}) {
    const event = new EditorEvent(type, { bubbles: true, cancelable: true, ...options });
    this.dispatchEvent(event);
    if (type === 'keydown' && event.key === 'Escape' && !event.defaultPrevented) {
      const dialog = this.closest('dialog');
      if (dialog?.open && dialog.dispatchEvent(new EditorEvent('cancel', { cancelable: true }))) dialog.close();
    }
    return event;
  }
  click() { if (!this.disabled) this.fire('click'); }
  showModal() {
    this.previousFocus = this.state.activeElement;
    this.open = true;
    (this.querySelector('[autofocus]') ?? this.querySelector('button, input, a[href]') ?? this).focus();
  }
  close() {
    if (!this.open) return;
    this.open = false;
    // A closed dialog is not rendered: whatever it held loses focus, and the
    // opener gets it back only if it can still take it (not disabled or gone).
    if (this.state.activeElement && this.contains(this.state.activeElement)) this.state.activeElement = null;
    this.previousFocus?.focus();
    this.state.closeEvents.push(() => this.dispatchEvent(new EditorEvent('close')));
  }
}

interface ScriptElement { src: string | null; text: string }

// One left-to-right pass over the original markup; nothing is rewritten, so
// pieces around a skipped comment or script can never join into new markup.
// `pageScripts` decides what a terminated script start tag does: with a
// collector (a page load) the element is skipped and recorded; without one (an
// innerHTML assignment) it becomes an inert node in the tree, as in a browser.
// Its presence, never its length, selects the mode: an empty collector is a
// page load.
function parseMarkup(markup: string, root: EditorElement, state: DomState, pageScripts?: ScriptElement[]) {
  const stack = [root];
  const tokens = /<[^>]+>|[^<]+/y;
  let run = '';
  const flush = () => {
    if (!run) return;
    const text = new EditorElement('#TEXT', state);
    text.textContent = decode(run);
    stack.at(-1)!.appendChild(text);
    run = '';
  };
  const attributesOf = (token: string, tag: string) => {
    const attributes = token.slice(tag.length + 1).replace(/\/?\s*>$/, '');
    return [...attributes.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g)]
      .map((attr) => [attr[1]!, decode(attr[2] ?? attr[3] ?? attr[4] ?? '')] as const);
  };
  // The script end tag is exactly these nine characters, in any ASCII case.
  const scriptEnd = (from: number) => {
    for (let at = markup.indexOf('</', from); at >= 0; at = markup.indexOf('</', at + 1)) {
      if (markup.slice(at, at + 9).toLowerCase() === '</script>') return at;
    }
    return -1;
  };
  let cursor = 0;
  while (cursor < markup.length) {
    if (markup.startsWith('<!--', cursor)) {
      const end = markup.indexOf('-->', cursor + 4);
      if (end >= 0) { cursor = end + 3; continue; }
    }
    tokens.lastIndex = cursor;
    const token = tokens.exec(markup)?.[0];
    if (token === undefined) { flush(); cursor++; continue; }
    cursor += token.length;
    if (!token.startsWith('<')) { run += token; continue; }
    const tag = token.match(/^<([\w-]+)/)?.[1];
    if (tag?.toLowerCase() === 'script') {
      const end = scriptEnd(cursor);
      if (end >= 0) {
        if (pageScripts) {
          pageScripts.push({ src: attributesOf(token, tag).findLast(([name]) => name === 'src')?.[1] ?? null, text: markup.slice(cursor, end) });
          cursor = end + 9;
          continue;
        }
        // innerHTML: an inert script node, appended at the current position
        // after flushing the pending text run, with its source as one raw text
        // child. It is not pushed on the open-element stack.
        flush();
        const element = new EditorElement(tag.toUpperCase(), state, true);
        for (const [name, value] of attributesOf(token, tag)) element.setAttribute(name, value);
        const source = markup.slice(cursor, end);
        if (source) {
          const text = new EditorElement('#TEXT', state);
          text.textContent = source;
          element.appendChild(text);
        }
        stack.at(-1)!.appendChild(element);
        cursor = end + 9;
        continue;
      }
    }
    flush();
    if (token.startsWith('<!')) continue;
    if (token.startsWith('</')) {
      const name = token.slice(2, -1).trim().toUpperCase();
      const index = stack.findLastIndex((element) => element.tagName === name);
      if (index > 0) stack.length = index;
      continue;
    }
    if (!tag) continue;
    const element = new EditorElement(tag.toUpperCase(), state);
    for (const [name, value] of attributesOf(token, tag)) element.setAttribute(name, value);
    stack.at(-1)!.appendChild(element);
    if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tag) && !token.endsWith('/>')) stack.push(element);
  }
  flush();
}

export function editorDocument(markup: string) {
  const state: DomState = { activeElement: null, closeEvents: [] };
  const root = new EditorElement('#DOCUMENT', state);
  const scripts: ScriptElement[] = [];
  parseMarkup(markup, root, state, scripts);
  const created: EditorElement[] = [];
  return {
    document: {
      hidden: false,
      documentElement: { lang: root.querySelector('html')?.getAttribute('lang') || 'en' },
      // A browser moves focus away from an element that leaves the document;
      // a removed or replaced node must not keep reading as focused.
      get activeElement() {
        // Walk up, not down: the editor reads focus often and its tree is large.
        let node = state.activeElement;
        while (node && node !== root) node = node.parentElement;
        return node === root ? state.activeElement : null;
      },
      get body() { return root.querySelector('body'); },
      // The editor looks ids up constantly; a plain id takes the early-exit walk.
      getElementById: (id: string) => (/^[\w-]+$/.test(id) ? root.findById(id) : root.querySelector('#' + id)),
      querySelector: (selector: string) => root.querySelector(selector),
      querySelectorAll: (selector: string) => root.querySelectorAll(selector),
      addEventListener: root.addEventListener.bind(root),
      removeEventListener: root.removeEventListener.bind(root),
      dispatchEvent: root.dispatchEvent.bind(root),
      createElement: (tag: string) => { const element = new EditorElement(tag.toUpperCase(), state); created.push(element); return element; },
      // SVG icons: the element keeps its tag like any other; no namespace semantics are modelled.
      createElementNS: (_namespace: string, tag: string) => { const element = new EditorElement(tag.toUpperCase(), state); created.push(element); return element; },
      createTextNode: (text: string) => { const element = new EditorElement('#TEXT', state); element.textContent = text; return element; },
    },
    created,
    /** Script elements of the parsed document, in document order. They are not in the tree. */
    scripts: scripts as readonly ScriptElement[],
    flushDialogEvents() { for (const event of state.closeEvents.splice(0)) event(); },
  };
}

/**
 * The one way a story is published from the editor (issue #568): Publish in
 * the command bar opens the publish dialog, and only that dialog's own Publish
 * button confirms. Every publishing click in the editor suites goes through
 * here, so a flow that skipped the dialog, or opened one that cannot be
 * confirmed, fails at the click. `choose` runs on the open dialog first (to
 * select languages). Confirmation settles pending gallery edits before it
 * saves: await the suite's own settle before reading what was sent.
 */
export function publishThroughDialog(el: (id: string) => EditorElement, choose?: (dialog: EditorElement) => void): EditorElement {
  el('publishBtn').click();
  const dialog = el('publishDialog');
  if (!dialog.open) throw new Error('Publish did not open the publish dialog: ' + el('actionError').textContent);
  choose?.(dialog);
  const confirm = el('publishDialogConfirm');
  if (confirm.disabled) throw new Error('The publish dialog cannot be confirmed: ' + el('publishDialogStatus').textContent);
  confirm.click();
  return dialog;
}
