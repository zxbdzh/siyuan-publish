import { formatMessage, type MessageKey } from './i18n.js';

export type MessageParams = Record<string, string | number>;

/** 保留稳定的翻译键和参数，界面层再按当前语言生成最终文案。 */
export class PluginMessageError extends Error {
  constructor(
    readonly key: MessageKey,
    readonly params: MessageParams | undefined,
    fallback: string,
    readonly status?: number,
  ) {
    super(fallback);
    this.name = 'PluginMessageError';
  }
}

export function pluginError(key: MessageKey, fallback: string, params?: MessageParams): PluginMessageError {
  return new PluginMessageError(key, params, fallback);
}

export function errorText(error: unknown, messages: Record<string, string>): string {
  if (error instanceof PluginMessageError) {
    const message = formatMessage(messages, error.key, error.params);
    return error.status === undefined ? message : `${message} (HTTP ${error.status})`;
  }
  return error instanceof Error ? error.message : formatMessage(messages, 'errorOperationFailed');
}
