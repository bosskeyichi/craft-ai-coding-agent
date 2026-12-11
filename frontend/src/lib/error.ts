/** 统一把异常转成人类可读文案：保留 ApiError 的后端错误码信息。 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
