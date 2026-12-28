import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'MaidBox',
  description: '用熟悉的 Pyrogram 写法，写 TeleBox 插件',
  srcExclude: ['README.md', 'CONTRIBUTING.md'],
  themeConfig: {
    nav: [
      { text: '快速开始', link: '/guide/quick-start' },
      { text: '工作原理', link: '/guide/concepts' },
      { text: '插件开发', link: '/guide/plugins' },
      { text: 'SDK 参考', link: '/reference/sdk' },
    ],
    sidebar: [
      {
        text: '开始使用',
        items: [
          { text: '快速开始', link: '/guide/quick-start' },
          { text: '工作原理', link: '/guide/concepts' },
          { text: '从 PagerMaid-Pyro 迁移', link: '/guide/migrate' },
        ],
      },
      {
        text: '插件开发',
        items: [
          { text: '命令、监听器和定时任务', link: '/guide/plugins' },
          { text: '常用示例', link: '/guide/recipes' },
          { text: 'SDK 参考', link: '/reference/sdk' },
          { text: 'Raw API', link: '/reference/raw-api' },
        ],
      },
      {
        text: '维护',
        items: [
          { text: '管理和排障', link: '/guide/troubleshooting' },
        ],
      },
    ],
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
