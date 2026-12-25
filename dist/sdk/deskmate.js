/** Deskmate 插件接口 3.0 的页面 / 命令上下文与工作区插件的数据类型。 */
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
export const PUSH_TIMEOUT_MS = 10 * 60_000;
/** 宿主返回「不是 Git 仓库或位于子目录」（42205 / err.git.notRepo）。 */
export function isNotGitRepoError(err) {
    if (!err || typeof err !== "object")
        return false;
    const e = err;
    return e.code === 42205 || e.message === "err.git.notRepo";
}
/** 宿主返回「超出体积上限」（41300 / err.request.tooLarge）。 */
export function isTooLargeError(err) {
    if (!err || typeof err !== "object")
        return false;
    const e = err;
    return e.code === 41300 || e.message === "err.request.tooLarge";
}
/** 后台返回「不是普通文件」（42204 / err.workspace.notFile）：文件夹、管道之类。 */
export function isNotFileError(err) {
    if (!err || typeof err !== "object")
        return false;
    const e = err;
    return e.code === 42204 || e.message === "err.workspace.notFile";
}
/** 宿主返回「路径不存在」（40408 / err.workspace.notFound）。 */
export function isNotFoundError(err) {
    if (!err || typeof err !== "object")
        return false;
    const e = err;
    return e.code === 40408 || e.message === "err.workspace.notFound";
}
/**
 * 连接宿主 SDK。
 * 在真实 Deskmate 中加载 /__deskmate/sdk.js；
 * 在本地 dev/preview.html 中只读取本窗口 globalThis 注入的 __DESKMATE_DEV_CONNECT__（绝不跨源读 parent）。
 */
export async function connect() {
    const g = globalThis;
    if (typeof g.__DESKMATE_DEV_CONNECT__ === "function") {
        return g.__DESKMATE_DEV_CONNECT__();
    }
    const url = "/__deskmate/sdk.js";
    const sdk = (await import(__rewriteRelativeImportExtension(url)));
    return sdk.connect();
}
