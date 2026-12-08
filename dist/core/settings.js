export const DEFAULT_SETTINGS                    = {
  showIgnored: false,
  showHidden: true,
  wordWrap: false,
};

/** 从宿主设置值中规范化工作区插件偏好，缺失或非法字段回退默认值。 */
export function readSettings(raw                    )                    {
  if (!raw) return { ...DEFAULT_SETTINGS };
  return {
    showIgnored: typeof raw.showIgnored === "boolean" ? raw.showIgnored : DEFAULT_SETTINGS.showIgnored,
    showHidden: typeof raw.showHidden === "boolean" ? raw.showHidden : DEFAULT_SETTINGS.showHidden,
    wordWrap: typeof raw.wordWrap === "boolean" ? raw.wordWrap : DEFAULT_SETTINGS.wordWrap,
  };
}
