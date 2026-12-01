// Small DOM helpers for the committee viewer. Text goes in through textContent only (never innerHTML).
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Props = { className?: string; text?: string; attrs?: Record<string, string> };

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  for (const [k, v] of Object.entries(props.attrs ?? {})) node.setAttribute(k, v);
  for (const c of children) if (c !== null) node.append(c);
  return node;
}

export const h3 = (text: string) => el('h3', { className: 'text-lg mt-6 mb-2', text });

/** A definition list; empty values are left out. */
export function facts(pairs: [string, string | null | undefined][]): HTMLDListElement {
  return el('dl', { className: 'grid sm:grid-cols-2 gap-x-6 gap-y-2 text-sm' }, ...pairs.filter(([, v]) => v).map(([k, v]) =>
    el('div', {}, el('dt', { className: 'text-xs font-display font-bold text-navy uppercase tracking-wider', text: k }),
      el('dd', { className: 'whitespace-pre-wrap', text: v! }))));
}

const BTN = {
  primary: 'px-4 py-2 rounded-lg bg-orange text-white font-display font-bold text-sm disabled:opacity-50',
  outline: 'px-3 py-1.5 rounded-lg border-2 border-navy text-navy font-display font-bold text-xs disabled:opacity-50',
};

let buttonError: (e: unknown) => void = () => {};
/** Where a failed button action goes (the viewer shows it in #ev-error, or locks on 401). */
export function onButtonError(handler: (e: unknown) => void): void { buttonError = handler; }
/** For handlers with their own catch: hand the error to the same place (a 401 locks the viewer). */
export const actionError = (e: unknown): void => buttonError(e);

export function button(text: string, onClick: (b: HTMLButtonElement) => unknown, variant: keyof typeof BTN = 'outline'): HTMLButtonElement {
  const b = el('button', { className: BTN[variant], text, attrs: { type: 'button' } });
  b.addEventListener('click', async () => {
    b.disabled = true;
    try { await onClick(b); } catch (e) { buttonError(e); } finally { b.disabled = false; }
  });
  return b;
}

export const textarea = (label: string, rows = 4) => {
  const id = `ev-ta-${Math.random().toString(36).slice(2)}`;
  const ta = el('textarea', { className: 'w-full border-2 border-rule focus:border-navy rounded-md px-3 py-2 text-sm', attrs: { id, rows: String(rows), autocomplete: 'off' } });
  return { ta, wrap: el('div', {}, el('label', { className: 'block text-xs font-display font-bold text-navy uppercase tracking-wider mb-1', text: label, attrs: { for: id } }), ta) };
};

export function select(options: [string, string][], label: string): { sel: HTMLSelectElement; wrap: HTMLElement } {
  const id = `ev-sel-${Math.random().toString(36).slice(2)}`;
  const sel = el('select', { className: 'border-2 border-rule rounded-md px-2 py-1.5 text-sm', attrs: { id } },
    ...options.map(([v, t]) => el('option', { text: t, attrs: { value: v } })));
  return { sel, wrap: el('span', { className: 'inline-flex items-center gap-2' }, el('label', { className: 'text-xs font-bold text-navy', text: label, attrs: { for: id } }), sel) };
}

/** Status line under an action: ok = neutral, else the error style. */
export function say(box: HTMLElement, msg: string, ok = true): void {
  box.textContent = msg;
  box.className = `mt-2 p-2 rounded text-sm ${ok ? 'bg-brand-bg' : 'bg-error text-white'}`;
  box.hidden = !msg;
}

export const statusBox = () => { const b = el('p', { attrs: { role: 'status' } }); b.hidden = true; return b; };
