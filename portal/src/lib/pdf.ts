/**
 * PDF pages drawn into the page with pdf.js, so a PDF previews the same way
 * on every browser and phone without an embedded frame. Loaded only when
 * someone opens a PDF. Scripts inside a PDF never run: pdf.js only draws
 * the pages here, with no forms or scripting layer.
 */
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

export const PDF_PAGE_LIMIT = 30;

export interface PdfHandle {
  pages: number;
  /** Draw one page (1-based) to fit `width` CSS pixels. */
  draw: (page: number, canvas: HTMLCanvasElement, width: number) => Promise<void>;
  close: () => void;
}

export async function openPdf(url: string): Promise<PdfHandle> {
  const task = getDocument({ url, disableRange: true, disableStream: true });
  const doc = await task.promise;
  return {
    pages: doc.numPages,
    draw: async (n, canvas, width) => {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const ratio = window.devicePixelRatio || 1;
      const viewport = page.getViewport({ scale: (width / base.width) * ratio });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
      canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;
      await page.render({ canvas, viewport }).promise;
    },
    close: () => void task.destroy(),
  };
}
