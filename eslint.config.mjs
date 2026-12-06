export const agentScriptFiles = [
  'src/agent-scripts/clipboard-linux.js',
  'src/agent-scripts/clipboard-read.js',
  'src/agent-scripts/clipboard-write.js',
  'src/agent-scripts/file-directory.js',
  'src/agent-scripts/file-lease.js',
  'src/agent-scripts/gamepad-start.js',
  'src/agent-scripts/gamepad-stop.js',
  'src/agent-scripts/native-media.js',
  'src/agent-scripts/rpc-install.js',
];

// 旧模块纳入相同的代码风格检查时，在此添加对应文件。
export const maintainedFiles = [
  ...agentScriptFiles,
  'src/agent-rpc.mjs',
  'src/agent-scripts.mjs',
  'src/ai-agent.mjs',
  'src/model-response.mjs',
  'src/gamepad.mjs',
  'src/native-video.mjs',
  'src/server.mjs',
  'public/app.js',
  'public/ai-panel.js',
  'src/http.mjs',
  'src/desktop-routes.mjs',
  'src/viewer-input.mjs',
  'public/model-state.js',
  'test/agent-rpc.test.mjs',
  'test/model-state.test.mjs',
  'scripts/code-style.mjs',
  'scripts/source-profile.mjs',
  'eslint.config.mjs',
];

export default [
  { files: agentScriptFiles, languageOptions: { ecmaVersion: 5, sourceType: 'script' } },
  {
    files: maintainedFiles,
    rules: {
      'no-shadow': 'error',
      'no-dupe-args': 'error',
      'no-unreachable': 'error',
      'no-constant-binary-expression': 'error',
      'max-statements-per-line': ['error', { max: 1 }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
];
