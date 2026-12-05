import en_US from './i18n/en_US.json' with { type: 'json' };
import zh_CN from './i18n/zh_CN.json' with { type: 'json' };

export const i18n = { en_US, zh_CN } as const;
export type MessageKey = keyof typeof en_US;
export type Messages = Record<MessageKey, string>;

/** 仅替换已声明参数，避免把站点或文档内容当作模板语法继续解析。 */
export function formatMessage(messages: Record<string, string>, key: MessageKey,
  params?: Record<string, string | number>): string {
  const template = messages[key] ?? en_US[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params && Object.hasOwn(params, name) ? String(params[name]) : match);
}
