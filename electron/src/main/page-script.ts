/**
 * What Hermes runs inside a page it drives: finding elements, describing the page in a few lines,
 * and pulling rows of data out of repeated blocks.
 *
 * `installPageHelpers` is sent to the browser as source text, so it must stand alone: no imports,
 * nothing from outside its own body. It is written as a real function so it is type-checked and can
 * be tested in jsdom.
 */

export interface SnapshotItem {
  /** Present on elements that can be acted on: `hermes page click e12`. */
  ref?: string;
  kind: 'heading' | 'link' | 'button' | 'input' | 'select' | 'textarea' | 'text';
  /** What a person would call it: its label, its text. */
  name: string;
  level?: number;
  href?: string;
  /** For inputs: the type attribute. */
  type?: string;
  field?: string;
  value?: string;
  placeholder?: string;
  checked?: boolean;
  disabled?: boolean;
  options?: string[];
}

export interface PageSnapshot {
  title: string;
  url: string;
  items: SnapshotItem[];
  /** Items left out because of the limit. */
  more: number;
  /** Frames whose content is not described. */
  frames: number;
}

export interface FieldSpec {
  name: string;
  /** Inside the row. Empty: the row itself. */
  selector?: string;
  /** An attribute to read instead of the text; `html` for the inner HTML. */
  attr?: string;
}

export interface RepeatedBlock {
  selector: string;
  count: number;
  sample: string;
  fields: Array<{ selector: string; attr?: string; sample: string }>;
}

export interface PageHelpers {
  /** Set to false where there is no layout engine (tests): visibility is then read from styles only. */
  layout: boolean;
  snapshot: (options?: { scope?: string; max?: number; text?: boolean }) => PageSnapshot | { error: string };
  locate: (target: string) => { x: number; y: number; description: string } | { error: string };
  focus: (target: string) => { description: string } | { error: string };
  select: (target: string, value: string) => { description: string; value: string } | { error: string };
  text: (target?: string) => { text: string } | { error: string };
  html: (target?: string) => { text: string } | { error: string };
  extract: (selector: string, fields?: FieldSpec[], limit?: number) => { count: number; rows: Array<Record<string, string | null>> } | { error: string };
  lists: (max?: number) => { blocks: RepeatedBlock[] };
}

