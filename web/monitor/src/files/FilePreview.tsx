import { imageForPreview, svgForPreview } from "./image";
import { useEffect, useMemo, useRef, useState } from "react";
import { isTableAmount, tableDelimiter, tableRowOrder, type TableSort, type TextTable } from "./table-helpers";
import { OFFICE_WORKER_BUDGET_MS } from "./office-limits";
import type { SheetData } from "./xlsx-sheets";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";

function Pages({ page, count, set }: { page: number; count: number; set: (p: number) => void }) {
  return (
    <div className="fp-line fp-pages">
      <button disabled={!page} onClick={() => set(page - 1)}>
        上一页
      </button>
      <span>
        {page + 1} / {count}
      </span>
      <button disabled={page + 1 >= count} onClick={() => set(page + 1)}>
        下一页
      </button>
    </div>
  );
}
function Table({ table, numbers }: { table: TextTable; numbers?: number[] | undefined }) {
  const { headers, rows } = table;
  const [query, setQuery] = useState(""),
    [sort, setSort] = useState<TableSort>(null),
    [page, set] = useState(0);
  const order = useMemo(() => tableRowOrder(rows, query, sort), [rows, query, sort]);
  const alignment = useMemo(() => {
    const sample = rows.slice(0, 100);
    return headers.map((header, column) => {
      if (/^(id|序号|编号|编码)$/i.test(header.trim())) return "left";
      const values = sample.map(row => row[column]?.trim() ?? "").filter(Boolean);
      return values.length && values.every(isTableAmount) ? "right" : "left";
    });
  }, [headers, rows]);
  const size = Math.max(1, Math.min(100, Math.floor(3000 / Math.max(1, headers.length))));
  if (!headers.length) return <p>这张表没有内容。</p>;
  return (
    <>
      <div className="fp-line">
        <input
          type="search"
          value={query}
          placeholder="搜索表格"
          aria-label="搜索表格"
          onChange={(e) => {
            setQuery(e.target.value);
            set(0);
          }}
        />
        <small>
          {query ? order.length + " / " : ""}
          {rows.length} 行 · {headers.length} 列
        </small>
      </div>
      <div className="fp-grid" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th>#</th>
              {headers.map((h, column) => {
                const active = column === sort?.column;
                return (
                  <th key={column} style={{ textAlign: alignment[column] }} aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"}>
                    <button
                      title="排序，再点倒序或恢复原顺序"
                      onClick={() => {
                        setSort(active && sort.descending ? null : { column, descending: active });
                        set(0);
                      }}
                    >
                      {h || "列 " + (column + 1)} {active ? (sort.descending ? "↓" : "↑") : "↕"}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody key={page}>
            {order.slice(page * size, (page + 1) * size).map((i) => (
              <tr key={i}>
                <th>{numbers?.[i + 1] ?? i + 2}</th>
                {rows[i]?.map((value, c) => (
                  <td key={c} style={{ textAlign: alignment[c] }}>
                    {value}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!order.length && <p>{query ? "没有匹配的行" : "只有表头"}</p>}
      </div>
      {order.length > size && <Pages page={page} count={Math.ceil(order.length / size)} set={set} />}
    </>
  );
}
function Workbook({ sheets, partial }: { sheets: SheetData[]; partial?: boolean | undefined }) {
  const [index, setIndex] = useState(0),
    sheet = sheets[index];
  const table = useMemo(() => ({ headers: sheet?.rows[0] ?? [], rows: sheet?.rows.slice(1) ?? [] }), [sheet]);
  if (!sheet) return <p>没有可显示的工作表。</p>;
  return (
    <>
      <div className="fp-line">
        <select aria-label="工作表" value={index} onChange={(e) => setIndex(Number(e.target.value))}>
          {sheets.map((s, i) => (
            <option value={i} key={i}>
              {s.name}
            </option>
          ))}
        </select>
        <small>
          {partial ? "加载其余行…" : sheet.truncated || sheet.columnsCut ? "只显示部分行列，下载可查看全部" : ""}
        </small>
      </div>
      <Table key={index} table={table} numbers={sheet.rowNumbers} />
    </>
  );
}
function Pdf({ blob }: { blob: Blob }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [page, set] = useState(0),
    [count, setCount] = useState(0),
    [error, fail] = useState(false);
  const [doc, ready] = useState<import("pdfjs-dist").PDFDocumentProxy>();
  useEffect(() => {
    let stop = false,
      task: import("pdfjs-dist").PDFDocumentLoadingTask | undefined;
    const timer = window.setTimeout(() => {
      stop = true;
      fail(true);
      void task?.destroy();
    }, OFFICE_WORKER_BUDGET_MS);
    void (async () => {
      const pdf = await import("pdfjs-dist"),
        data = await blob.arrayBuffer();
      if (stop) return;
      pdf.GlobalWorkerOptions.workerSrc = pdfWorker;
      task = pdf.getDocument({
        data,
        isEvalSupported: false,
        disableFontFace: true,
        maxImageSize: 16_000_000,
        useSystemFonts: true,
      });
      task.onPassword = () => {
        fail(true);
        void task?.destroy();
      };
      const pdfDoc = await task.promise;
      clearTimeout(timer);
      if (pdfDoc.numPages > 500) {
        fail(true);
        await task.destroy();
        return;
      }
      if (!stop) {
        setCount(pdfDoc.numPages);
        ready(pdfDoc);
      }
    })().catch(() => {
      if (!stop) fail(true);
    });
    return () => {
      stop = true;
      clearTimeout(timer);
      void task?.destroy();
    };
  }, [blob]);
  useEffect(() => {
    if (!doc) return;
    let stop = false,
      job: import("pdfjs-dist").RenderTask | undefined;
    const timer = window.setTimeout(() => {
      stop = true;
      fail(true);
      job?.cancel();
    }, OFFICE_WORKER_BUDGET_MS);
    void doc
      .getPage(page + 1)
      .then((p) => {
        const el = canvas.current;
        if (stop || !el) return;
        const { width, height } = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({ scale: Math.min(2, 2800 / Math.max(width, height)) });
        el.width = viewport.width;
        el.height = viewport.height;
        job = p.render({ viewport, canvasContext: el.getContext("2d")! });
        return job.promise;
      })
      .catch(() => {
        if (!stop) fail(true);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      stop = true;
      clearTimeout(timer);
      job?.cancel();
    };
  }, [page, doc]);
  if (error) return <p>无法预览此 PDF，可能已加密、损坏或超过预览限制（500 页）。</p>;
  return (
    <>
      {count ? <Pages page={page} count={count} set={set} /> : <p>正在读取 PDF…</p>}
      <div className="fp-grid">
        <canvas aria-label={"第 " + (page + 1) + " 页"} ref={canvas} />
      </div>
    </>
  );
}
function Picture({ url, name, source }: { url: string; name: string; source?: string | undefined }) {
  const area = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [fit, setFit] = useState(1);
  const [zoom, setZoom] = useState<number>();
  const [raw, setRaw] = useState(false);
  const [failed, setFailed] = useState(false);
  const scale = zoom ?? fit;
  useEffect(() => {
    const frame = area.current;
    if (!frame || !size || raw) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width && height) setFit(Math.min(width / size.width, height / size.height, 1));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [size, raw]);
  if (failed) return source ? (
    <>
      <small>无法绘制这张图，已显示 SVG 源码。</small>
      <pre tabIndex={0} className="fp-grid">{source.slice(0, 500_000)}</pre>
    </>
  ) : <p>无法解码图片，请检查原件。</p>;
  return (
    <div className="fp-picture">
      <div className="fp-line fp-picture-bar">
        {source && (
          <div className="fp-line fp-switch" role="group" aria-label="图片视图">
            <button aria-pressed={!raw} onClick={() => setRaw(false)}>预览</button>
            <button aria-pressed={raw} onClick={() => setRaw(true)}>源码</button>
          </div>
        )}
        {size && <small className="fp-pixels">{size.width} × {size.height}</small>}
        {!raw && (
          <div className="fp-line fp-zoom">
            <button title="缩小图片" aria-label="缩小图片" disabled={scale <= 0.05}
              onClick={() => setZoom(Math.max(0.05, scale / 1.25))}>−</button>
            <button title="原始大小" aria-label="原始大小" onClick={() => setZoom(1)}>{Math.round(scale * 100)}%</button>
            <button title="放大图片" aria-label="放大图片" disabled={scale >= 4}
              onClick={() => setZoom(Math.min(4, scale * 1.25))}>＋</button>
            <button onClick={() => setZoom(undefined)} aria-pressed={zoom === undefined}>适应窗口</button>
          </div>
        )}
      </div>
      {raw && source ? (
        <>
          {source.length > 500_000 && <small>仅预览前 50 万字符</small>}
          <pre tabIndex={0} className="fp-grid">{source.slice(0, 500_000)}</pre>
        </>
      ) : (
        <div className="fp-canvas" ref={area} tabIndex={0}>
          <img src={url} alt={name} onError={() => setFailed(true)}
            onLoad={({ currentTarget: img }) => setSize({ width: img.naturalWidth, height: img.naturalHeight })}
            style={{ width: size && Math.floor(size.width * scale), visibility: size ? "visible" : "hidden" }} />
        </div>
      )}
    </div>
  );
}


type Contents = {
  sheets?: SheetData[];
  partial?: boolean;
  table?: TextTable;
  text?: string;
  notice?: string;
  image?: string;
  error?: string;
};
function Preview({ blob, name }: { blob: Blob; name: string }) {
  const [view, set] = useState<Contents>();
  const pdf = /\.pdf$/i.test(name);
  useEffect(() => {
    if (pdf || !blob.size) return;
    let stopped = false,
      worker: Worker | undefined,
      url: string | undefined,
      timer: number | undefined;
    const finish = (v: Contents) => {
      if (stopped) return;
      set(v);
      if (!v.partial) {
        worker?.terminate();
        clearTimeout(timer);
      }
    };
    const error = "无法预览此文件，请用本机应用打开原件。";
    void (async () => {
      const data = await blob.arrayBuffer();
      if (stopped) return;
      const bytes = new Uint8Array(data),
        ext = name.split(".").pop()?.toLowerCase();
      const delimiter = tableDelimiter(name);
      let text: string | undefined;
      if (ext === "xlsx") worker = new Worker(new URL("./xlsx.worker.ts", import.meta.url), { type: "module" });
      else if (ext === "docx") worker = new Worker(new URL("./docx.worker.ts", import.meta.url), { type: "module" });
      else if (ext && ["png", "jpg", "jpeg", "webp"].includes(ext)) {
        const img = imageForPreview(data, ext);
        const bitmap = await createImageBitmap(img);
        bitmap.close();
        if (!stopped) {
          url = URL.createObjectURL(img);
          finish({ image: url });
        }
        return;
      } else {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (text.includes("\0")) throw Error();
        if (ext === "svg") {
          const drawing = svgForPreview(text);
          if (!drawing) return finish({ text, notice: "这份 SVG 不适合直接预览，已显示源码。" });
          url = URL.createObjectURL(drawing);
          return finish({ image: url, text });
        }
        if (!delimiter) return finish({ text });
        worker = new Worker(new URL("./table-file.worker.ts", import.meta.url), { type: "module" });
      }
      const fallback = () => finish(text === undefined ? { error } : { text, notice: "表格解析失败，已显示原文。" });
      timer = window.setTimeout(fallback, OFFICE_WORKER_BUDGET_MS);
      worker.onmessage = ({ data: v }: { data: Contents }) => (v.error ? fallback() : finish(v));
      worker.onerror = (e) => {
        e.preventDefault();
        fallback();
      };
      if (text !== undefined) worker.postMessage({ text, delimiter });
      else worker.postMessage({ bytes: data }, [data]);
    })().catch((e) =>
      finish({
        error:
          e.message === "dimensions"
            ? "图片尺寸过大，无法在这里预览。"
            : e instanceof TypeError
              ? "无法按 UTF-8 文本读取，请用本机应用打开。"
              : error,
      })
    );
    return () => {
      stopped = true;
      clearTimeout(timer);
      worker?.terminate();
      if (url) URL.revokeObjectURL(url);
    };
  }, [blob, name, pdf]);
  if (!blob.size) return <p>这是一个空文件。</p>;
  if (pdf) return <Pdf blob={blob} />;
  if (!view) return <p role="status">正在解析…</p>;
  if (view.image) return <Picture url={view.image} name={name} source={view.text} />;
  if (view.table) return <Table table={view.table} />;
  if (view.sheets) return <Workbook sheets={view.sheets} partial={view.partial} />;
  if (view.text !== undefined)
    return (
      <>
        {view.notice && <small>{view.notice}</small>}
        {/\.docx$/i.test(name) && <small>仅显示文档文字</small>}
        {view.text.length > 500_000 && <small>仅预览前 50 万字符</small>}
        <pre tabIndex={0} className="fp-grid">
          {view.text.slice(0, 500_000) || "没有可显示的文字"}
        </pre>
      </>
    );
  return <p>{view.error}</p>;
}
export function FilePreview({ file }: { file: File }) {
  return (
    <div className="fp-preview">
      <Preview name={file.name} blob={file} />
    </div>
  );
}
