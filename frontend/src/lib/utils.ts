import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * 条件类名合并：clsx 处理真假值与数组，tailwind-merge 消解同族工具类，
 * 后者覆盖前者。shadcn 组件的 className 合流都走这里，不手写模板串三元。
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
