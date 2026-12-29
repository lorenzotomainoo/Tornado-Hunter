export interface Clip {
  id: number;
  kind?: 'photo' | 'video';
  score: number;
  stars: number;
  seconds: number;
  label: string;
  blob: Blob;
}
const KEEP = 24;

function db(): Promise<IDBDatabase> {
  return new Promise((ok, fail) => {
    const r = indexedDB.open('steppa', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('clips', { keyPath: 'id' });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}
async function run<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const tx = (await db()).transaction('clips', mode), req = work(tx.objectStore('clips'));
  return new Promise((ok, fail) => { tx.oncomplete = () => ok(req.result); tx.onerror = () => fail(tx.error); });
}
const all = async () => ((await run('readonly', (s) => s.getAll())) as Clip[]).sort((a, b) => b.id - a.id);

/** Pre-warms the local IndexedDB clip store during startup loading so gallery access is instant. */
export async function warmGalleryStorage(): Promise<number> {
  try {
    const count = await run('readonly', (s) => s.count());
    return typeof count === 'number' ? count : 0;
  } catch {
    return 0;
  }
}

export function createGallery(onToggle?: (open: boolean, fromEscape?: boolean) => void) {
  const root = document.createElement('div');
  root.id = 'gallery';
  root.hidden = true;
  root.tabIndex = -1;
  document.body.appendChild(root);
  let urls: string[] = [];
  let drawSeq = 0;

  async function save(clip: Clip): Promise<void> {
    await run('readwrite', (s) => s.put(clip));
    for (const extra of (await all()).slice(KEEP)) await run('readwrite', (s) => s.delete(extra.id));
  }

  function renderShell(): HTMLElement {
    root.innerHTML =
      '<div class="screen-head"><button type="button" class="back" aria-label="Indietro" title="Indietro (Esc)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H6M12 6l-6 6 6 6"/></svg></button><h1>Galleria</h1></div><main></main>';
    root.querySelector<HTMLButtonElement>('.back')!.onclick = () => toggle(false);
    return root.querySelector('main')!;
  }

  async function draw(): Promise<void> {
    const seq = ++drawSeq;
    // Render header & Back button SYNCHRONOUSLY before awaiting IndexedDB so UI is never blank/unclickable!
    const main = renderShell();
    let clips: Clip[] = [];
    try {
      clips = await all();
    } catch {
      return;
    }
    if (seq !== drawSeq || root.hidden) return;
    urls.forEach(URL.revokeObjectURL);
    urls = [];
    main.innerHTML = '';
    for (const c of clips) {
      const url = URL.createObjectURL(c.blob);
      urls.push(url);
      const isPhoto = c.kind === 'photo';
      const card = document.createElement('article');
      const mediaHtml = isPhoto
        ? `<img src="${url}" alt="Foto ${c.label}" title="Clicca per ingrandire">`
        : `<video src="${url}" controls preload="metadata"></video>`;
      const metaRight = isPhoto ? 'FOTO' : `${c.seconds}s`;
      const ext = isPhoto
        ? c.blob.type === 'image/png'
          ? 'png'
          : 'jpg'
        : c.blob.type.startsWith('video/mp4')
        ? 'mp4'
        : 'webm';
      const dlName = isPhoto ? `steppa-foto-${c.id}.${ext}` : `steppa-video-${c.id}.${ext}`;
      card.innerHTML = `${mediaHtml}
        <p><b>${'★'.repeat(c.stars)}<i>${'★'.repeat(5 - c.stars)}</i></b><span>${c.score}</span></p>
        <p><span>${c.label}</span><span>${metaRight}</span></p>
        <p><a download="${dlName}" href="${url}">Esporta</a><button type="button">Elimina</button></p>`;
      if (isPhoto) {
        card.querySelector('img')!.onclick = () => {
          const lb = document.createElement('div');
          lb.id = 'lightbox';
          lb.innerHTML = `<img src="${url}" alt="Foto ${c.label}">`;
          lb.onclick = () => lb.remove();
          document.body.appendChild(lb);
        };
      }
      card.querySelector('button')!.onclick = async () => { await run('readwrite', (s) => s.delete(c.id)); await draw(); };
      main.appendChild(card);
    }
  }

  function toggle(fromEscape = false): void {
    const opening = root.hidden;
    root.hidden = !opening;
    if (opening) {
      if (document.pointerLockElement && typeof document.exitPointerLock === 'function') {
        document.exitPointerLock();
      }
      void draw();
      root.focus({ preventScroll: true });
    } else {
      document.getElementById('lightbox')?.remove();
      root.querySelectorAll('video').forEach((v) => v.pause());
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }
    onToggle?.(opening, fromEscape);
  }

  return { save, toggle, get open() { return !root.hidden; } };
}
