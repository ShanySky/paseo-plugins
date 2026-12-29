import type {
  AccentPreset,
  BoldColorPreset,
  CodeFoldLimit,
  CodeFontPreference,
  CollapseLineLimit,
  CollapsibleToolGroup,
  LineSpacingPreference,
  MarkColorPreset,
  MarkdownVariantPreference,
  PromptFoldLimit,
  SettingsLanguagePreference,
  UiFontPreference,
  UserBubbleVariantPreference,
} from "./preferences";

export type ResolvedSettingsLocale = "en" | "zh-CN";

type TextSizeKey = "0.9" | "1" | "1.15" | "1.3";

export interface SettingsCopy {
  introDescription: string;
  storageError(error: string): string;
  chips: {
    desktopAndWeb: string;
    disabled: string;
  };
  colourPicker: {
    customLabel: string;
    hueAccessibilityLabel(label: string, hue: number): string;
    hexAccessibilityLabel(label: string): string;
  };
  sections: {
    general: string;
    appearance: string;
    replies: string;
    prompts: string;
    timeline: string;
    interaction: string;
  };
  language: {
    title: string;
    description: string;
    options: Record<SettingsLanguagePreference, string>;
    followingHint(locale: ResolvedSettingsLocale): string;
  };
  accent: {
    title: string;
    description: string;
    options: Record<Exclude<AccentPreset, "custom">, string>;
  };
  hostFonts: {
    title: string;
    description: string;
  };
  uiFont: {
    title: string;
    description: string;
    options: Record<UiFontPreference, string>;
    hostPriorityHint: string;
    customAccessibilityLabel: string;
  };
  codeFont: {
    title: string;
    description: string;
    options: Record<CodeFontPreference, string>;
    hostPriorityHint: string;
    customAccessibilityLabel: string;
  };
  customTextSize: {
    title: string;
    description: string;
  };
  textSize: {
    title: string;
    description: string;
    options: Record<TextSizeKey, string>;
  };
  lineSpacing: {
    title: string;
    description: string;
    options: Record<LineSpacingPreference, string>;
  };
  frostedGlass: {
    title: string;
    description: string;
  };
  pointerGlow: {
    title: string;
    description: string;
  };
  assistantMarkdown: {
    title: string;
    description: string;
  };
  markdownVariant: {
    title: string;
    description: string;
    disabledHint: string;
    options: Record<MarkdownVariantPreference, string>;
    sampleHeading: string;
    sampleTerminalHeading: string;
    sampleBody: string;
  };
  markSyntax: {
    title: string;
    description: string;
  };
  markColor: {
    title: string;
    description: string;
    options: Record<Exclude<MarkColorPreset, "custom">, string>;
  };
  boldColor: {
    title: string;
    description: string;
    options: Record<Exclude<BoldColorPreset, "custom">, string>;
  };
  codeFoldLimit: {
    title: string;
    description: string;
    options: Record<`${CodeFoldLimit}`, string>;
  };
  enhancedUserBubble: {
    title: string;
    description: string;
  };
  userMarkdown: {
    title: string;
    description: string;
  };
  userBubbleVariant: {
    title: string;
    description: string;
    disabledHint: string;
    options: Record<UserBubbleVariantPreference, string>;
  };
  promptPopIn: {
    title: string;
    description: string;
  };
  promptFoldLimit: {
    title: string;
    description: string;
    options: Record<`${PromptFoldLimit}`, string>;
  };
  collapseTools: {
    title: string;
    description: string;
    options: Record<CollapsibleToolGroup, string>;
  };
  collapseLineLimit: {
    title: string;
    description: string;
    options: Record<`${CollapseLineLimit}`, string>;
  };
  expandWhileRunning: {
    title: string;
    description: string;
  };
  expandFailedTools: {
    title: string;
    description: string;
  };
  paseoToolFolding: {
    title: string;
    description: string;
  };
  overviewReasoning: {
    title: string;
    description: string;
  };
  collapseReasoning: {
    title: string;
    description: string;
  };
  latestReasoningOnly: {
    title: string;
    description: string;
  };
  liveChecklist: {
    title: string;
    description: string;
  };
  selectionActions: {
    title: string;
    description: string;
  };
  confirmOpenPath: {
    title: string;
    description: string;
  };
  resetDefaults: string;
  preview: {
    title: string;
    description: string;
    userPrompt: string;
    hostPromptNote: string;
    reasoningTitle: string;
    reasoningContent: string;
    bashTitle: string;
    bashStdout: string;
    replyMarkdown: string;
    hostReplyNote: string;
    checklistLabel: string;
    checklistPhase: string;
    taskReviewTitle: string;
    taskReviewPhase: string;
    taskTypesTitle: string;
    taskTypesPhase: string;
  };
}

