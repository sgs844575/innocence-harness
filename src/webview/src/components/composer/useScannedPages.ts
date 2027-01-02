import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MAX_ATTACHMENT_BYTES, MAX_PDF_PAGES } from "@innocenceharness/attachment-runtime";
import type { AttachmentPart, AttachmentRepresentation } from "../../../../shared/ipc";
import { api } from "../../lib/ipc";
import { pageImage, scanErrorKey, scanPageNumbers } from "../../lib/scannedPdf";

export type PageImage = AttachmentRepresentation | "failed";
type Apply = (pages: AttachmentRepresentation[]) => void;

/** 每次打开独享一个读图缓存。列表只请求当前批次，确认时再核对跨批次选择。 */
export function useScannedPages(part: AttachmentPart, apply?: Apply) {
  const readOnly = !apply;
  const [original] = useState(() => scanPageNumbers(part));
  const [selected, setSelected] = useState<number[]>(original ?? []);
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string>();
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const alive = useRef(false);
  const requests = useRef(new Map<number, Promise<AttachmentRepresentation | undefined>>());
  const [images, setImages] = useState(() => new Map<number, PageImage>(
    readOnly && original ? original.map((page, index) => [page, part.representations[index]!]) : [],
  ));
  const cache = useRef(images);
  const { source } = part;
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (readOnly) return;
    let current = true;
    setError(undefined);
    if (source.byteLength > MAX_ATTACHMENT_BYTES) { setError("composer.attach.maxSize"); return; }
    void Promise.resolve().then(async () => {
      if (!current) return;
      try {
        const total = await api.getScannedPageCount(source);
        if (!current) return;
        if (!Number.isSafeInteger(total) || total < 1) { setError("composer.attach.countFailure"); return; }
        if (total > MAX_PDF_PAGES) { setError("composer.attach.maxPages"); return; }
        setCount(total);
        if (!original || original.some(n => n > total)) {
          setSelected([]);
          setError("composer.attach.badPages");
        }
      } catch (cause) {
        if (current) setError(scanErrorKey(cause, "countFailure"));
      }
    });
    return () => { current = false; };
  }, [source, revision, original, readOnly]);

  const store = useCallback((page: number, value?: PageImage) => {
    if (!alive.current) return;
    const next = new Map(cache.current);
    if (value) next.set(page, value);
    else next.delete(page);
    cache.current = next;
    setImages(next);
  }, []);

  const load = useCallback((page: number) => {
    const value = cache.current.get(page);
    if (value || readOnly) return Promise.resolve(value === "failed" ? undefined : value);
    const running = requests.current.get(page);
    if (running) return running;
    const job = Promise.resolve().then(async () => {
      if (!alive.current) return;
      try {
        const image = await api.renderScannedPage(source, page);
        if (pageImage(image, page, source.key)) { store(page, image); return image; }
      } catch (cause) {
        if (alive.current && scanErrorKey(cause) === "composer.attach.missingHint") setError("composer.attach.missingHint");
      } finally { requests.current.delete(page); }
      store(page, "failed");
    });
    requests.current.set(page, job);
    return job;
  }, [readOnly, source, store]);

  const submit = async () => {
    if (!apply || busyRef.current || !count || !selected.length || error) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const pages: AttachmentRepresentation[] = [];
      for (const n of selected) {
        const image = await load(n);
        if (!alive.current || !image || cache.current.get(n) !== image) return;
        pages.push(image);
      }
      if (pages.every(page => cache.current.get(page.page!) === page)) apply(pages);
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const toggle = (page: number) => {
    if (readOnly || busyRef.current || page < 1 || page > count) return;
    if (error === "composer.attach.badPages") setError(undefined);
    setSelected(old => old.includes(page) ? old.filter(n => n !== page) :
      images.get(page) === "failed" ? old : [...old, page].sort((a, b) => a - b));
  };

  return {
    readOnly, count, selected, images, error, busy, toggle, load, submit,
    missing: (page: number) => store(page, "failed"),
    retryCount: () => reload(value => value + 1),
    retry: (page: number) => { store(page); void load(page); },
    cancel: () => { alive.current = false; },
  };
}
