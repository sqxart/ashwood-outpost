export class Element {
  constructor(tag, parent = null, id = '', className = '') {
    Object.assign(this, { tag, id, className, parentElement: null, children: [],
      dataset: {}, style: {}, attributes: {}, hidden: false, disabled: false, words: '', width: 184, height: 184 });
    this.classList = {
      contains: key => this.className.split(' ').includes(key),
      toggle: (key, value) => {
        const classes = new Set(this.className.split(' ').filter(Boolean));
        if (value) classes.add(key);
        else classes.delete(key);
        this.className = [...classes].join(' ');
      },
    };
    parent?.append(this);
  }
  get textContent() { return [this.words, ...this.children.map(child => child.textContent)].join(''); }
  set textContent(value) { this.replaceChildren(); this.words = String(value); }
  get firstChild() { return this.children[0] ?? null; }
  appendChild(child) { this.insertBefore(child, null); return child; }
  append(...children) { for (const child of children) this.appendChild(child); }
  after(node) {
    const siblings = this.parentElement.children;
    this.parentElement.insertBefore(node, siblings[siblings.indexOf(this) + 1] ?? null);
  }
  insertBefore(child, before) {
    child.remove();
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, child);
    child.parentElement = this;
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.words = '';
    this.append(...children);
  }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  getAttribute(key) { return this.attributes[key] ?? null; }
  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector === '[hidden]') return this.hidden;
    if (selector === 'dialog[open]') return this.tag === 'dialog' && this.open;
    if (selector === '[aria-pressed="true"]') return this.getAttribute('aria-pressed') === 'true';
    return this.tag === selector;
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  querySelectorAll(selector) {
    const [ancestor, descendant] = selector.split(' ');
    if (descendant) return this.querySelector(ancestor)?.querySelectorAll(descendant) ?? [];
    return this.children.flatMap(child => [
      ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  getBoundingClientRect() {
    return this.closest('[hidden]') ? { width: 0, height: 0 } : { width: this.width, height: this.height };
  }
  getContext() { return this.context; }
  focus() { this.focused = true; }
}