const EN_COPY: SettingsCopy = {
  introDescription:
    "Changes save automatically on the selected host and apply to all its clients. Reload the chat to update items already on screen.",
  storageError: (error) =>
    `Preferences could not be saved or loaded: ${error} Change the setting again to retry.`,
  chips: {
    desktopAndWeb: "Desktop & web",
    disabled: "Disabled",
  },
  colourPicker: {
    customLabel: "Custom",
    hueAccessibilityLabel: (label, hue) => `${label}: hue ${hue} degrees`,
    hexAccessibilityLabel: (label) => `${label} hex value`,
  },
  sections: {
    general: "General",
    appearance: "Appearance",
    replies: "Replies",
    prompts: "Prompts",
    timeline: "Timeline",
    interaction: "Interaction",
  },
  language: {
    title: "Language",
    description:
      "Choose the display language for this settings screen and its preview. Follow system matches your device language.",
    options: {
      auto: "Follow system",
      "zh-CN": "简体中文",
      en: "English",
    },
    followingHint: (locale) =>
      `Following system language: ${locale === "zh-CN" ? "简体中文" : "English"}.`,
  },
  accent: {
    title: "Accent colour",
    description: "Follow the Paseo theme, choose a colour, or mix your own.",
    options: {
      host: "Paseo theme",
      jade: "Jade",
      violet: "Violet",
      amber: "Amber",
      rose: "Rose",
    },
  },
  hostFonts: {
    title: "Use Paseo fonts",
    description:
      "Use the fonts and Code size from Paseo's Appearance settings. Empty font settings keep your choices below.",
  },
  uiFont: {
    title: "Interface font",
    description: "Choose the font for prompts and card text. Custom takes any installed font family.",
    options: {
      inter: "Inter",
      system: "System",
      custom: "Custom",
    },
    hostPriorityHint:
      "Paseo's interface font takes priority when it is set. A custom font takes priority over it.",
    customAccessibilityLabel: "Custom interface font family",
  },
  codeFont: {
    title: "Code font",
    description:
      "The face for code, diffs, terminal output, and every other monospace surface. Ligatures join code symbols in code blocks only; Literal shows each symbol separately. Custom takes any installed font family.",
    options: {
      code: "Ligatures",
      plain: "Literal",
      custom: "Custom",
    },
    hostPriorityHint:
      "Paseo's code font takes priority when it is set. A custom font takes priority over it.",
    customAccessibilityLabel: "Custom code font family",
  },
  customTextSize: {
    title: "Custom text size",
    description:
      "Use this plugin's own text scale instead of Paseo's Appearance content and code font sizes. Leave off to keep user and assistant messages unified.",
  },
  textSize: {
    title: "Text size",
    description: "Scale the text the plugin draws, from replies and code to callouts and badges.",
    options: {
      "0.9": "Small",
      "1": "Default",
      "1.15": "Large",
      "1.3": "XL",
    },
  },
  lineSpacing: {
    title: "Line spacing",
    description: "Compact keeps the original spacing. Balanced adds 15% and Spacious adds 30%.",
    options: {
      compact: "Compact",
      balanced: "Balanced",
      spacious: "Spacious",
    },
  },
  frostedGlass: {
    title: "Frosted glass",
    description: "Blur card backgrounds where supported. Disable this setting for solid surfaces.",
  },
  pointerGlow: {
    title: "Pointer glow",
    description:
      "Show a soft light under the pointer on cards. Reduced motion disables this effect.",
  },
  assistantMarkdown: {
    title: "Assistant markdown",
    description:
      "Style headings, lists, code, and images. Disable this setting for Mermaid diagrams and Paseo's file-path links. On iOS, styled replies cannot be selected by dragging; use Copy, or disable this setting.",
  },
  markdownVariant: {
    title: "Markdown style",
    description: "Choose more space, less space, or a code font.",
    disabledHint: "Enable Assistant markdown to change the style.",
    options: {
      document: "Document",
      compact: "Compact",
      terminal: "Terminal",
    },
    sampleHeading: "Title",
    sampleTerminalHeading: "# Title",
    sampleBody: "First line\nNext line",
  },
  markSyntax: {
    title: "Highlight marks",
    description:
      "Show ==text== in a reply as a marker highlight. Disable this setting to keep the equals signs as typed.",
  },
  markColor: {
    title: "Mark colour",
    description: "Choose the wash behind highlighted text.",
    options: {
      default: "Default",
      yellow: "Yellow",
      green: "Mint",
      blue: "Sky",
      pink: "Rose",
      orange: "Peach",
    },
  },
  boldColor: {
    title: "Bold colour",
    description:
      "Choose the colour of bold text in a reply. Inherit keeps the surrounding text colour.",
    options: {
      inherit: "Inherit",
      accent: "Accent",
      rose: "Rose",
      orange: "Orange",
      green: "Green",
      blue: "Blue",
      violet: "Violet",
    },
  },
  codeFoldLimit: {
    title: "Long code blocks",
    description:
      "Fold reply code blocks past the limit to their first ten lines. Copy keeps the whole block.",
    options: {
      "0": "Never",
      "30": "Over 30 lines",
      "60": "Over 60 lines",
    },
  },
  enhancedUserBubble: {
    title: "Enhanced prompt bubble",
    description:
      "Paseo removes pasted images before the plugin receives a prompt. Disable this setting for Paseo's bubble with images. On iOS, the bubble cannot be selected by dragging; use Copy, or disable this setting.",
  },
  userMarkdown: {
    title: "User Markdown",
    description:
      "Format sent prompts with headings, lists and code. Copy prompt keeps the original Markdown.",
  },
  userBubbleVariant: {
    title: "Prompt bubble style",
    description:
      "Match prompts to the panel chrome, tint them with the accent, keep them minimal glass, or span the thread with a left rail.",
    disabledHint: "Enable Enhanced prompt bubble to change the style.",
    options: {
      glass: "Glass",
      panel: "Panel",
      accent: "Accent",
      rail: "Prompt rail",
    },
  },
  promptPopIn: {
    title: "Pop-in animation",
    description:
      "Launch newly sent prompt bubbles out of the composer with a springy wobble. Requires Enhanced prompt bubble.",
  },
  promptFoldLimit: {
    title: "Long prompts",
    description:
      "Fold long prompts to their first eight lines and keep the whole text for Copy. Paseo's own bubble does not fold.",
    options: {
      "0": "Never",
      "15": "Over 15 lines",
      "30": "Over 30 lines",
    },
  },
  collapseTools: {
    title: "Collapse when finished",
    description:
      "Fold the selected tool groups after completion. Agent questions stay open, failed calls follow the toggle below, and each header still opens or closes its card.",
    options: {
      shell: "Shell and Git",
      write: "Writes",
      edit: "Edits",
      read: "Reads",
      other: "Other tools",
    },
  },
  collapseLineLimit: {
    title: "Collapse length",
    description:
      "Fold every selected card, or only cards longer than the limit. Short results stay open when a limit is set.",
    options: {
      "0": "Always",
      "10": "Over 10 lines",
      "20": "Over 20 lines",
      "50": "Over 50 lines",
    },
  },
  expandWhileRunning: {
    title: "Open while running",
    description:
      "Open tool cards while their calls run, then apply the rules above. Disable this setting to apply those rules from the start.",
  },
  expandFailedTools: {
    title: "Open failed calls",
    description:
      "Automatically expand tool cards that finish with an error. Disable this setting to let failed calls follow the collapse rules above.",
  },
  paseoToolFolding: {
    title: "Let Paseo fold tool calls",
    description: "Paseo draws tool calls when its Chat display folds them.",
  },
  overviewReasoning: {
    title: "Show reasoning between folded calls",
    description: "Off hides reasoning only while Paseo folds tool calls.",
  },
  collapseReasoning: {
    title: "Fold reasoning summaries",
    description:
      "Start reasoning summaries collapsed, including while streaming, unless Paseo's Auto-expand reasoning is enabled. Disable this setting to keep every summary open.",
  },
  latestReasoningOnly: {
    title: "Show only final reasoning per turn",
    description:
      "Show only the latest reasoning summary for each turn once the agent feed identifies a newer one. Summaries stay visible while streaming, while the feed is unavailable, or in threads over 1,000 entries.",
  },
  liveChecklist: {
    title: "Live checklist",
    description:
      "Show only checklist updates that the feed identifies as current. Keep cards visible while the feed is unavailable. Disable this setting to show every update.",
  },
  selectionActions: {
    title: "Selection actions",
    description:
      "Select text to show Copy and Add to chat. Add to chat inserts the selection as a quote or code block.",
  },
  confirmOpenPath: {
    title: "Ask before opening files",
    description:
      "Ask before a safe file opens on the computer that runs the Paseo daemon. Other files and paths outside the working folder always ask.",
  },
  resetDefaults: "Reset defaults",
  preview: {
    title: "Preview",
    description: "Sample conversation. Changes appear here immediately.",
    userPrompt: "Review **readability** in `theme.ts` and suggest improvements.",
    hostPromptNote: "Paseo draws the prompt with its own bubble.",
    reasoningTitle: "Review the layout",
    reasoningContent: "I will keep the text clear and the code easy to read.",
    bashTitle: "Check types",
    bashStdout: "> tsc --noEmit\nChecking source files…",
    replyMarkdown: [
      "## Ready to review",
      "",
      "The `theme` follows your settings.",
      "",
      "- Clear text",
      "- Code with the selected font",
      "",
      "```typescript",
      "const ready = x => x !== null;",
      "```",
    ].join("\n"),
    hostReplyNote: "Paseo draws the reply. Enable Assistant markdown to preview its styles.",
    checklistLabel: "Checklist",
    checklistPhase: "Plan",
    taskReviewTitle: "Review the layout",
    taskReviewPhase: "Review",
    taskTypesTitle: "Check the types",
    taskTypesPhase: "Check",
  },
};

