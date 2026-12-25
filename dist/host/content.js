import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { ApiError, ERRORS } from "./errors.js";
import { fileError, resolveInside } from "./paths.js";
/** 留出 base64 扩张及 RPC 消息的空间（宿主单行上限 8 MiB）。 */
export const CONTENT_MAX = 4 * 1024 ** 2;
const types = new Map([
    [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
    [".gif", "image/gif"], [".webp", "image/webp"], [".svg", "image/svg+xml"],
    [".bmp", "image/bmp"], [".ico", "image/x-icon"], [".avif", "image/avif"],
    [".pdf", "application/pdf"],
]);
export async function readContent(root, rel) {
    const target = await resolveInside(root, rel);
    const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
        .catch((error) => { throw fileError(error, rel); });
    try {
        const stat = await file.stat();
        if (!stat.isFile())
            throw new ApiError(ERRORS.workspaceNotFile, { path: rel });
        // 超过上限的不读：以前多放了两个字节，刚超一点的文件要先读完 4 MiB 才被拒
        if (stat.size > CONTENT_MAX)
            throw new ApiError(ERRORS.tooLarge);
        const bytes = Buffer.allocUnsafe(stat.size + 1);
        let total = 0;
        while (total < bytes.length) {
            const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
            if (!bytesRead)
                break;
            total += bytesRead;
        }
        if (total > CONTENT_MAX)
            throw new ApiError(ERRORS.tooLarge);
        return {
            mime: types.get(path.extname(rel).toLowerCase()) ?? "application/octet-stream",
            base64: bytes.subarray(0, total).toString("base64"),
        };
    }
    catch (error) {
        throw fileError(error, rel);
    }
    finally {
        await file.close();
    }
}
