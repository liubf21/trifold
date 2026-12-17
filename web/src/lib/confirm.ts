import { tr } from './i18n.ts';

/** Asks before something that is hard to undo or costs money. Escape, the backdrop and 取消 all mean no. */
export function confirmAction(title: string, action: string, detail = ''): Promise<boolean> {
  const dialog = document.createElement('dialog');
  dialog.className = 'tf-modal-backdrop tf-dialog tf-confirm';
  dialog.setAttribute('aria-label', title);
  const box = document.createElement('div');
  box.className = 'tf-modal';
  const add = (parent: HTMLElement, tag: string, text: string, className = '') => {
    const el = document.createElement(tag);
    el.textContent = text;
    el.className = className;
    parent.append(el);
    return el;
  };
  add(box, 'h2', title);
  if (detail) add(box, 'p', detail);
  const footer = add(box, 'footer', '');
  const cancel = add(footer, 'button', tr('取消'), 'tf-btn');
  const ok = add(footer, 'button', action, 'tf-btn tf-btn-primary');
  dialog.append(box);
  document.body.append(dialog);
  return new Promise(resolve => {
    ok.onclick = () => dialog.close('ok');
    cancel.onclick = () => dialog.close();
    dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
    // The page closes its own panels on Escape. This key belongs to the question.
    dialog.onkeydown = e => e.stopPropagation();
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'ok');
    };
    dialog.showModal();
    ok.focus();
  });
}
