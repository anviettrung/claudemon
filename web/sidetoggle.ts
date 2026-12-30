// Máy tính: ẩn / hiện thanh bên để tập trung vào khung chính; nhớ trên thiết bị này. Bấm Ctrl+B, nút ở thanh trên của
// khung chat (#sideToggle), hoặc nút cùng kiểu ở đầu các trang phủ lên khung chat (Trợ lý, Nhật ký, Thói quen, Task).
const SIDE_KEY = 'claudemon:sideHidden';
const app = () => document.getElementById('app')!;
const isHidden = () => app().classList.contains('side-hidden');

function label(btn: HTMLElement) {
  const text = isHidden() ? 'Hiện thanh bên' : 'Ẩn thanh bên';
  btn.title = `${text} (Ctrl+B)`;
  btn.setAttribute('aria-label', text);
  btn.setAttribute('aria-expanded', String(!isHidden()));
}

function setSideHidden(hidden: boolean) {
  app().classList.toggle('side-hidden', hidden);
  document.querySelectorAll<HTMLElement>('.side-toggle').forEach(label);
  try {
    localStorage.setItem(SIDE_KEY, hidden ? '1' : '');
  } catch {}
}

// Nút cho đầu trang phủ: bản sao nút của khung chat (cùng hình, ẩn trên điện thoại nhờ .desk-only).
export function sideToggleButton(): HTMLButtonElement {
  const btn = document.getElementById('sideToggle')!.cloneNode(true) as HTMLButtonElement;
  btn.removeAttribute('id');
  btn.onclick = () => setSideHidden(!isHidden());
  label(btn);
  return btn;
}

export function setupSideToggle(isMobile: () => boolean) {
  let hidden = false;
  try {
    hidden = localStorage.getItem(SIDE_KEY) === '1';
  } catch {}
  setSideHidden(hidden);
  document.getElementById('sideToggle')!.onclick = () => setSideHidden(!isHidden());
  document.addEventListener('keydown', (e) => {
    if (isMobile() || e.key.toLowerCase() !== 'b' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    e.preventDefault();
    setSideHidden(!isHidden());
  });
}