const ZH_CN_COPY: SettingsCopy = {
  introDescription:
    "更改会自动保存在当前选中的宿主机上，并同步应用到所有客户端。刷新或重新加载对话后，屏幕上已有内容也会更新。",
  storageError: (error) => `无法保存或读取偏好设置：${error} 请重新更改设置以重试。`,
  chips: {
    desktopAndWeb: "桌面端与网页版",
    disabled: "已禁用",
  },
  colourPicker: {
    customLabel: "自定义",
    hueAccessibilityLabel: (label, hue) => `${label}：色相 ${hue} 度`,
    hexAccessibilityLabel: (label) => `${label} 十六进制色值`,
  },
  sections: {
    general: "通用",
    appearance: "外观",
    replies: "助手回复",
    prompts: "用户提问",
    timeline: "时间线",
    interaction: "交互",
  },
  language: {
    title: "界面语言",
    description:
      "选择配置界面与预览区的显示语言。“跟随系统”会自动匹配当前设备语言。",
    options: {
      auto: "跟随系统",
      "zh-CN": "简体中文",
      en: "English",
    },
    followingHint: (locale) =>
      `当前跟随系统：${locale === "zh-CN" ? "简体中文" : "English"}。`,
  },
  accent: {
    title: "强调色",
    description: "跟随 Paseo 主题色、选择预设颜色，或自定义混色。",
    options: {
      host: "跟随 Paseo 主题",
      jade: "翡翠绿",
      violet: "紫罗兰",
      amber: "琥珀黄",
      rose: "玫瑰红",
    },
  },
  hostFonts: {
    title: "使用 Paseo 字体",
    description:
      "使用 Paseo 外观设置中的字体和代码字号。若 Paseo 未设置字体，则沿用下方选择。",
  },
  uiFont: {
    title: "界面字体",
    description: "选择提问气泡和卡片正文的字体。“自定义”可填写任意已安装的字体族名称。",
    options: {
      inter: "Inter",
      system: "系统默认",
      custom: "自定义",
    },
    hostPriorityHint: "当 Paseo 已设置界面字体时会优先使用它；自定义字体优先级更高。",
    customAccessibilityLabel: "自定义界面字体族",
  },
  codeFont: {
    title: "代码字体",
    description:
      "用于代码块、差异对比、终端输出等所有等宽区域的字体。“连字”仅在代码块中合并编程符号，“原样”逐个显示每个符号，“自定义”可填写任意已安装的字体族。",
    options: {
      code: "连字",
      plain: "原样",
      custom: "自定义",
    },
    hostPriorityHint: "当 Paseo 已设置代码字体时会优先使用它；自定义字体优先级更高。",
    customAccessibilityLabel: "自定义代码字体族",
  },
  customTextSize: {
    title: "自定义文字大小",
    description:
      "开启后使用插件独立的文字缩放档位；关闭时统一跟随 Paseo 外观中的内容字号与代码字号，让用户与助手消息字号保持一致。",
  },
  textSize: {
    title: "文字大小",
    description: "缩放插件绘制的所有文字，包括回复、代码、卡片和徽章。",
    options: {
      "0.9": "小",
      "1": "默认",
      "1.15": "大",
      "1.3": "特大",
    },
  },
  lineSpacing: {
    title: "行距",
    description: "“紧凑”保持原始行距，“均衡”增加 15%，“宽松”增加 30%。",
    options: {
      compact: "紧凑",
      balanced: "均衡",
      spacious: "宽松",
    },
  },
  frostedGlass: {
    title: "毛玻璃效果",
    description: "在支持的平台上模糊卡片背景；关闭后使用纯色背景。",
  },
  pointerGlow: {
    title: "光标辉光",
    description: "鼠标悬停卡片时显示柔和的光晕；开启系统“减少动态效果”时会自动关闭。",
  },
  assistantMarkdown: {
    title: "助手 Markdown 渲染",
    description:
      "美化标题、列表、代码块和图片样式。如需使用 Mermaid 图表或 Paseo 原生文件路径链接请关闭此项。在 iOS 上，美化后的回复无法拖选文字，请使用“复制”或关闭此项。",
  },
  markdownVariant: {
    title: "Markdown 样式",
    description: "选择更舒展的文档排版、更紧凑的布局，或等宽终端风格。",
    disabledHint: "开启“助手 Markdown 渲染”后可更改此样式。",
    options: {
      document: "文档",
      compact: "紧凑",
      terminal: "终端",
    },
    sampleHeading: "标题",
    sampleTerminalHeading: "# 标题",
    sampleBody: "第一行\n第二行",
  },
  markSyntax: {
    title: "高亮标记",
    description: "将回复中的 ==text== 渲染为荧光笔高亮；关闭后按原样保留等号。",
  },
  markColor: {
    title: "高亮颜色",
    description: "选择高亮文字背后的底色。",
    options: {
      default: "默认",
      yellow: "明黄",
      green: "薄荷绿",
      blue: "天蓝",
      pink: "粉红",
      orange: "暖橙",
    },
  },
  boldColor: {
    title: "加粗文字颜色",
    description: "选择回复中加粗文字的颜色。“继承正文”会保持与周围正文一致。",
    options: {
      inherit: "继承正文",
      accent: "强调色",
      rose: "玫瑰红",
      orange: "橙色",
      green: "绿色",
      blue: "蓝色",
      violet: "紫罗兰",
    },
  },
  codeFoldLimit: {
    title: "长代码块折叠",
    description: "将超过行数上限的回复代码块折叠为前 10 行；点击复制仍会复制完整代码。",
    options: {
      "0": "从不折叠",
      "30": "超过 30 行",
      "60": "超过 60 行",
    },
  },
  enhancedUserBubble: {
    title: "增强提问气泡",
    description:
      "Paseo 在把提问交给插件前会移除粘贴的图片，如需显示带图片的提问请关闭此项以回退到 Paseo 原生气泡。在 iOS 上，该气泡无法拖选文字，请使用“复制”或关闭此项。",
  },
  userMarkdown: {
    title: "提问 Markdown 渲染",
    description: "按标题、列表和代码格式化已发送的提问；复制提问时仍保留原始 Markdown。",
  },
  userBubbleVariant: {
    title: "提问气泡样式",
    description:
      "选择极简毛玻璃、与面板统一的边框卡片、带强调色底纹，或贯穿整行的左侧色条风格。",
    disabledHint: "开启“增强提问气泡”后可更改此样式。",
    options: {
      glass: "毛玻璃",
      panel: "面板",
      accent: "强调色",
      rail: "左侧色条",
    },
  },
  promptPopIn: {
    title: "弹出动效",
    description: "发送新提问时，让气泡带着弹性动效从输入框弹出。需开启“增强提问气泡”。",
  },
  promptFoldLimit: {
    title: "长提问折叠",
    description: "将长提问折叠为前 8 行，复制时仍保留全文。Paseo 原生气泡不支持折叠。",
    options: {
      "0": "从不折叠",
      "15": "超过 15 行",
      "30": "超过 30 行",
    },
  },
  collapseTools: {
    title: "完成后自动折叠",
    description:
      "在所选类型的工具调用完成后自动折叠卡片。助手提问始终保持展开，失败调用遵循下方开关，点击卡片标题仍可随时展开或收起。",
    options: {
      shell: "命令行与 Git",
      write: "写入文件",
      edit: "编辑文件",
      read: "读取文件",
      other: "其他工具",
    },
  },
  collapseLineLimit: {
    title: "折叠行数阈值",
    description: "折叠所有选中的卡片，或仅折叠超过指定行数的卡片。设置阈值后，较短的结果会保持展开。",
    options: {
      "0": "总是折叠",
      "10": "超过 10 行",
      "20": "超过 20 行",
      "50": "超过 50 行",
    },
  },
  expandWhileRunning: {
    title: "运行时保持展开",
    description:
      "工具调用运行期间保持卡片展开以便实时查看输出，完成后再按上方规则折叠。关闭后将从一开始就应用折叠规则。",
  },
  expandFailedTools: {
    title: "展开失败调用",
    description: "工具调用出错结束时自动展开卡片。关闭后，失败调用将遵循上方的折叠规则。",
  },
  paseoToolFolding: {
    title: "交给 Paseo 折叠工具调用",
    description: "当 Paseo 的聊天显示设置启用折叠时，由 Paseo 原生绘制工具调用。",
  },
  overviewReasoning: {
    title: "在折叠调用间显示思考过程",
    description: "关闭后，仅在 Paseo 折叠工具调用期间隐藏思考过程。",
  },
  collapseReasoning: {
    title: "折叠思考摘要",
    description:
      "默认以折叠状态显示思考摘要（包括流式输出时），除非开启了 Paseo 的“自动展开思考”。关闭后所有摘要均保持展开。",
  },
  latestReasoningOnly: {
    title: "每轮仅显示最新思考摘要",
    description:
      "当消息流识别到本轮出现更新的思考摘要时，仅保留最新一条。流式输出期间、消息流不可用时，或对话超过 1,000 条记录时仍保持可见。",
  },
  liveChecklist: {
    title: "实时任务清单",
    description:
      "仅显示消息流识别为最新的任务清单更新；消息流不可用时保留可见。关闭后将显示每一次清单更新。",
  },
  selectionActions: {
    title: "划词操作栏",
    description:
      "选中文本后显示“复制”和“添加到对话”操作栏。“添加到对话”会将选中内容以引用或代码块形式插入输入框。",
  },
  confirmOpenPath: {
    title: "打开文件前询问",
    description:
      "在运行 Paseo 守护进程的电脑上打开安全文件前先弹出确认。其他文件或工作目录之外的路径始终会询问。",
  },
  resetDefaults: "恢复默认设置",
  preview: {
    title: "实时预览",
    description: "示例对话，调整设置后会在此处即时生效。",
    userPrompt: "帮我检查 `theme.ts` 的**可读性**，并给出改进建议。",
    hostPromptNote: "当前由 Paseo 使用原生气泡渲染提问。",
    reasoningTitle: "检查排版布局",
    reasoningContent: "我会保持正文清晰易读，并优化代码显示效果。",
    bashTitle: "检查类型",
    bashStdout: "> tsc --noEmit\n正在检查源文件…",
    replyMarkdown: [
      "## 预览就绪",
      "",
      "当前 `theme` 会跟随你的配置实时变化。",
      "",
      "- 文字清晰易读",
      "- 代码使用所选字体",
      "",
      "```typescript",
      "const ready = x => x !== null;",
      "```",
    ].join("\n"),
    hostReplyNote: "当前由 Paseo 原生渲染回复。开启“助手 Markdown 渲染”即可预览自定义样式。",
    checklistLabel: "任务清单",
    checklistPhase: "计划",
    taskReviewTitle: "检查排版布局",
    taskReviewPhase: "审查",
    taskTypesTitle: "检查类型定义",
    taskTypesPhase: "校验",
  },
};

