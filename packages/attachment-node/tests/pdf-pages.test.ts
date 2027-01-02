import { PDFDocument } from "@napi-rs/canvas";
import { expect, it, vi } from "vitest";
import { extractPdfText, renderPdfPages } from "../src";

function sample(count: number) {
  const pdf = new PDFDocument();
  for (let i = 0; i < count; i++) {
    pdf.beginPage(80, 100).fillRect(i, i, 20, 40);
    pdf.endPage();
  }
  return pdf.close();
}

it("单次解析按要求逐页交付，中断后可重开原件", async () => {
  const bytes = sample(4);
  const reject = vi.fn(async () => { throw new Error("interrupted"); });
  await expect(renderPdfPages(bytes, [1, 3], reject)).rejects.toThrow("interrupted");
  expect(reject).toHaveBeenCalledOnce();
  const received: number[] = [];
  await renderPdfPages(bytes, [2, 4], async (page, png, tokens) => {
    received.push(page);
    expect(png.length).toBeGreaterThan(0);
    expect(tokens).toBe(Math.ceil(160 * 200 / 750));
  });
  expect(received).toEqual([2, 4]);
}, 20_000);

it("在交付第一张图前核对整组选页及总页数", async () => {
  const receive = vi.fn(async () => undefined);
  for (const pages of [[], [1, 3], [2, 1], [1, 1]]) {
    await expect(renderPdfPages(sample(2), pages, receive)).rejects.toThrow("page-invalid");
  }
  const tooLong = sample(201);
  await expect(extractPdfText(tooLong)).rejects.toThrow("200");
  await expect(renderPdfPages(tooLong, [1], receive)).rejects.toThrow("page-invalid");
  expect(receive).not.toHaveBeenCalled();
}, 20_000);
