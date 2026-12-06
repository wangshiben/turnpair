import { readFileSync } from 'node:fs';

// 只传入本仓库固定的脚本名称。函数表达式随网关以源码发布，在 MeshAgent 的 ES5 环境中执行。
export function loadAgentScript(name) {
  return readFileSync(new URL(`./agent-scripts/${name}.js`, import.meta.url), 'utf8')
    .trim()
    .replace(/;$/, '');
}
