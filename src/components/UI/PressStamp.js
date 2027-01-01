/**
 * Rubber-stamp flourish shown for a moment after a PDF export finishes.
 * Decorative only: hidden from assistive tech, ignores pointer events, and
 * removes itself. The "PDF ready" toast remains the accessible announcement.
 */
const STAMP_ID = 'press-stamp';
const STAMP_VISIBLE_MS = 1900;

export function showPressStamp(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || !doc.body) { return null; }
  doc.getElementById(STAMP_ID)?.remove();

  const stamp = doc.createElement('div');
  stamp.id = STAMP_ID;
  stamp.className = 'press-stamp';
  stamp.setAttribute('aria-hidden', 'true');

  const ring = doc.createElement('span');
  ring.className = 'press-stamp-ring';
  const top = doc.createElement('span');
  top.className = 'press-stamp-line press-stamp-line--top';
  top.textContent = 'Printed';
  const main = doc.createElement('span');
  main.className = 'press-stamp-line press-stamp-line--main';
  main.textContent = 'Ready to fold';
  const bottom = doc.createElement('span');
  bottom.className = 'press-stamp-line press-stamp-line--bottom';
  bottom.textContent = 'One sheet \u00b7 Eight pages';
  ring.append(top, main, bottom);
  stamp.appendChild(ring);
  doc.body.appendChild(stamp);

  const win = doc.defaultView;
  if (win) {
    win.setTimeout(() => stamp.remove(), STAMP_VISIBLE_MS);
  }
  return stamp;
}
