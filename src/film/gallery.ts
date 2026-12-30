import { getLang, onLangChange, t, translateTornadoLabel } from '../core/i18n';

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
let dbPromise: Promise<IDBDatabase> | null = null;
let lastSavedId = 0;

function db(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((ok, fail) => {
    const r = indexedDB.open('steppa', 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains('clips')) {
        r.result.createObjectStore('clips', { keyPath: 'id' });
      }
    };
    r.onsuccess = () => {
      const conn = r.result;
      conn.onclose = () => { dbPromise = null; };
      conn.onversionchange = () => {
        conn.close();
        dbPromise = null;
      };
      ok(conn);
    };
    r.onerror = () => {
      dbPromise = null;
      fail(r.error);
    };
  });
  return dbPromise;
}

async function run<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const conn = await db();
  const tx = conn.transaction('clips', mode);
  const req = work(tx.objectStore('clips'));
  return new Promise((ok, fail) => {
    tx.oncomplete = () => ok(req.result);
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function deleteIds(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  const conn = await db();
  const tx = conn.transaction('clips', 'readwrite');
  const store = tx.objectStore('clips');
  for (let i = 0; i < ids.length; i++) store.delete(ids[i]!);
  return new Promise((ok, fail) => {
    tx.oncomplete = () => ok();
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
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

  function releaseMedia(): void {
    document.getElementById('lightbox')?.remove();
    root.querySelectorAll('video').forEach((v) => {
      v.pause();
      v.removeAttribute('src');
      v.load();
    });
    urls.forEach(URL.revokeObjectURL);
    urls = [];
  }

  async function save(clip: Clip): Promise<void> {
    const uniqueId = Math.max(clip.id, lastSavedId + 1);
    lastSavedId = uniqueId;
    await run('readwrite', (s) => s.put(uniqueId === clip.id ? clip : { ...clip, id: uniqueId }));
    const extras = (await all()).slice(KEEP).map((c) => c.id);
    if (extras.length > 0) await deleteIds(extras);
  }

  function renderShell(): HTMLElement {
    root.innerHTML = `<div class="screen-head"><button type="button" class="back" aria-label="${t('back')}" title="${t('backTitle')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H6M12 6l-6 6 6 6"/></svg></button><h1>${t('gallery')}</h1></div><main></main>`;
    root.querySelector<HTMLButtonElement>('.back')!.onclick = () => toggle(false);
    return root.querySelector('main')!;
  }

  async function draw(): Promise<void> {
    const seq = ++drawSeq;
    // Release any active video/object URLs before replacing DOM shell
    releaseMedia();
    // Render header & Back button SYNCHRONOUSLY before awaiting IndexedDB so UI is never blank/unclickable!
    const main = renderShell();
    let clips: Clip[] = [];
    try {
      clips = await all();
    } catch {
      return;
    }
    if (seq !== drawSeq || root.hidden) return;
    main.replaceChildren();
    const photoSlug = getLang() === 'en' ? 'photo' : 'foto';
    for (const c of clips) {
      if (!c.blob) continue;
      const url = URL.createObjectURL(c.blob);
      urls.push(url);
      const isPhoto = c.kind === 'photo';
      const card = document.createElement('article');
      const dispLabel = translateTornadoLabel(String(c.label ?? ''));
      const stars = Math.max(0, Math.min(5, Math.round(Number.isFinite(c.stars) ? c.stars : 0)));
      const score = Number.isFinite(c.score) ? Math.round(c.score) : 0;
      const secs = Number.isFinite(c.seconds) ? Math.max(0, Math.round(c.seconds)) : 0;
      const metaRight = isPhoto ? t('photoTag') : `${secs}s`;
      const ext = isPhoto
        ? c.blob.type === 'image/png'
          ? 'png'
          : 'jpg'
        : c.blob.type.startsWith('video/mp4')
        ? 'mp4'
        : 'webm';
      const dlName = isPhoto ? `doppler-${photoSlug}-${c.id}.${ext}` : `doppler-video-${c.id}.${ext}`;

      if (isPhoto) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = `${t('photoAlt')} ${dispLabel}`;
        img.title = t('clickToEnlarge');
        img.onclick = () => {
          document.getElementById('lightbox')?.remove();
          const lb = document.createElement('div');
          lb.id = 'lightbox';
          lb.setAttribute('role', 'dialog');
          const full = document.createElement('img');
          full.src = url;
          full.alt = `${t('photoAlt')} ${dispLabel}`;
          lb.appendChild(full);
          lb.onclick = () => lb.remove();
          document.body.appendChild(lb);
        };
        card.appendChild(img);
      } else {
        const vid = document.createElement('video');
        vid.src = url;
        vid.controls = true;
        vid.preload = 'metadata';
        card.appendChild(vid);
      }

      const row1 = document.createElement('p');
      const b = document.createElement('b');
      b.append(document.createTextNode('★'.repeat(stars)));
      const dim = document.createElement('i');
      dim.textContent = '★'.repeat(5 - stars);
      b.appendChild(dim);
      const scoreSpan = document.createElement('span');
      scoreSpan.textContent = String(score);
      row1.append(b, scoreSpan);

      const row2 = document.createElement('p');
      const lblSpan = document.createElement('span');
      lblSpan.textContent = dispLabel;
      const metaSpan = document.createElement('span');
      metaSpan.textContent = metaRight;
      row2.append(lblSpan, metaSpan);

      const row3 = document.createElement('p');
      const dl = document.createElement('a');
      dl.download = dlName;
      dl.href = url;
      dl.textContent = t('exportBtn');
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = t('deleteBtn');
      del.onclick = async () => {
        try {
          await run('readwrite', (s) => s.delete(c.id));
        } catch {
          /* ignore */
        }
        await draw();
      };
      row3.append(dl, del);

      card.append(row1, row2, row3);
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
      drawSeq++;
      releaseMedia();
      root.querySelector('main')?.replaceChildren();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }
    onToggle?.(opening, fromEscape);
  }

  onLangChange(() => {
    if (!root.hidden) void draw();
  });

  return { save, toggle, get open() { return !root.hidden; } };
}
