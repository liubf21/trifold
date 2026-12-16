// The browser recognizes this exact seed copy so it never translates a user's edits.
export const starter = {
  goal: {
    title: '新手示例 · 给待办清单加功能',
    description: '为待办清单的新功能写一张开发任务单。只用给定信息，直接回复文字，不读写文件、不执行命令。请使用所选功能名称的语言。',
  },
  task: '选功能 → 设计流程和测试 → 写任务单',
  choice: {
    title: '选一个新功能',
    prompt: '选一个你想用的功能，点「确认决定」。这一步不需要 AI。',
  },
  question: '你想给待办清单加什么功能？',
  options: { bulk: '批量完成', priority: '按优先级排序', reminders: '到期提醒' },
  flow: {
    title: '设计操作流程',
    prompt: '用三步描述用户如何使用所选功能。每步写清用户做什么、界面如何响应。',
  },
  tests: {
    title: '列出测试用例',
    prompt: '为所选功能写一个常规用例和一个边界用例，列出操作和预期结果。',
  },
  ticket: {
    title: '写开发任务单',
    prompt: '把流程和用例合成一张开发任务单，写明功能名称、用户操作和验收标准。',
  },
};
