/**
 * 公开副本冒烟入口：与 public-demo 共用同一组真实模块断言。
 * 它只覆盖纯逻辑与合成数据，不替代 DSH 真机加载、Electron 窗口或完整记忆管理员流程。
 */
console.log('public-smoke: 复用 public-demo 的合成数据断言（不是真机测试）')
await import('./public-demo.mjs')
