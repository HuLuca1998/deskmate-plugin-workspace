/** 解析 NUL 分隔的状态；未知记录和坏行直接跳过。 */
export function parseStatus(buf) {
    const branch = {};
    const files = [];
    const records = buf.toString().split("\0");
    for (let i = 0; i < records.length; i++) {
        const line = records[i] ?? "";
        if (line.startsWith("# branch.")) {
            const m = /^# branch\.(oid|head|upstream|ab) (.+)$/.exec(line);
            if (!m)
                continue;
            const value = m[2] ?? "";
            if (m[1] === "oid" && value !== "(initial)")
                branch.oid = value;
            if (m[1] === "head" && value !== "(detached)")
                branch.head = value;
            if (m[1] === "upstream")
                branch.upstream = value;
            if (m[1] === "ab") {
                const counts = /^\+(\d+) -(\d+)$/.exec(value);
                if (counts) {
                    branch.ahead = Number(counts[1]);
                    branch.behind = Number(counts[2]);
                }
            }
            continue;
        }
        const short = /^([?!]) (.+)$/s.exec(line);
        if (short) {
            files.push({
                path: short[2] ?? "",
                x: short[1] ?? "",
                y: short[1] ?? "",
                kind: short[1] === "?" ? "untracked" : "ignored",
            });
            continue;
        }
        const type = line[0];
        if (type !== "1" && type !== "2" && type !== "u")
            continue;
        // 固定数量的元数据字段之后，剩余全部都是路径（路径允许空格和换行）。
        const fields = type === "1" ? 8 : type === "2" ? 9 : 10;
        const match = new RegExp(`^${type} ([^ ]{2}) (?:[^ ]+ ){${fields - 2}}(.+)$`, "s").exec(line);
        const origPath = type === "2" ? records[++i] : undefined;
        if (!match || (type === "2" && !origPath))
            continue;
        files.push({
            path: match[2] ?? "",
            ...(origPath ? { origPath } : {}),
            x: match[1]?.[0] ?? ".",
            y: match[1]?.[1] ?? ".",
            kind: type === "1" ? "changed" : type === "2" ? "renamed" : "unmerged",
        });
    }
    return { branch, files };
}
function records(buf) {
    return buf
        .toString()
        .split("\x1e")
        .map((record) => record.replace(/^\n/, "").split("\0"));
}
/** 解析 log 的显式字段和记录分隔符。 */
export function parseLog(buf) {
    return records(buf).flatMap(([oid, parents, author, email, time, subject]) => oid &&
        parents !== undefined &&
        author !== undefined &&
        email !== undefined &&
        time &&
        /^\d+$/.test(time) &&
        subject !== undefined
        ? [
            {
                oid,
                parents: parents.split(" ").filter(Boolean),
                author,
                email,
                time: Number(time),
                subject,
            },
        ]
        : []);
}
function tracking(value) {
    const ahead = /ahead (\d+)/.exec(value);
    const behind = /behind (\d+)/.exec(value);
    return {
        ...(ahead ? { ahead: Number(ahead[1]) } : {}),
        ...(behind ? { behind: Number(behind[1]) } : {}),
        ...(value === "gone" ? { gone: true } : {}),
    };
}
/** 解析本地和远程分支，忽略远程 HEAD 别名。 */
export function parseRefs(buf) {
    return records(buf).flatMap(([ref, oid, upstream, track, head]) => {
        if (!ref ||
            !oid ||
            upstream === undefined ||
            track === undefined ||
            head === undefined ||
            !/^refs\/(heads|remotes)\//.test(ref) ||
            /^refs\/remotes\/.*\/HEAD$/.test(ref))
            return [];
        return [
            {
                name: ref.replace(/^refs\/(heads|remotes)\//, ""),
                remote: ref.startsWith("refs/remotes/"),
                oid,
                ...(upstream ? { upstream } : {}),
                ...tracking(track),
                current: head === "*",
            },
        ];
    });
}
/** 解析 worktree porcelain 的 NUL 字段及空记录分隔。 */
export function parseWorktrees(buf) {
    const result = [];
    let current;
    for (const field of buf.toString().split("\0")) {
        if (field.startsWith("worktree ")) {
            current = {
                path: field.slice(9),
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
            };
            result.push(current);
        }
        else if (current) {
            if (field.startsWith("HEAD "))
                current.head = field.slice(5);
            else if (field.startsWith("branch "))
                current.branch = field.slice(7).replace(/^refs\/heads\//, "");
            else if (field === "detached")
                current.detached = true;
            else if (field === "bare")
                current.bare = true;
            else if (field === "locked" || field.startsWith("locked "))
                current.locked = true;
            else if (field === "prunable" || field.startsWith("prunable "))
                current.prunable = true;
        }
    }
    return result;
}
/** 解析 stash 列表的记录分隔符。 */
export function parseStashes(buf) {
    return records(buf).flatMap(([ref, oid, time, subject]) => ref && oid && time && /^\d+$/.test(time) && subject !== undefined
        ? [{ ref, oid, time: Number(time), subject }]
        : []);
}
/** 解析 numstat -z，二进制计数为 null，改名有额外两个路径字段。 */
export function parseNumstat(buf) {
    const chunks = buf.toString().split("\0");
    const result = [];
    for (let i = 0; i < chunks.length; i++) {
        const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(chunks[i] ?? "");
        if (!match)
            continue;
        let name = match[3] ?? "";
        let origPath;
        if (!name) {
            origPath = chunks[++i];
            name = chunks[++i] ?? "";
        }
        if (!name || origPath === "")
            continue;
        result.push({
            path: name,
            ...(origPath ? { origPath } : {}),
            added: match[1] === "-" ? null : Number(match[1]),
            deleted: match[2] === "-" ? null : Number(match[2]),
        });
    }
    return result;
}
