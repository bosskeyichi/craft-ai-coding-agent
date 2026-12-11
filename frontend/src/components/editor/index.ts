/**
 * 编辑器 feature 出口。
 *
 * 说明：FileEditor.tsx 仍物理位于 components/ 根目录——它是 tests/editor.test.ts
 * 按 'components/FileEditor.tsx' 静态断言的路径（测试不在本次目录工程化范围内）。
 * 新代码一律从本 barrel 引入，物理文件迁移待测试同步调整后一次性完成。
 */
export { default as FileEditor } from '../FileEditor';
