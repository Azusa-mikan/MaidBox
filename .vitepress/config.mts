import { defineConfig } from 'vitepress'

const quickStart = { text: '快速开始', link: '/guide/quick-start' }
const handbook = { text: '插件开发手册', link: '/guide/development' }
const reference = {
  text: 'API 参考',
  items: [
    { text: 'Client 与消息方法', link: '/reference/sdk' },
    { text: '类型与枚举', link: '/reference/types' },
    { text: '监听器与过滤器', link: '/reference/filters' },
    { text: 'Raw API', link: '/reference/raw-api' },
  ],
}
const support = {
  text: '迁移与排障',
  items: [
    { text: '迁移指南', link: '/guide/migrate' },
    { text: 'Pyrogram 兼容性', link: '/reference/coverage' },
    { text: '管理和排障', link: '/guide/troubleshooting' },
  ],
}
const maintainers = {
  text: '维护者',
  items: [
    { text: '工作原理', link: '/guide/concepts' },
    { text: '构建与发布', link: '/maintainers/build' },
    { text: '能力基线与发布对账', link: '/maintainers/coverage' },
  ],
}

export default defineConfig({
  lang: 'zh-CN',
  title: 'MaidBox',
  description: '用熟悉的 Pyrogram 写法，写 TeleBox 插件',
  srcExclude: ['README.md', 'CONTRIBUTING.md', '**/*.html'],
  markdown: {
    config(md) {
      // 窄屏把一行按列展开，直接用表头文字标注后续各列。
      md.core.ruler.push('table-labels', ({ tokens }) => {
        const headers: string[] = []
        let column = 0
        for (const [i, token] of tokens.entries()) {
          if (token.type === 'thead_open' || token.type === 'tbody_open') {
            token.attrJoin('class', 'md-rows')
          } else if (token.type === 'table_open') {
            headers.length = 0
          } else if (token.type === 'th_open') {
            token.attrSet('scope', 'col')
            const parts = tokens[i + 1].children ?? []
            headers.push(parts.map(part => part.content).join(''))
          } else if (token.type === 'tr_open') {
            column = 0
          } else if (token.type === 'td_open') {
            if (column > 0 && headers[column]) token.attrSet('data-label', headers[column])
            column++
          }
        }
      })
    },
  },
  themeConfig: {
    nav: [quickStart, handbook, reference, support, maintainers],
    sidebar: {
      // 工作原理保留旧地址，与其他维护者页面共用独立的前后翻页顺序。
      '/guide/concepts': [maintainers],
      '/maintainers/': [maintainers],
      '/': [
        { text: '开始写插件', items: [quickStart, handbook] },
        reference,
        {
          text: '开发与实战',
          items: [
            { text: '实战、媒体与会话', link: '/guide/recipes' },
            { text: '插件服务与配置', link: '/guide/services' },
            { text: '生命周期与调度', link: '/guide/scheduling' },
            { text: '包与插件协作', link: '/guide/plugins' },
          ],
        },
        support,
      ],
    },
    search: {
      provider: 'local',
      options: {
        locales: {
          root: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                displayDetails: '显示详情',
                resetButtonTitle: '清空搜索',
                backButtonTitle: '返回',
                noResultsText: '没有找到结果',
                footer: { selectText: '打开', navigateText: '切换', closeText: '关闭' },
              },
            },
          },
        },
      },
    },
    outline: { label: '本页目录' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    sidebarMenuLabel: '文档导航',
    returnToTopLabel: '返回顶部',
    skipToContentLabel: '跳到正文',
    darkModeSwitchLabel: '外观',
    darkModeSwitchTitle: '切换到深色模式',
    lightModeSwitchTitle: '切换到浅色模式',
  },
})