export const SETTINGS_COPY: Readonly<Record<ResolvedSettingsLocale, SettingsCopy>> = {
  en: EN_COPY,
  "zh-CN": ZH_CN_COPY,
};

export function detectSystemLocale(): string | undefined {
  const nav = (globalThis as { navigator?: { languages?: readonly string[]; language?: string } }).navigator;
  const fromNavigator = nav?.languages?.find((entry) => typeof entry === "string" && entry.trim().length > 0) ?? nav?.language;
  if (typeof fromNavigator === "string" && fromNavigator.trim().length > 0) {
    return fromNavigator.trim();
  }
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof resolved === "string" && resolved.trim().length > 0) {
      return resolved.trim();
    }
  } catch {
    // Ignore environments where Intl is unavailable or throws.
  }
  return undefined;
}

export function resolveSettingsLocale(
  preference: SettingsLanguagePreference,
  systemLocale?: string,
): ResolvedSettingsLocale {
  if (preference === "zh-CN" || preference === "en") return preference;
  const raw = (systemLocale ?? detectSystemLocale() ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (raw === "zh" || raw.startsWith("zh-")) return "zh-CN";
  return "en";
}

export function getSettingsCopy(
  preference: SettingsLanguagePreference,
  systemLocale?: string,
): { locale: ResolvedSettingsLocale; copy: SettingsCopy } {
  const locale = resolveSettingsLocale(preference, systemLocale);
  return { locale, copy: SETTINGS_COPY[locale] };
}
