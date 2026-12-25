export const ERRORS = {
  chatProjectNotFound: { code: 40404, key: "err.chat.projectNotFound" },
  gitFailed: { code: 50211, key: "err.git.failed" },
  gitNotRepo: { code: 42205, key: "err.git.notRepo" },
  gitTimeout: { code: 50401, key: "err.git.timeout" },
  gitUnsafeConfig: { code: 42206, key: "err.git.unsafeConfig" },
  internal: { code: 50000, key: "err.internal" },
  invalid: { code: 40001, key: "err.validation.invalid" },
  notFound: { code: 40400, key: "err.route.notFound" },
  tooLarge: { code: 41300, key: "err.request.tooLarge" },
  workspaceBadPath: { code: 40005, key: "err.workspace.badPath" },
  /** 没有权限读（权限 000、macOS 没给「完全磁盘访问」的目录）：重试也没用，要和「出错了」分开说 */
  workspaceDenied: { code: 40301, key: "err.workspace.denied" },
  workspaceNotFile: { code: 42204, key: "err.workspace.notFile" },
  workspaceNotFound: { code: 40408, key: "err.workspace.notFound" },
} as const;

export class ApiError extends Error {
  readonly code: number;
  readonly def: { code: number; key: string };
  readonly params: Record<string, string | number>;

  constructor(def: ApiError["def"], params: ApiError["params"] = {}) {
    super(def.key);
    this.def = def;
    this.code = def.code;
    this.params = params;
  }
}