export function installPageHelpers(): void {
  const host = window as unknown as { __hermes?: PageHelpers };
  if (host.__hermes) return;

  const refs = new Map<string, Element>();
  const refOf = new WeakMap<Element, string>();
  let nextRef = 1;

  const clean = (text: string | null | undefined, max = 0) => {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    return max > 0 && value.length > max ? `${value.slice(0, max - 1)}…` : value;
  };

  const textOf = (element: Element) => {
    const rendered = (element as HTMLElement).innerText;
    return typeof rendered === 'string' ? rendered : element.textContent || '';
  };

  const isVisible = (element: Element) => {
    if (!element.isConnected) return false;
    if (api.layout && element.getClientRects().length === 0) return false;
    for (let node: Element | null = element; node; node = node.parentElement) {
      if ((node as HTMLElement).hidden) return false;
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (api.layout) break; // With a layout engine, the rectangles already said the ancestors are shown.
    }
    return true;
  };

  const INTERACTIVE =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [onclick], [contenteditable=""], [contenteditable=true]';

  const labelOf = (element: Element) => {
    const aria = element.getAttribute('aria-label');
    if (aria) return clean(aria, 80);
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ');
      if (clean(text)) return clean(text, 80);
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) {
      const label = element.labels && element.labels[0];
      if (label && clean(label.textContent)) return clean(label.textContent, 80);
      if (element instanceof HTMLInputElement && /^(submit|button|reset)$/i.test(element.type) && element.value) return clean(element.value, 80);
      return clean(element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('name') || '', 80);
    }
    const text = clean(textOf(element), 80);
    if (text) return text;
    const image = element.querySelector('img[alt]');
    return clean(image?.getAttribute('alt') || element.getAttribute('title') || '', 80);
  };

  const describe = (element: Element): SnapshotItem => {
    const tag = element.tagName.toLowerCase();
    const role = element.getAttribute('role') || '';
    const item: SnapshotItem = { kind: 'button', name: labelOf(element) };
    if (element instanceof HTMLInputElement) {
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (/^(submit|button|reset|image)$/.test(type)) {
        item.kind = 'button';
      } else {
        item.kind = 'input';
        item.type = type;
        if (type === 'checkbox' || type === 'radio') item.checked = element.checked;
        else if (type !== 'password' && element.value) item.value = clean(element.value, 60);
        if (element.placeholder) item.placeholder = clean(element.placeholder, 60);
      }
      if (element.name) item.field = element.name;
    } else if (element instanceof HTMLTextAreaElement) {
      item.kind = 'textarea';
      if (element.name) item.field = element.name;
      if (element.value) item.value = clean(element.value, 60);
      if (element.placeholder) item.placeholder = clean(element.placeholder, 60);
    } else if (element instanceof HTMLSelectElement) {
      item.kind = 'select';
      if (element.name) item.field = element.name;
      item.value = clean(element.selectedOptions[0]?.textContent || element.value, 60);
      item.options = Array.from(element.options)
        .slice(0, 12)
        .map((option) => clean(option.textContent, 40));
    } else if (tag === 'a' || role === 'link') {
      item.kind = 'link';
      const href = element.getAttribute('href');
      if (href) item.href = href.length > 120 ? `${href.slice(0, 119)}…` : href;
    }
    if ((element as HTMLButtonElement).disabled || element.getAttribute('aria-disabled') === 'true') item.disabled = true;
    return item;
  };

  const giveRef = (element: Element) => {
    let ref = refOf.get(element);
    if (!ref) {
      ref = `e${nextRef}`;
      nextRef += 1;
      refOf.set(element, ref);
      refs.set(ref, element);
    }
    return ref;
  };

  /** `e12` (from a snapshot), `text=Sign in`, or a CSS selector. */
  const resolve = (target: string): Element | { error: string } => {
    const wanted = String(target || '').trim();
    if (!wanted) return { error: 'No element given: use a ref from "hermes page snapshot" (e12), text=…, or a CSS selector.' };
    if (/^e\d+$/.test(wanted)) {
      const element = refs.get(wanted);
      if (!element) return { error: `No element ${wanted} on this page. Refs come from "hermes page snapshot" and end with the page.` };
      if (!element.isConnected) return { error: `Element ${wanted} is no longer on the page. Take a new snapshot.` };
      return element;
    }
    if (/^text=/i.test(wanted)) {
      const needle = clean(wanted.slice(5)).toLowerCase();
      if (!needle) return { error: 'text= needs some text.' };
      let best: Element | null = null;
      let bestScore = Infinity;
      const all = document.body ? document.body.querySelectorAll('*') : [];
      for (let index = 0; index < all.length; index += 1) {
        const element = all[index];
        if (/^(script|style|noscript|template)$/i.test(element.tagName)) continue;
        const own = clean(labelOf(element) || textOf(element)).toLowerCase();
        if (!own || !own.includes(needle) || !isVisible(element)) continue;
        // The exact text first, then the element that holds the least around it; what can be clicked wins.
        const score = (own === needle ? 0 : 1000) + own.length - (element.matches(INTERACTIVE) ? 500 : 0);
        if (score < bestScore) {
          best = element;
          bestScore = score;
        }
      }
      return best || { error: `No visible element with the text "${wanted.slice(5)}".` };
    }
    try {
      const matches = document.querySelectorAll(wanted);
      if (!matches.length) return { error: `No element matches "${wanted}".` };
      for (let index = 0; index < matches.length; index += 1) if (isVisible(matches[index])) return matches[index];
      return matches[0];
    } catch {
      return { error: `"${wanted}" is not a valid CSS selector.` };
    }
  };

  const shortDescription = (element: Element) => {
    const item = describe(element);
    return `${element.matches(INTERACTIVE) ? item.kind : element.tagName.toLowerCase()}${item.name ? ` "${item.name}"` : ''}`;
  };

  const escapeCss = (value: string) =>
    typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value.replace(/[^\w-]/g, (char) => `\\${char}`);

  /** Generated class names (hashes, state flags) make selectors that stop working on the next page. */
  const stableClasses = (element: Element) =>
    Array.from(element.classList)
      .filter((name) => name.length < 40 && !/\d{3,}|^(is|has|js)-|active|selected|hover|focus|open|first|last|odd|even/i.test(name))
      .slice(0, 2);

  const signature = (element: Element) => `${element.tagName.toLowerCase()}${stableClasses(element).map((name) => `.${escapeCss(name)}`).join('')}`;

  const pathTo = (element: Element) => {
    const parts: string[] = [];
    for (let node: Element | null = element; node && node !== document.body && node !== document.documentElement && parts.length < 4; node = node.parentElement) {
      if (node.id && /^[A-Za-z][\w-]*$/.test(node.id) && !/\d{3,}/.test(node.id)) {
        parts.unshift(`#${node.id}`);
        break;
      }
      parts.unshift(signature(node));
    }
    return parts.join(' > ');
  };

  const fieldValue = (element: Element | null, attr?: string) => {
    if (!element) return null;
    if (!attr) return clean(textOf(element));
    if (attr === 'html') return element.innerHTML;
    // The resolved address, not the attribute as written: a relative link is of no use outside the page.
    if ((attr === 'href' || attr === 'src') && typeof (element as any)[attr] === 'string' && (element as any)[attr]) return (element as any)[attr];
    return element.getAttribute(attr);
  };

  const api: PageHelpers = {
    layout: true,

    snapshot(options = {}) {
      let root: Element | null = document.body;
      if (options.scope) {
        const scoped = resolve(options.scope);
        if ('error' in scoped) return scoped;
        root = scoped;
      }
      const max = options.max && options.max > 0 ? options.max : 150;
      const items: SnapshotItem[] = [];
      let more = 0;
      const push = (item: SnapshotItem) => {
        if (items.length < max) items.push(item);
        else more += 1;
      };
      const walk = (element: Element, insideInteractive: boolean) => {
        const tag = element.tagName.toLowerCase();
        if (/^(script|style|noscript|template|svg|head)$/.test(tag) || !isVisible(element)) return;
        let inside = insideInteractive;
        if (/^h[1-6]$/.test(tag)) {
          const name = clean(textOf(element), 120);
          if (name) push({ kind: 'heading', level: Number(tag[1]), name });
        }
        if (!insideInteractive && element.matches(INTERACTIVE)) {
          push({ ref: giveRef(element), ...describe(element) });
          inside = true;
        } else if (options.text && !insideInteractive && !/^h[1-6]$/.test(tag)) {
          let own = '';
          for (let node = element.firstChild; node; node = node.nextSibling) if (node.nodeType === 3) own += node.nodeValue;
          const name = clean(own, 200);
          if (name.length > 1) push({ kind: 'text', name });
        }
        for (let child = element.firstElementChild; child; child = child.nextElementSibling) walk(child, inside);
      };
      if (root) walk(root, false);
      return { title: document.title, url: location.href, items, more, frames: document.querySelectorAll('iframe, frame').length };
    },

    locate(target) {
      const element = resolve(target);
      if ('error' in element) return element;
      if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center', inline: 'center' });
      // Only one page is driven: a link that would open a new tab opens here instead.
      element.closest('a[target]')?.removeAttribute('target');
      const rect = element.getBoundingClientRect();
      if (api.layout && (rect.width === 0 || rect.height === 0)) return { error: `${shortDescription(element)} is not visible, so it cannot be clicked.` };
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, description: shortDescription(element) };
    },

    focus(target) {
      const element = resolve(target);
      if ('error' in element) return element;
      if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center', inline: 'center' });
      const field = element as HTMLInputElement;
      if (typeof field.focus !== 'function') return { error: `${shortDescription(element)} cannot take text.` };
      field.focus();
      // What is typed next replaces what is there.
      if (typeof field.select === 'function') field.select();
      else if (field.isContentEditable) document.getSelection()?.selectAllChildren(field);
      return { description: shortDescription(element) };
    },

    select(target, value) {
      const element = resolve(target);
      if ('error' in element) return element;
      if (!(element instanceof HTMLSelectElement)) return { error: `${shortDescription(element)} is not a list of options.` };
      const wanted = clean(value).toLowerCase();
      const option = Array.from(element.options).find((candidate) => candidate.value === value || clean(candidate.textContent).toLowerCase() === wanted);
      if (!option) {
        const known = Array.from(element.options).slice(0, 12).map((candidate) => clean(candidate.textContent, 40));
        return { error: `No option "${value}". Options: ${known.join(', ')}` };
      }
      element.value = option.value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { description: shortDescription(element), value: clean(option.textContent, 60) };
    },

    text(target) {
      const element = target ? resolve(target) : document.body || document.documentElement;
      if ('error' in element) return element;
      // Lines are kept: they are what separates one row or paragraph from the next.
      const lines = textOf(element)
        .split('\n')
        .map((line) => line.replace(/[ \t\r\f\v ]+/g, ' ').trim());
      return { text: lines.filter((line, index) => line || (index > 0 && lines[index - 1])).join('\n').trim() };
    },

    html(target) {
      const element = target ? resolve(target) : document.documentElement;
      if ('error' in element) return element;
      return { text: element.outerHTML };
    },

    extract(selector, fields = [], limit = 0) {
      let matches: NodeListOf<Element>;
      try {
        matches = document.querySelectorAll(selector);
      } catch {
        return { error: `"${selector}" is not a valid CSS selector.` };
      }
      const rows: Array<Record<string, string | null>> = [];
      for (let index = 0; index < matches.length && (!limit || rows.length < limit); index += 1) {
        const row = matches[index];
        if (!fields.length) {
          const link = row.matches('a[href]') ? row : row.querySelector('a[href]');
          rows.push({ text: clean(textOf(row)), ...(link ? { link: fieldValue(link, 'href') } : {}) });
          continue;
        }
        const values: Record<string, string | null> = {};
        for (const field of fields) {
          let element: Element | null = row;
          if (field.selector) {
            try {
              element = row.querySelector(field.selector);
            } catch {
              return { error: `"${field.selector}" (field ${field.name}) is not a valid CSS selector.` };
            }
          }
          values[field.name] = fieldValue(element, field.attr);
        }
        rows.push(values);
      }
      return { count: matches.length, rows };
    },

    lists(max = 6) {
      const candidates: Array<RepeatedBlock & { score: number }> = [];
      const seen = new Set<string>();
      const parents = document.body ? [document.body, ...Array.from(document.body.querySelectorAll('*'))] : [];
      for (const parent of parents) {
        if (parent.childElementCount < 3 || /^(script|style|svg|select|head)$/i.test(parent.tagName)) continue;
        const groups = new Map<string, Element[]>();
        for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
          if (/^(script|style|br|hr|option)$/i.test(child.tagName)) continue;
          const key = signature(child);
          const group = groups.get(key);
          if (group) group.push(child);
          else groups.set(key, [child]);
        }
        groups.forEach((group, key) => {
          const shown = group.filter((item) => isVisible(item) && clean(textOf(item)).length > 0);
          if (shown.length < 3) return;
          const parentPath = pathTo(parent);
          const selector = parentPath ? `${parentPath} > ${key}` : key;
          if (seen.has(selector)) return;
          seen.add(selector);
          let count = shown.length;
          try {
            count = document.querySelectorAll(selector).length;
          } catch {
            return;
          }
          const first = shown[0];
          const length = shown.reduce((sum, item) => sum + Math.min(clean(textOf(item)).length, 300), 0) / shown.length;
          // Rows with several parts (a title, a price, a link) are data; a row of one-word links is a menu.
          const parts = first.querySelectorAll('*').length;
          const fields: RepeatedBlock['fields'] = [];
          const fieldSeen = new Set<string>();
          const addField = (fieldSelector: string, element: Element, attr?: string) => {
            const id = `${fieldSelector}@${attr || ''}`;
            const sample = clean(fieldValue(element, attr), 60);
            if (fieldSeen.has(id) || !sample || fields.length >= 8) return;
            fieldSeen.add(id);
            fields.push({ selector: fieldSelector, ...(attr ? { attr } : {}), sample });
          };
          const descendants = first.querySelectorAll('*');
          for (let index = 0; index < descendants.length && fields.length < 8; index += 1) {
            const element = descendants[index];
            const twins = element.parentElement ? Array.from(element.parentElement.children).filter((sibling) => signature(sibling) === signature(element)) : [];
            // Cells of a table row all look alike: tell them apart by position.
            const own =
              twins.length > 1 && element.parentElement
                ? `${element.tagName.toLowerCase()}:nth-child(${Array.from(element.parentElement.children).indexOf(element) + 1})`
                : signature(element);
            if (element.matches('a[href]')) addField(own, element, 'href');
            if (element.matches('img[src]')) addField(own, element, 'src');
            let hasOwnText = false;
            for (let node = element.firstChild; node; node = node.nextSibling) if (node.nodeType === 3 && clean(node.nodeValue)) hasOwnText = true;
            if (hasOwnText) addField(own, element);
          }
          candidates.push({ selector, count, sample: clean(textOf(first), 120), fields, score: count * Math.min(length, 300) * (1 + Math.min(parts, 10) / 5) });
        });
      }
      candidates.sort((a, b) => b.score - a.score);
      return { blocks: candidates.slice(0, max > 0 ? max : 6).map(({ score: _score, ...block }) => block) };
    },
  };

  Object.defineProperty(host, '__hermes', { value: api, enumerable: false, configurable: true });
}

/** The helpers as a script for `Runtime.evaluate`: installs them once per document. */
export const PAGE_HELPERS_SOURCE = `(${installPageHelpers.toString()})()`;
