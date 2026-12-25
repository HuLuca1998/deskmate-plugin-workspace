/**
 * 读回来的字节变成文字。绝大多数源码是 UTF-8；不是的（GBK / GB18030 的老文件、Latin-1）以前硬按 UTF-8 解，
 * 一屏「���」也不说为什么。现在先严格按 UTF-8 解，不行再试 GB18030（中文旧文件最常见的那一种），
 * 都不是才硬解，并把用了哪种告诉页面，页面在横幅里说明。
 */
export type TextEncoding = "gb18030" | "unknown";

/** 只读了前一段时，末尾可能截在一个多字节字符中间：返回完整字符结束的位置 */
export function completeUtf8Length(bytes: Uint8Array): number {
  let i = bytes.length - 1;
  let tail = 0;
  while (i >= 0 && tail < 3 && ((bytes[i] as number) & 0xc0) === 0x80) {
    i--;
    tail++;
  }
  if (i < 0) return bytes.length;
  const lead = bytes[i] as number;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return need > tail + 1 ? i : bytes.length;
}

function strict(label: string, bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    // 不是这种编码，或者这个运行环境不认这个编码名
    return undefined;
  }
}

export function decodeText(
  bytes: Buffer,
  truncated: boolean,
): { text: string; encoding?: TextEncoding } {
  const utf8 = strict(
    "utf-8",
    truncated ? bytes.subarray(0, completeUtf8Length(bytes)) : bytes,
  );
  if (utf8 !== undefined) return { text: utf8 };
  // GB18030 一个字 1、2、4 个字节：截断时末尾最多有 3 个字节是半个字
  for (let drop = 0; drop <= (truncated ? 3 : 0); drop++) {
    const text = strict("gb18030", bytes.subarray(0, bytes.length - drop));
    if (text !== undefined) return { text, encoding: "gb18030" };
  }
  return { text: bytes.toString("utf8"), encoding: "unknown" };
}
