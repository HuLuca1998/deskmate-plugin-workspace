/** 只读了前一段时，末尾可能截在一个多字节字符中间：返回完整字符结束的位置 */
export function completeUtf8Length(bytes) {
    let i = bytes.length - 1;
    let tail = 0;
    while (i >= 0 && tail < 3 && (bytes[i] & 0xc0) === 0x80) {
        i--;
        tail++;
    }
    if (i < 0)
        return bytes.length;
    const lead = bytes[i];
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return need > tail + 1 ? i : bytes.length;
}
function strict(label, bytes) {
    try {
        return new TextDecoder(label, { fatal: true }).decode(bytes);
    }
    catch {
        // 不是这种编码，或者这个运行环境不认这个编码名
        return undefined;
    }
}
export function decodeText(bytes, truncated) {
    const utf8 = strict("utf-8", truncated ? bytes.subarray(0, completeUtf8Length(bytes)) : bytes);
    if (utf8 !== undefined)
        return { text: utf8 };
    // GB18030 一个字 1、2、4 个字节：截断时末尾最多有 3 个字节是半个字
    for (let drop = 0; drop <= (truncated ? 3 : 0); drop++) {
        const text = strict("gb18030", bytes.subarray(0, bytes.length - drop));
        if (text !== undefined)
            return { text, encoding: "gb18030" };
    }
    return { text: bytes.toString("utf8"), encoding: "unknown" };
}
