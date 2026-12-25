/** 按需懒加载的 CSV / TSV 表格预览器（表头冻结、前 1000 行、最多 200 列；超出的在横幅里说）。 */
import { clipCsvCell, CSV_MAX_COLS, CSV_MAX_ROWS, parseCsv, planCsvTable, sniffCsvDelimiter, } from "../core/files-state.js";
import { fileExt } from "../core/format.js";
import { el } from "./icons.js";
function cell(tag, text) {
    const { shown, full } = clipCsvCell(text);
    const node = el(tag, "", shown);
    // 格子有 280px 的显示上限：内容被省略时悬停能看全
    if (full !== undefined || shown.length > 28)
        node.title = full ?? shown;
    return node;
}
export function mountCsvTable(host, relPath, text, opts) {
    const ext = fileExt(relPath);
    const parsed = parseCsv(text, sniffCsvDelimiter(text, ext), CSV_MAX_ROWS);
    const plan = planCsvTable(parsed);
    const wrap = el("div", opts.animateSwap ? "csv-scroll is-swap" : "csv-scroll");
    const table = el("table", "csv-table mono");
    const thead = el("thead");
    const htr = el("tr");
    htr.appendChild(el("th", "csv-rn", "#"));
    for (const h of plan.headers)
        htr.appendChild(cell("th", h));
    thead.appendChild(htr);
    const tbody = el("tbody");
    plan.rows.forEach((r, idx) => {
        const tr = el("tr");
        tr.appendChild(el("td", "csv-rn", String(idx + 1)));
        for (const value of r)
            tr.appendChild(cell("td", value));
        tbody.appendChild(tr);
    });
    table.append(thead, tbody);
    wrap.appendChild(table);
    host.replaceChildren(wrap);
    wrap.scrollTop = opts.scrollTop;
    wrap.scrollLeft = opts.scrollLeft;
    const notes = [];
    // 文件只读了前一段时，这里数的是读到的那一段
    const scope = opts.truncated ? "已读部分" : "文件";
    if (parsed.truncated)
        notes.push(`只显示前 ${CSV_MAX_ROWS.toLocaleString()} 行（${scope}共 ${parsed.totalRows.toLocaleString()} 行）。`);
    if (plan.totalCols > plan.headers.length)
        notes.push(`只显示前 ${CSV_MAX_COLS} 列（共 ${plan.totalCols.toLocaleString()} 列）。`);
    return {
        scroller: wrap,
        footerLeft: `${ext === ".tsv" ? "TSV" : "CSV"} 表格 · ${parsed.totalRows.toLocaleString()} 行 · ${plan.totalCols.toLocaleString()} 列`,
        notes,
    };
}
