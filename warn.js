// Red outline + one short line under a box that must be filled (save-fix, Masa 10 Dec).
// The line and the outline clear by themselves the moment the box gets a value.
export function warnField(field, text) {
  if (!field) return;
  const host = field.closest('label') || field.parentElement;
  host.classList.add('fld-bad');
  host.querySelector(':scope > .field-warn')?.remove();
  const line = document.createElement('span');
  line.className = 'field-warn';
  line.setAttribute('role', 'alert');
  line.textContent = text;
  host.appendChild(line);
  const clear = () => {
    if (String(field.value || '').trim() === '' || (field.type === 'number' && !(Number(field.value) > 0))) return;
    host.classList.remove('fld-bad');
    line.remove();
    field.removeEventListener('input', clear);
    field.removeEventListener('change', clear);
  };
  field.addEventListener('input', clear);
  field.addEventListener('change', clear);
}

export function clearWarns(root) {
  root.querySelectorAll('.fld-bad').forEach((n) => n.classList.remove('fld-bad'));
  root.querySelectorAll('.field-warn').forEach((n) => n.remove());
}
