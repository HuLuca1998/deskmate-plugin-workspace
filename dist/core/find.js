/**
 * 按名字在整个项目里找文件（文件树的筛选框用）：给一批路径和主人输入的词，挑出匹配的并排好先后。纯函数。
 * 以前筛选框只在「已经加载、而且展开着」的目录里找，占位却写「筛选文件…」：刚打开的树里输一个明知存在的文件名，
 * 结果是 0，让人以为文件不存在。
 */
import { baseName, parentDir } from "./format.js";
const isHidden = (path) => path.startsWith(".") || path.includes("/.");
/**
 * 输入按空白切成几个词，路径里（不分大小写）每个词都出现才算匹配。先后：
 * 文件名就是这个词 → 文件名以它开头 → 词都在文件名里 → 只在目录名里；同一档里路径短的在前，再按字典序。
 */
export function rankFiles(paths, query, opts) {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0)
        return { paths: [], total: 0 };
    const whole = tokens.join(" ");
    const first = tokens[0];
    const hits = [];
    const seen = new Set();
    for (const path of paths) {
        if (!path || seen.has(path))
            continue;
        seen.add(path);
        if (!opts.includeHidden && isHidden(path))
            continue;
        const lower = path.toLowerCase();
        if (!tokens.every((t) => lower.includes(t)))
            continue;
        const name = lower.slice(lower.lastIndexOf("/") + 1);
        const score = name === whole ? 0 : name.startsWith(first) ? 1 : tokens.every((t) => name.includes(t)) ? 2 : 3;
        hits.push({ path, score });
    }
    hits.sort((a, b) => a.score - b.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { paths: hits.slice(0, Math.max(0, opts.limit)).map((h) => h.path), total: hits.length };
}
/**
 * 找到的文件排成文件树里的行：一行一个文件，名字后面带它所在的目录，Git 状态的字母照常标。
 * 没找到、没显示全、清单没列全，各用一行小字说明。
 */
export function foundRows(result, query, decorations) {
    const rows = result.paths.map((path) => {
        const deco = decorations?.get(path);
        const dir = parentDir(path);
        return {
            path, name: baseName(path), ...(dir ? { detail: dir } : {}), kind: "file", depth: 0, expanded: false, loading: false,
            ...(deco ? { gitBadge: deco.badge, gitTone: deco.tone } : {}), ignored: Boolean(deco?.ignored),
        };
    });
    const note = (id, name) => rows.push({ path: `__find_${id}__`, name, kind: "notice", depth: 0, expanded: false, loading: false, ignored: false });
    if (result.total === 0)
        note("none", `整个项目里没有名字带「${query.trim()}」的文件`);
    else if (result.total > result.paths.length)
        note("more", `还有 ${result.total - result.paths.length} 个匹配，接着输入可以缩小范围`);
    if (result.partial)
        note("partial", "项目里的文件太多，没有全部找一遍");
    return rows;
}
