import { t } from '../i18n.ts';
import { keys } from '../models/shortcut-keys.ts';
import { tr } from '../review-ui.ts';

type Entry = [action: string, key: string, ...alternatives: string[]];
export type ShortcutGroup = { title: string; items: Entry[] };

/** Alternatives are separate chords. Keep the scope in the label when the same key has multiple uses. */
export function shortcutGroups(k = keys): ShortcutGroup[] {
  const space = tr('空格', 'Space');
  const click = tr('点击', 'Click');
  const groups: ShortcutGroup[] = [
    { title: tr('窗口与搜索', 'Window & search'), items: [
      [tr('展开或收起左侧边栏', 'Toggle left sidebar'), k.sidebar],
      [tr('打开或聚焦终端', 'Open or focus terminal'), k.terminal],
      [tr('搜索文件、命令和会话', 'Search files, commands and sessions'), k.search],
      [tr('查找文件', 'Find file'), k.files],
      [tr('查找命令', 'Find command'), k.commands],
      [tr('选择菜单项或搜索结果', 'Select a menu item or search result'), '↑', '↓'],
      [tr('打开选中项', 'Open selected item'), 'Enter'],
      [tr('关闭菜单、搜索或信息面板', 'Dismiss menu, search or info panel'), 'Esc'],
      [tr('退出会话多选或会话搜索', 'Exit session selection or search'), 'Esc'],
      [tr('在确认弹框中执行当前聚焦的操作', 'Activate focused action in a confirmation dialog'), 'Enter'],
    ]},
    { title: tr('文本编辑', 'Text editing'), items: [
      [t('window.undo'), k.edit.undo], [t('window.redo'), k.edit.redo],
      [t('window.cut'), k.edit.cut], [t('window.copy'), k.edit.copy],
      [t('window.paste'), k.edit.paste], [t('window.selectAll'), k.edit.selectAll],
      [tr('删除所选文本', 'Delete selection'), k.edit.delete, ...(k.mac ? [] : ['Backspace'])],
      [tr('重命名时保存', 'Save a new name'), 'Enter'],
      [tr('取消重命名', 'Cancel renaming'), 'Esc'],
    ]},
    { title: tr('聊天与指令', 'Chat & commands'), items: [
      [tr('发送消息', 'Send message'), 'Enter'],
      [tr('插入换行', 'Insert line break'), 'Shift+Enter'],
      [tr('打开斜杠命令', 'Show slash commands'), '/'],
      [tr('引用工作区文件', 'Reference a workspace file'), '@'],
      [tr('选择技能', 'Choose a skill'), '#'],
      [tr('切换候选项', 'Move through suggestions'), '↑', '↓'],
      [tr('选择命令或技能建议', 'Choose a command or skill suggestion'), 'Enter', 'Tab'],
      [tr('文件引用中进入目录', 'Enter a folder in the file picker'), '→'],
      [tr('文件引用中返回上级目录', 'Go up a folder in the file picker'), '←'],
      [tr('选择文件或打开目录', 'Choose a file or open a folder'), 'Enter'],
      [tr('关闭候选列表', 'Dismiss suggestions'), 'Esc'],
    ]},
    { title: tr('图片预览', 'Image preview'), items: [
      [tr('缩放图片', 'Zoom image'), tr('滚轮', 'Wheel'), '+', '-'],
      [tr('适应窗口', 'Fit to window'), '0'],
      [tr('切换同组图片', 'Previous or next image'), '←', '→'],
      [t('image.copy'), k.edit.copy],
      [t('image.download'), k.mac ? '⌘S' : 'Ctrl+S'],
      [tr('关闭图片预览', 'Close image preview'), 'Esc'],
    ]},
    { title: tr('引用与推理', 'References & reasoning'), items: [
      [tr('从输入框首行选中引用标签', 'Select a reference from the first input line'), '↑'],
      [tr('切换文件或技能标签', 'Move between file or skill chips'), '←', '→', '↑', '↓'],
      [tr('移除选中的引用', 'Remove selected reference'), 'Backspace', 'Delete'],
      [tr('返回输入框', 'Return to the composer'), 'Esc'],
      [tr('定时任务输入框开头移除最后一个技能', 'Remove last skill at the start of a task prompt'), 'Backspace'],
      [tr('提高推理强度', 'Increase reasoning effort'), '→', '↑'],
      [tr('降低推理强度', 'Decrease reasoning effort'), '←', '↓'],
      [tr('跳到最低或最高推理强度', 'Set minimum or maximum effort'), 'Home', 'End'],
      [tr('循环切换推理强度', 'Cycle reasoning effort'), 'Enter', space],
    ]},
    { title: tr('工作区与预览', 'Workspace & preview'), items: [
      [tr('查找工作区已打开的标签页', 'Find an open workspace tab'), k.tabs],
      [tr('标签搜索为空时返回上一个标签页', 'Return to previous tab when search is empty'), 'Enter'],
      [tr('聚焦标签时切换相邻标签', 'Switch between focused tabs'), '←', '→'],
      [tr('切换到首个或末个标签', 'Go to first or last tab'), 'Home', 'End'],
      [tr('关闭聚焦的标签', 'Close focused tab'), 'Delete'],
      [tr('聚焦当前面板的查找框', 'Focus the current panel’s search field'), k.find],
      [tr('打开预览地址', 'Open preview address'), 'Enter'],
      [tr('还原预览地址', 'Revert edited address'), 'Esc'],
      [tr('关闭查找、恢复分栏或收起工作区（终端输入时除外）', 'Close find, restore split view or hide workspace outside the terminal'), 'Esc'],
    ]},
    { title: tr('文件与审查', 'Files & review'), items: [
      [tr('从文件搜索框进入列表', 'Focus the file list from search'), '↓'],
      [tr('在文件列表中返回上级或进入文件夹', 'Go up or enter a folder in the file list'), '←', '→'],
      [tr('选择上一个或下一个文件', 'Select previous or next file'), '↑', '↓'],
      [tr('选择首个或末个文件', 'Select first or last file'), 'Home', 'End'],
      [tr('打开文件或审查筛选的首项', 'Open first file or review match'), 'Enter'],
      [tr('返回文件筛选框或清空筛选', 'Return to file search or clear filter'), 'Esc'],
      [tr('在窄面板中返回审查列表', 'Return to the review list in a narrow panel'), 'Esc'],
      [tr('文件内查找下一处', 'Find next match in file'), 'Enter'],
      [tr('文件内查找上一处', 'Find previous match in file'), 'Shift+Enter'],
      [tr('跳转到标识符定义', 'Go to symbol definition'), 'F12', k.modifier + '+' + click],
      [tr('查找标识符引用', 'Find symbol references'), 'Shift+F12'],
      [tr('选择引用结果', 'Select a reference'), '↑', '↓'],
      [tr('打开所选引用', 'Open selected reference'), 'Enter'],
      [tr('关闭引用列表', 'Close references'), 'Esc'],
      [tr('从定义返回调用位置', 'Go back to caller'), k.caller],
    ]},
    { title: tr('终端', 'Terminal'), items: [
      [tr('执行命令', 'Run command'), 'Enter'],
      [tr('复制选中的终端文本', 'Copy selected terminal text'), k.edit.copy],
      [tr('未选中文本时中断前台命令', 'Interrupt command with no text selected'), k.interrupt],
      [tr('粘贴到终端', 'Paste into terminal'), k.edit.paste, k.pasteTerminal],
      [tr('浏览命令历史（取决于 Shell）', 'Browse command history if supported by shell'), '↑', '↓'],
    ]},
    { title: tr('布局与执行', 'Layout & execution'), items: [
      [tr('聚焦下一个或上一个控件', 'Move focus forward or backward'), 'Tab', 'Shift+Tab'],
      [tr('聚焦分隔线后调整侧栏宽度', 'Resize a pane with its divider focused'), '←', '→'],
      [tr('大步调整会话栏或独立执行栏宽度', 'Resize the sidebar or standalone execution panel faster'), 'Shift+←', 'Shift+→'],
      [tr('调整检查点与执行流的高度比例', 'Adjust checkpoint and timeline heights'), '↑', '↓'],
      [tr('大步调整执行流分隔线', 'Move the timeline divider in larger steps'), 'Shift+↑', 'Shift+↓'],
      [tr('还原会话栏、独立执行栏或执行流分隔线', 'Reset sidebar, execution panel or timeline split'), 'Home'],
      [tr('选择检查点、展开记录或定位工具调用', 'Select checkpoint, expand a record or locate a tool call'), 'Enter', space],
      [tr('打开技能、记忆或子智能体卡片', 'Open a skill, memory or subagent card'), 'Enter', space],
      [tr('关闭会话摘要或子智能体抽屉', 'Close session summary or subagent drawer'), 'Esc'],
    ]},
    { title: tr('宠物', 'Pet'), items: [
      [tr('聚焦冰豆后移动位置', 'Move Ice Bean when focused'), '←', '↑', '↓', '→'],
      [tr('恢复宠物默认位置', 'Reset pet position'), 'Home'],
      [tr('打开会话摘要', 'Open session summary'), 'Enter', space],
    ]},
  ];
  if (k.windows) groups.push({ title: tr('Windows 轮盘', 'Windows wheel'), items: [
    [tr('开启轮盘后，左问画面、右截图、下记待办', 'When enabled, drag left to ask, right to capture or down for a to-do'), 'Ctrl+' + tr('左键拖动', 'Drag')],
    [tr('确认截图选区', 'Confirm screen selection'), 'Enter'],
    [tr('取消轮盘、截图或待办草稿', 'Dismiss wheel, capture or to-do draft'), 'Esc'],
  ]});
  return groups;
}
