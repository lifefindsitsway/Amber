/** UI copy of paragraphs and sentence structure in the transcript editor: starting and merging paragraphs, joining sentences, removing empty lines, and why an action is not possible. */
export const paragraphEditor = {
  /** The action under the active sentence when it does not open a paragraph. */
  split: "从这句另起一段",
  /** The action under the active sentence when it opens a paragraph. */
  merge: "并入上一段",
  /** Shown after the action, the shortcut that does the same. */
  shortcut: "Ctrl+Enter",
  shortcutMac: "⌘+Enter",
  /** Why the action is disabled, shown next to it. */
  blocked: {
    first: "这是全文第一段",
    chapter: "这里是章节开头，章节之间总是分段",
    speaker: "这里换了发言人，不同发言人总是分段",
    hidden: "上一句被筛选隐藏了，显示全部句子后才能调整这里的分段",
  },
  /** What the undo control says it takes back. */
  undo: {
    split: "另起一段",
    merge: "合并段落",
  },
  /** Announced to assistive technology once the action is done. */
  done: {
    split: "已从这句另起一段",
    merge: "已并入上一段",
  },
  /** The split control's option to open a paragraph at the right half. */
  splitRightStarts: "后半句另起一段",
  /** Why a sentence cannot be split, in a transcript without speakers. */
  splitTooShort: "句子短于 {{ms}} 毫秒，不能拆成两半",
  /** Accessible description of a sentence that opens a paragraph. */
  startLabel: "段首",
  /** Joining a sentence into its neighbour, and removing lines left without text. */
  sentence: {
    /** Placeholder of a sentence's input when it has no text; never part of the text. */
    emptyPlaceholder: "此行没有文字",
    /** Joins the sentence into the one before. */
    mergeUp: "并入上一句",
    /** Joins an empty first sentence into the one after. */
    mergeDown: "并入下一句",
    /** Removes an empty line. */
    removeEmpty: "删除空行",
    /** Why a merge or removal is not possible, shown next to the control and announced when tried. */
    blocked: {
      edge: "没有相邻的句子可以并入",
      chapter: "两句之间是章节分界，不能并句",
      chapters: "章节信息没有读到，暂时不能并句",
      speaker: "两句的发言人不同，不能并句",
      hidden: "相邻的句子被筛选隐藏了，显示全部句子后才能并句",
      review: "有句子的发言人待确认，确认后才能并句",
      locked: "正在提交或处理冲突，现在不能调整句子",
      last: "全部句子都是空行，至少要保留一句",
    },
    /** Reads the chapters again after they failed to load. */
    retryChapters: "重试",
    /** Next to the save state while some sentences have no text. */
    emptyNotice: "有 {{count}} 个空行",
    emptyNoticeFiltered: "当前筛选中有 {{count}} 个空行",
    /** The notice's action: removes the empty lines it counts. */
    removeAll: "删除空行",
    /** What the undo control says it takes back. */
    undo: {
      merge: "并句",
      remove: "删除空行",
    },
    /** Announced to assistive technology once done. */
    done: {
      merge: "已并句",
      remove: "已删除 {{count}} 个空行",
    },
  },
} as const;
