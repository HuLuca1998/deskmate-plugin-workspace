/** 按需懒加载的 CSV / TSV 表格预览器（表头冻结、前 1000 行、底部提示截断）。 */
import { CSV_MAX_ROWS, parseCsv } from "../core/files-state.ts";
import { fileExt } from "../core/format.ts";
import { el } from "./icons.ts";

export interface CsvMountResult {
  scroller: HTMLElement;
  footerLeft: string;
}

export function mountCsvTable(host: HTMLElement, relPath: string, text: string, animateSwap: boolean): CsvMountResult {
  const parsed = parseCsv(text, fileExt(relPath) === ".tsv" ? "\t" : ",", CSV_MAX_ROWS);
  const wrap = el("div", animateSwap ? "csv-scroll is-swap" : "csv-scroll");
  const table = el("table", "csv-table mono");
  const thead = el("thead");
  const htr = el("tr");
  htr.appendChild(el("th", "csv-rn", "#"));
  for (const h of parsed.headers) htr.appendChild(el("th", "", h));
  thead.appendChild(htr);

  const tbody = el("tbody");
  const cols = parsed.headers.length;
  parsed.rows.forEach((r, idx) => {
    const tr = el("tr");
    tr.appendChild(el("td", "csv-rn", String(idx + 1)));
    for (let c = 0; c < cols; c++) tr.appendChild(el("td", "", r[c] ?? ""));
    tbody.appendChild(tr);
  });
  table.append(thead, tbody);
  wrap.appendChild(table);
  if (parsed.truncated) {
    wrap.appendChild(el("div", "csv-trunc-note", `只显示前 ${CSV_MAX_ROWS.toLocaleString()} 行（当前文件共 ${parsed.totalRows.toLocaleString()} 行）`));
  }
  host.replaceChildren(wrap);
  return {
    scroller: wrap,
    footerLeft: `${fileExt(relPath) === ".tsv" ? "TSV" : "CSV"} 表格 · ${parsed.totalRows.toLocaleString()} 行 · ${cols} 列`,
  };
}
